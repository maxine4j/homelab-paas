const windowMs = 5 * 60_000;
const requestsPerAddress = 12;
const trackedAddressLimit = 1024;

interface AddressWindow {
	expiresAt: number;
	count: number;
}

export interface IPasskeyLoginRateLimit {
	/** Charges one options request to the ingress peer before any ceremony work. */
	allow(address: string): boolean;
}

export class PasskeyLoginRateLimit implements IPasskeyLoginRateLimit {
	private readonly windows = new Map<string, AddressWindow>();

	constructor(private readonly now: () => number) {}

	allow(address: string): boolean {
		const now = this.now();
		const window = this.windows.get(address);
		if (window && window.expiresAt > now) {
			if (window.count >= requestsPerAddress) return false;
			window.count++;
			return true;
		}
		if (this.windows.size >= trackedAddressLimit) {
			for (const [key, entry] of this.windows) {
				if (entry.expiresAt <= now) this.windows.delete(key);
			}
			if (this.windows.size >= trackedAddressLimit) return false;
		}
		this.windows.set(address, { count: 1, expiresAt: now + windowMs });
		return true;
	}
}
