import type { UiIngressDnsStatus, UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import Router from "@koa/router";

interface BootstrapStatus {
	gateway: Pick<UiTailscaleStatus, "state" | "reason" | "forwardingReady">;
	envoy: { ready: boolean };
	tls: { ready: boolean };
	dns: UiIngressDnsStatus;
	management: { ready: boolean; hostname: string };
}

/** The installer reads status through Docker exec on the control plane's own loopback interface. */
export const createBootstrapStatusRouter = (read: () => Promise<BootstrapStatus>): Router =>
	new Router().get("/_paas/bootstrap-status", async (ctx) => {
		if (ctx.req.socket.remoteAddress !== "127.0.0.1" && ctx.req.socket.remoteAddress !== "::1") return;
		ctx.set("Cache-Control", "no-store");
		const { gateway, envoy, tls, dns, management } = await read();
		ctx.body = {
			gateway: { state: gateway.state, reason: gateway.reason, forwardingReady: gateway.forwardingReady },
			envoy: { ready: envoy.ready },
			tls: { ready: tls.ready },
			dns: { code: dns.code, hostname: dns.hostname },
			management: { ready: management.ready, hostname: management.hostname },
		};
	});
