import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { GatewayStatus, TailscaleSettings } from "./tailscale-settings.tsx";

const status = {
	state: "enrolled",
	reason: "ready",
	addresses: ["100.64.0.42"],
	forwardingReady: true,
	dns: { code: "verified", hostname: "paas.internal.example.test" },
} satisfies UiTailscaleStatus;

test("reports gateway connectivity and DNS without exposing controls or enrollment input", () => {
	const html = renderToStaticMarkup(<GatewayStatus status={status} />);
	expect(html).toContain("Enrolled");
	expect(html).toContain("100.64.0.42");
	expect(html).toContain("HTTPS forwarding");
	expect(html).toContain("Provider records verified");
	expect(html).not.toContain("<input");
	expect(html).not.toContain("<button");
});

test("explains where to approve a pending device", () => {
	const html = renderToStaticMarkup(
		<GatewayStatus
			status={{ state: "pending-approval", reason: "device-approval", addresses: [], forwardingReady: false }}
		/>,
	);
	expect(html).toContain("Approve the device in the Tailscale admin console.");
	expect(renderToStaticMarkup(<TailscaleSettings />)).toContain("Loading gateway status");
});
