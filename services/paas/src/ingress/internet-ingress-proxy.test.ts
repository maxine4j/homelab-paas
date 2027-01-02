import { once } from "node:events";
import { connect, createServer } from "node:net";
import { join } from "node:path";

import { expect, test } from "vitest";

import { mkdtemp, rm } from "../util/file.ts";
import { InternetIngressProxy } from "./internet-ingress-proxy.ts";

test("revokes selected public hostnames across upstream revisions without closing other connections", async () => {
	const directory = await mkdtemp("/tmp/paas-proxy-");
	const proxy = new InternetIngressProxy(directory);
	const backend = createServer((socket) => socket.pipe(socket));
	backend.listen(join(directory, "backend.sock"));
	await once(backend, "listening");
	const exchange = async (socket: ReturnType<typeof connect>) => {
		const response = once(socket, "data");
		socket.write("ping");
		expect((await response)[0].toString()).toBe("ping");
	};
	try {
		const target = { path: join(directory, "backend.sock") };
		const app = connect(await proxy.prepare("web.demo", "web.demo", target));
		const alias = connect(await proxy.prepare("demo", "web.demo", target));
		const siblingPath = await proxy.prepare("other.demo", "other.demo", target);
		const otherAliasPath = await proxy.prepare("demo", "other.demo", target);
		const unrelatedPath = await proxy.prepare("web.other", "web.other", target);
		const retained = [siblingPath, otherAliasPath, unrelatedPath].map((path) => connect(path));
		await Promise.all([app, alias, ...retained].map(exchange));

		proxy.retain(new Set([siblingPath, otherAliasPath, unrelatedPath]));
		await exchange(app);
		const closed = [app, alias].map((socket) => once(socket, "close"));
		await proxy.revoke(["web.demo"]);
		await Promise.all(closed);
		await Promise.all(retained.map(exchange));
	} finally {
		await proxy.stop();
		await new Promise<void>((resolve) => backend.close(() => resolve()));
		await rm(directory, { recursive: true, force: true });
	}
});
