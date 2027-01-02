import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";

/** Carries browser TLS through the fixture's real userspace tailnet peer. */
export const startTailnetBrowserRelay = async (host: string, socksPort: number, nodeAddress: string, port = 0) => {
	let available = false;
	const sockets = new Set<Socket>();
	const relay = createServer((browser) => {
		if (!available) {
			browser.destroy();
			return;
		}
		const peer = createConnection({ host: "127.0.0.1", port: socksPort });
		sockets.add(browser);
		const close = () => {
			sockets.delete(browser);
			browser.destroy();
			peer.destroy();
		};
		browser.on("error", close).on("close", close);
		peer.on("error", close).on("close", close);
		peer.setTimeout(5_000, close);
		void (async () => {
			await once(peer, "connect");
			peer.write(Buffer.from([5, 1, 0]));
			const [greeting] = (await once(peer, "data")) as [Buffer];
			if (!greeting.equals(Buffer.from([5, 0]))) throw new Error("Tailnet peer rejected SOCKS authentication");
			const address = nodeAddress.split(".").map(Number);
			peer.write(Buffer.from([5, 1, 0, 1, ...address, 0x01, 0xbb]));
			// SOCKS replies contain the bound address. Consume only the reply, leaving TLS untouched.
			let reply = Buffer.alloc(0);
			for await (const chunk of peer.iterator({ destroyOnReturn: false })) {
				reply = Buffer.concat([reply, chunk]);
				if (reply.length < 5) continue;
				const type = reply[3];
				const length = type === 1 ? 10 : type === 4 ? 22 : 7 + reply[4]!;
				if (reply.length < length) continue;
				if (reply[0] !== 5 || reply[1] !== 0 || reply.length !== length)
					throw new Error("Tailnet peer rejected SOCKS connection");
				break;
			}
			peer.setTimeout(0);
			browser.pipe(peer).pipe(browser);
		})().catch(close);
	});
	relay.listen(port, host);
	await once(relay, "listening");
	const address = relay.address();
	if (typeof address !== "object" || !address) throw new Error("Cannot observe browser relay port");
	return {
		address: `${host}:${address.port}`,
		enable: () => {
			available = true;
		},
		close: () => {
			for (const socket of sockets) socket.destroy();
			return new Promise<void>((resolve, reject) => relay.close((error) => (error ? reject(error) : resolve())));
		},
	};
};
