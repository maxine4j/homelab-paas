import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { applyManagementCutover } from "../api.ts";
import { GatewayEnrollmentActions, TailscaleSettings } from "./tailscale-settings.tsx";

const markup = (state: UiTailscaleStatus["state"]) =>
	renderToStaticMarkup(
		<GatewayEnrollmentActions
			status={{ state, reason: "disabled", forwardingReady: false, addresses: [], revision: "current" }}
			busy={false}
			submit={async () => {}}
		/>,
	);

test.each([
	["waiting-for-key", "Enroll gateway"],
	["recovery-required", "Submit replacement key"],
] as const)("presents a blank credential draft when %s", (state, label) => {
	const html = markup(state);
	expect(html).toContain('type="password"');
	expect(html).toContain('value=""');
	expect(html).toContain(`disabled="">${label}`);
});

test("shows only eligible gateway actions and gives operator approval guidance", () => {
	expect(markup("disabled")).toContain("Enable gateway");
	expect(markup("disabled")).not.toContain('type="password"');
	expect(markup("pending-approval")).toContain("Approve the device in the Tailscale console.");
	expect(markup("enrolling")).toBe("");
	expect(markup("outage")).toBe("");
	expect(renderToStaticMarkup(<TailscaleSettings />)).toContain("Loading gateway status");
});

test("distinguishes apply rejection from a lost acknowledgement at the old origin", async () => {
	const http =
		(status: number): typeof fetch =>
		async () =>
			new Response(null, { status });
	await expect(applyManagementCutover("attempt", http(202))).resolves.toBe(true);
	await expect(applyManagementCutover("attempt", http(409))).resolves.toBe(false);
	await expect(applyManagementCutover("attempt", http(503))).rejects.toThrow("outcome is unknown");
});
