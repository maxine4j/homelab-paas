import { expect, test, vi } from "vitest";

import type { PlatformIngress } from "../ingress/types.ts";
import { ManagementCutover } from "./management-cutover.ts";

const source = { network: "internet", authority: "example.test:444", origin: "https://example.test:444" } as const;
const target = {
	network: "tailscale",
	authority: "paas-tailnet-probe.example.test:8443",
	origin: "https://paas-tailnet-probe.example.test:8443",
} as const;
const session = { userId: "alice", sessionId: "session-a", canEnrollPasskeys: false };
const other = { ...session, sessionId: "session-b" };

const fixture = () => {
	let now = 0;
	let revision = "first";
	let ready = true;
	const ingress: PlatformIngress = { management: source, probe: target };
	const save = vi.fn(async (_revision: string, _network: string, proof: () => boolean) => {
		if (!proof()) throw new Error("Proof changed");
		revision = "second";
	});
	const cutover = new ManagementCutover(
		{ getRevision: () => revision, saveManagementNetwork: save },
		{ isGatewayReady: () => ready, applyManagementCutover: async (_network, write) => write() },
		() => ingress,
		() => now,
		() => "attempt",
	);
	const prepare = () => cutover.prepare(session, "first", "tailscale");
	return {
		cutover,
		ingress,
		save,
		prepare,
		expire: () => {
			now = 120_000;
		},
		loseForwarding: () => {
			ready = false;
		},
		edit: () => {
			revision = "edited";
		},
	};
};

test("a healthy gateway needs a probe from the same authenticated session and listener", async () => {
	const { cutover, prepare, save } = fixture();
	const prepared = prepare();
	const id = prepared.attemptId;
	expect(prepared).toMatchObject({
		expiresAt: 120_000,
		targetOrigin: "https://example.test:8443",
		probeUrl: `${target.origin}/_paas/management-cutover/probe`,
	});
	const handoff = async () => {};
	expect(() => cutover.apply(id, () => session, handoff)).toThrow();
	expect(cutover.prove(id, other, source.origin, target)).toBe(false);
	expect(cutover.prove(id, session, "https://wrong.test", target)).toBe(false);
	expect(cutover.prove(id, session, source.origin, { ...target })).toBe(false);
	expect(save).not.toHaveBeenCalled();
	expect(cutover.prove(id, session, source.origin, target)).toBe(true);
	expect(cutover.prove(id, session, source.origin, target)).toBe(false);
	expect(() => cutover.apply(id, () => other, handoff)).toThrow();
	await cutover.apply(id, () => session, handoff);
	expect(() => cutover.apply(id, () => session, handoff)).toThrow();
	expect(save).toHaveBeenCalledOnce();
});

test("uses the configured public HTTPS port when switching back to Internet management", async () => {
	const f = fixture();
	f.ingress.management = {
		network: "tailscale",
		authority: "example.test:8443",
		origin: "https://example.test:8443",
	};
	const internet = {
		network: "internet",
		authority: "paas-internet-probe.example.test:9443",
		origin: "https://paas-internet-probe.example.test:9443",
	} as const;
	f.ingress.probe = internet;
	const { attemptId, targetOrigin, probeUrl } = f.cutover.prepare(session, "first", "internet");
	expect(targetOrigin).toBe("https://example.test:9443");
	expect(probeUrl).toBe(internet.origin + "/_paas/management-cutover/probe");
	expect(f.cutover.prove(attemptId, session, f.ingress.management.origin, internet)).toBe(true);
	await f.cutover.apply(
		attemptId,
		() => session,
		async () => {},
	);
	expect(f.save).toHaveBeenCalledWith("first", "internet", expect.any(Function));
});

test.each(["expiry", "revision", "listener", "forwarding", "allowlist"] as const)(
	"invalidates proof on %s changes between apply admission and persistence",
	async (change) => {
		const f = fixture();
		const { attemptId } = f.prepare();
		expect(f.cutover.prove(attemptId, session, source.origin, target)).toBe(true);
		let checks = 0;
		await expect(
			f.cutover.apply(
				attemptId,
				() => {
					if (++checks === 1) return session;
					if (change === "expiry") f.expire();
					if (change === "revision") f.edit();
					if (change === "listener") f.ingress.probe = { ...target };
					if (change === "forwarding") f.loseForwarding();
					return change === "allowlist" ? undefined : session;
				},
				async () => {},
			),
		).rejects.toThrow("Proof changed");
	},
);
