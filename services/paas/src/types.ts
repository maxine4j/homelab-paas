/** Composition overrides; never loaded from public platform configuration. */
export interface StartOptions {
	dnsRequest?: typeof fetch;
	envoyImage?: string;
	tailscaleCoordinator?: string;
	tailscaleImage?: string;
	configReloadPeriodMs?: number;
}
