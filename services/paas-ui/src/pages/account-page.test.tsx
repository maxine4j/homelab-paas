import type { UiAccount } from "@homelab-paas/shared-contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { AccountView } from "./account-page.tsx";

const account = {
	user: { id: "opaque-user", username: "owner", email: "owner@example.test", role: "admin" },
	passkeys: [{ id: "first", transports: ["internal"], createdAt: 1 }],
} satisfies UiAccount;
const actions = { retry() {}, add() {}, remove() {}, logout() {} };

test("shows the account and blocks removing the last passkey", () => {
	const html = renderToStaticMarkup(<AccountView account={account} busy={false} supported {...actions} />);
	expect(html).toContain("owner@example.test");
	expect(html).toContain("Built-in passkey");
	expect(html).toContain('disabled="">Remove passkey');
	expect(html).toContain("Add passkey");
	expect(html).toContain("Sign out");
	expect(html).not.toContain("opaque-user");
});

test("allows removing an extra passkey and reports cancellation", () => {
	const html = renderToStaticMarkup(
		<AccountView
			account={{
				...account,
				passkeys: [...account.passkeys, { id: "second", transports: ["usb"], createdAt: 2 }],
			}}
			busy={false}
			supported
			message={{ text: "Passkey creation was cancelled. Try again.", error: true }}
			{...actions}
		/>,
	);
	expect(html).toContain("USB passkey");
	expect(html).toContain('<button type="button">Remove passkey');
	expect(html).toContain('role="alert">Passkey creation was cancelled.');
});
