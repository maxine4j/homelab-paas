import { BlockList, isIPv4 } from "node:net";
import { connect } from "node:tls";

const nonPublic = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	nonPublic.addSubnet(network, prefix);

const verifyTls = (host: string, servername: string, port: number): Promise<void> =>
	new Promise((resolve, reject) => {
		const socket = connect({ host, servername, port, rejectUnauthorized: true });
		socket.once("secureConnect", () => {
			socket.destroy();
			resolve();
		});
		socket.once("error", reject);
		socket.setTimeout(5000, () => socket.destroy(new Error("Public ingress TLS verification timed out")));
	});

export interface IPublicIngressClient {
	/** Returns a public IPv4 address only when it serves trusted TLS for a confirmed internet hostname. */
	discover(hostname: string, port: number): Promise<string | undefined>;
}

export class PublicIngressClient implements IPublicIngressClient {
	constructor(
		private readonly request: typeof fetch,
		private readonly verify = verifyTls,
	) {}

	async discover(hostname: string, port: number): Promise<string | undefined> {
		try {
			const response = await this.request("https://api.ipify.org/", {
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			if (!response.ok) return undefined;
			const address = (await response.text()).trim();
			if (!isIPv4(address) || nonPublic.check(address)) return undefined;
			await this.verify(address, hostname, port);
			return address;
		} catch {
			return undefined;
		}
	}
}
