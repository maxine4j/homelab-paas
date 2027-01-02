import { describe, expect, it, vi } from "vitest";

import { EndpointsStore } from "../../reconciler/networking/endpoints-store.ts";
import { routeBinding } from "../../reconciler/networking/route-binding.ts";
import type { Endpoint } from "../../reconciler/networking/types.ts";
import { ReconciliationStore } from "../../reconciler/reconciliation-store.ts";
import { InMemoryKeyValueStore } from "../../store/in-memory-store.ts";
import { AuthService, authorizeWorkload } from "./auth-service.ts";
import type { IAuthStore } from "./auth-store.ts";
import type { AuthSession } from "./types.ts";

const session = {
	id: "unique-session",
	audience: "management",
	expiresAt: 100_000,
	user: { id: "opaque-user", username: "admin", email: "admin@example.test", role: "admin" },
} satisfies AuthSession;

it("authorizes one bound workload independently of unreadable unrelated state", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const read = vi.spyOn(values, "get");
	const list = vi.fn(async () => ["demo", "other"]);
	const store = new EndpointsStore(values, list, new ReconciliationStore(values));
	const endpoint = {
		address: "127.0.0.1",
		port: 80,
		network: "internet",
		auth: true,
		primary: true,
	} satisfies Endpoint;
	await store.set("web.demo", endpoint);
	await values.set("other.state", null);
	await values.set("other.routes", null);
	read.mockClear();
	const verify = vi.fn((): AuthSession | undefined => undefined);
	const binding = routeBinding("web.demo", endpoint);
	expect(await authorizeWorkload(store, "internet", "demo", binding, verify)).toBe("login");
	expect(read.mock.calls).toEqual([["demo.state"], ["demo.routes"]]);
	verify.mockClear();
	expect(await authorizeWorkload(store, "tailscale", "demo", binding, verify)).toBe("missing");
	expect(await authorizeWorkload(store, "internet", "other", binding, verify)).toBe("missing");
	await values.set("demo.state", { phase: "ready", paused: true });
	expect(await authorizeWorkload(store, "internet", "demo", binding, verify)).toBe("missing");
	await values.set("demo.state", null);
	await expect(authorizeWorkload(store, "internet", "demo", binding, verify)).rejects.toThrow(
		"Cannot read reconciliation data",
	);
	expect(verify).not.toHaveBeenCalled();
	expect(list).not.toHaveBeenCalled();
});

describe("AuthService", () => {
	it("passes the required audience and denies cross-audience records", () => {
		const findSession = vi.fn<IAuthStore["findSession"]>(() => session);
		const service = new AuthService({ findSession, revokeSession: vi.fn() });
		expect(service.verifyManagementSession("opaque-token")).toEqual(session);
		expect(findSession).toHaveBeenCalledWith("opaque-token", "management");
		expect(service.verifySession("opaque-token", "internal")).toBeUndefined();
		expect(service.verifySession("opaque-token", "public")).toBeUndefined();
	});

	it("uses the selected audience for logout and skips absent cookies", () => {
		const findSession = vi.fn<IAuthStore["findSession"]>();
		const revokeSession = vi.fn<IAuthStore["revokeSession"]>();
		const service = new AuthService({ findSession, revokeSession });
		expect(service.verifyManagementSession(undefined)).toBeUndefined();
		service.logout(undefined, "internal");
		expect(findSession).not.toHaveBeenCalled();
		expect(revokeSession).not.toHaveBeenCalled();
		service.logout("opaque-token", "internal");
		expect(revokeSession).toHaveBeenCalledWith("opaque-token", "internal");
	});
});
