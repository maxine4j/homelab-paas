import type { PlatformAuthority, PlatformIngress } from "./types.ts";

export class PlatformAdmission {
	private active: PlatformIngress = {};
	private readonly connections = new Map<PlatformAuthority, Set<() => void>>();

	current(): PlatformIngress {
		return this.active;
	}

	match(network: PlatformAuthority["network"], authority: string | undefined): PlatformAuthority | undefined {
		return Object.values(this.active).find((host) => host?.network === network && host.authority === authority);
	}

	retain(host: PlatformAuthority, terminate: () => void): () => void {
		if (!Object.values(this.active).includes(host)) {
			terminate();
			return () => {};
		}
		const connections = this.connections.get(host) ?? new Set();
		this.connections.set(host, connections);
		connections.add(terminate);
		return () => connections.delete(terminate);
	}

	update(next: PlatformIngress): void {
		const previous = this.active;
		this.active = next;
		for (const host of Object.values(previous)) {
			if (!host || Object.values(next).includes(host)) continue;
			const connections = this.connections.get(host);
			this.connections.delete(host);
			for (const terminate of connections ?? []) terminate();
		}
	}
}
