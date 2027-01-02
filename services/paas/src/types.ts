/** Composition overrides; never loaded from public platform configuration. */
export interface StartOptions {
	dnsRequest?: typeof fetch;
	tailscaleCoordinator?: string;
	tailscaleImage?: string;
	configReloadPeriodMs?: number;
}
