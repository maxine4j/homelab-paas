import { join } from "node:path";

import { AuthStore } from "../../src/ingress/auth/auth-store.ts";

/** For in-process tests of authenticated operations after onboarding. */
export const administrator = async (directory: string) => {
	const auth = new AuthStore(join(directory, "auth/auth.sqlite"), "example.test");
	await auth.initializeFresh();
	const checked = auth.checkSetupCode(auth.issueSetupCode()!.code);
	if (checked.state !== "authorized") throw new Error("Expected fresh setup");
	const { token } = auth.completeSetup({
		generation: checked.generation,
		username: "Alice",
		email: "alice@example.test",
		userHandle: new Uint8Array(32),
		credential: { id: "credential", publicKey: Uint8Array.of(1), counter: 0 },
	})!;
	return {
		auth,
		token,
		sessions: {
			verifyManagementSession: (value: string | undefined) =>
				value ? auth.findSession(value, "management") : undefined,
		},
	};
};
