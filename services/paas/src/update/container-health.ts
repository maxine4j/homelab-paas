import type { DockerControlPlaneContainer } from "../docker/types.ts";
import type { ISleep } from "../util/sleep.ts";

interface IHealthInspection {
	/** The Docker transport aborts the inspection when its request budget expires. */
	inspectControlPlane(id: string, timeoutMs?: number): Promise<DockerControlPlaneContainer | null>;
}

export interface IContainerHealth {
	/** Requires both the process health check and private management HTTPS within 60 seconds of this start. */
	wait(id: string, imageId: string): Promise<"health-failed" | "health-timeout" | undefined>;
}

const windowMs = 60_000;
const pollMs = 1_000;

export class ContainerHealth implements IContainerHealth {
	constructor(
		private readonly docker: IHealthInspection,
		private readonly now: () => number,
		private readonly sleep: ISleep,
		private readonly verifyManagement: (id: string, timeoutMs: number) => Promise<boolean>,
	) {}

	async wait(id: string, imageId: string): Promise<"health-failed" | "health-timeout" | undefined> {
		let startedAt: string | undefined;
		let deadline: number | undefined;
		let managementVerified = false;
		while (true) {
			const remaining = deadline === undefined ? pollMs : deadline - this.now();
			if (remaining <= 0) return "health-timeout";
			let container: DockerControlPlaneContainer | null;
			try {
				container = await this.docker.inspectControlPlane(id, remaining);
			} catch {
				return deadline !== undefined && this.now() >= deadline ? "health-timeout" : "health-failed";
			}
			if (!container?.running || container.id !== id || container.imageId !== imageId) return "health-failed";
			startedAt ??= container.startedAt;
			if (container.startedAt !== startedAt) return "health-failed";
			const start = this.nanoseconds(startedAt);
			if (start === undefined) return "health-failed";
			const cutoff = start + BigInt(windowMs) * 1_000_000n;
			deadline ??= Number((cutoff + 999_999n) / 1_000_000n);
			const healthy =
				container.health?.status === "healthy"
				&& container.health.probes.some(({ completedAt, exitCode }) => {
					const end = this.nanoseconds(completedAt);
					return exitCode === 0 && end !== undefined && end >= start && end < cutoff;
				});
			const managementBudget = deadline - this.now();
			if (healthy && managementBudget > 0) {
				if (managementVerified) return undefined;
				managementVerified = await this.verifyManagement(id, managementBudget).catch(() => false);
				if (managementVerified) continue;
			}
			const timeLeft = deadline - this.now();
			if (timeLeft <= 0) return "health-timeout";
			if (!container.health || container.health.status === "none" || container.health.status === "unhealthy") {
				return "health-failed";
			}
			// Keep the last inspection inside the deadline, including its transport timeout.
			await this.sleep(Math.min(pollMs, timeLeft > 1 ? timeLeft - 1 : timeLeft));
		}
	}

	private nanoseconds(timestamp: string): bigint | undefined {
		const millis = Date.parse(timestamp.replace(/\.\d+/, ""));
		if (!Number.isFinite(millis)) return undefined;
		const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? "";
		return BigInt(millis) * 1_000_000n + BigInt(fraction.padEnd(9, "0").slice(0, 9));
	}
}
