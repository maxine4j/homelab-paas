import { describe, expect, it, vi } from "vitest";

import { AuthService } from "./auth-service.ts";
import type { IAuthStore } from "./auth-store.ts";
import type { AuthSession } from "./types.ts";

const session = {
	id: "unique-session",
	audience: "management",
	expiresAt: 100_000,
	user: { id: "opaque-user", username: "admin", email: "admin@example.test", role: "admin" },
} satisfies AuthSession;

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
