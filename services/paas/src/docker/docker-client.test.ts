import { expect, test } from "vitest";

import { DockerClient, DockerClientError } from "./docker-client.ts";
import type { IDockerTransport } from "./docker-transport.ts";

const previousImage = `sha256:${"a".repeat(64)}`;
const startedAt = "2026-01-01T00:00:00.123456789Z";
const completedAt = "2026-01-01T00:00:01.123456789Z";

test("sends an enrollment secret only on attached stdin and discards exec output", async () => {
	const sentinel = "private-enrollment-sentinel";
	const client = new DockerClient({
		async request(method, path, body, timeoutMs) {
			expect(timeoutMs).toBe(4000);
			expect(JSON.stringify({ method, path, body })).not.toContain(sentinel);
			if (method === "POST") {
				expect(body).toMatchObject({ AttachStdin: true, AttachStdout: true, AttachStderr: false });
				return { status: 201, body: JSON.stringify({ Id: "enrollment" }) };
			}
			return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 1 }) };
		},
		async execStream(path, stdin, timeoutMs) {
			expect(path).toBe("/exec/enrollment/start");
			expect(stdin).toBe(sentinel);
			expect(timeoutMs).toBe(25_000);
			return Buffer.from(sentinel);
		},
	});
	expect(await client.exec("gateway", ["enroll"], sentinel)).toEqual({ exitCode: 1, output: "" });
});

test("drops infrastructure errors that could carry enrollment input", async () => {
	const sentinel = "private-enrollment-sentinel";
	const client = new DockerClient({
		request: async () => ({ status: 201, body: JSON.stringify({ Id: "enrollment" }) }),
		execStream: async () => {
			throw new Error(sentinel);
		},
	});
	await expect(client.exec("gateway", ["enroll"], sentinel)).rejects.toEqual(new DockerClientError("unavailable"));
});

test("bounds all exec stages by one shared deadline", async () => {
	let now = 0;
	const budgets: (number | undefined)[] = [];
	const client = new DockerClient(
		{
			async request(method, _path, _body, timeoutMs) {
				budgets.push(timeoutMs);
				if (method === "POST") {
					now += 200;
					return { status: 201, body: JSON.stringify({ Id: "probe" }) };
				}
				return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 0 }) };
			},
			async execStream(_path, _stdin, timeoutMs) {
				budgets.push(timeoutMs);
				now += 350;
				return new Uint8Array();
			},
		},
		() => now,
	);
	expect(await client.exec("control-plane", ["probe"], undefined, 1000)).toEqual({ exitCode: 0, output: "" });
	expect(budgets).toEqual([1000, 800, 450]);
});
const controlPlaneInspect = {
	Id: "b".repeat(64),
	Name: "/bootstrap-paas-1",
	Image: previousImage,
	Config: { Image: "registry/paas:old", Labels: { owner: "test" }, Env: ["SETTING=x=y"] },
	HostConfig: {
		Binds: ["/config:/config:ro,z,rslave"],
		Mounts: [{ Type: "bind", Source: "/state", Target: "/state", BindOptions: { CreateMountpoint: true } }],
		Init: true,
		SecurityOpt: ["label=type:spc_t"],
		RestartPolicy: { Name: "on-failure", MaximumRetryCount: 3 },
		NetworkMode: "platform",
	},
	NetworkSettings: {
		Networks: {
			platform: { NetworkID: "platform-id", Aliases: ["paas"], IPAddress: "172.20.0.2" },
			worker: {
				NetworkID: "worker-id",
				Aliases: ["control-plane.paas.internal"],
				IPAMConfig: { IPv4Address: "172.21.0.4" },
				IPAddress: "172.21.0.4",
				GwPriority: -1,
			},
		},
	},
	State: {
		Running: true,
		StartedAt: startedAt,
		Health: { Status: "healthy", Log: [{ End: completedAt, ExitCode: 0 }] },
	},
};

test("inspects replacement identity, runtime configuration and Docker health with a per-call timeout", async () => {
	const client = new DockerClient({
		async request(method, path, body, timeoutMs) {
			expect([method, path, body, timeoutMs]).toEqual(["GET", "/containers/paas%2F1/json", undefined, 47]);
			return { status: 200, body: JSON.stringify(controlPlaneInspect) };
		},
	});
	expect(await client.inspectControlPlane("paas/1", 47)).toMatchObject({
		name: "bootstrap-paas-1",
		imageId: previousImage,
		imageReference: "registry/paas:old",
		startedAt,
		health: { status: "healthy", probes: [{ completedAt, exitCode: 0 }] },
		config: { env: { SETTING: "x=y" } },
		host: { binds: ["/config:/config:ro,z,rslave"], init: true },
		networks: { platform: { id: "platform-id", aliases: ["paas"] } },
	});
});

test.each([
	{ Image: "registry/paas:latest" },
	{ Name: "missing-leading-slash" },
	{ HostConfig: { ...controlPlaneInspect.HostConfig, Binds: [42] } },
	{ Config: { ...controlPlaneInspect.Config, Healthcheck: { Test: ["CMD-SHELL"] } } },
	{ State: { ...controlPlaneInspect.State, StartedAt: "yesterday" } },
	{ State: { ...controlPlaneInspect.State, Health: { Status: "ready", Log: [] } } },
	{ State: { ...controlPlaneInspect.State, Health: { Status: "healthy", Log: [{ End: "now", ExitCode: 0 }] } } },
])("rejects malformed replacement inspection %j", async (fields) => {
	await expect(
		fixture(200, { ...controlPlaneInspect, ...fields }).client.inspectControlPlane("paas"),
	).rejects.toMatchObject({ kind: "invalid-response" });
});

test("reads image defaults and rejects invalid image metadata", async () => {
	const config = { Cmd: ["node", "main.js"], Env: ["BUILD_SHA=old"], Labels: null };
	expect(
		await fixture(200, { Id: previousImage, Config: config }).client.inspectControlPlaneImage(previousImage),
	).toMatchObject({ id: previousImage, config: { command: config.Cmd, env: { BUILD_SHA: "old" }, labels: {} } });
	await expect(
		fixture(200, { Id: previousImage, Config: { Env: [42] } }).client.inspectControlPlaneImage(previousImage),
	).rejects.toMatchObject({ kind: "invalid-response" });
});

test("creates the replacement with inspected binds and endpoints and leaves absent image overrides out", async () => {
	const inspected = await fixture(200, controlPlaneInspect).client.inspectControlPlane("paas");
	if (!inspected) throw new Error("missing fixture container");
	const f = fixture(201, { Id: "created" });
	await f.client.createControlPlaneReplacement({
		name: inspected.name,
		image: previousImage,
		host: inspected.host,
		networks: inspected.networks,
		overrides: {
			env: { SETTING: "x=y", REMOVED: undefined },
			healthcheck: {
				test: ["CMD", "probe"],
				interval: 5e9,
				timeout: 3e9,
				startPeriod: 2e9,
				startInterval: 1e9,
				retries: 10,
			},
		},
	});
	const body = f.calls.at(0)?.body;
	expect(JSON.parse(JSON.stringify(body))).toEqual({
		Image: previousImage,
		Env: ["SETTING=x=y", "REMOVED"],
		Healthcheck: {
			Test: ["CMD", "probe"],
			Interval: 5e9,
			Timeout: 3e9,
			StartPeriod: 2e9,
			StartInterval: 1e9,
			Retries: 10,
		},
		HostConfig: { ...controlPlaneInspect.HostConfig, AutoRemove: false },
		NetworkingConfig: {
			EndpointsConfig: {
				platform: { Aliases: ["paas"] },
				worker: {
					Aliases: ["control-plane.paas.internal"],
					IPAMConfig: { IPv4Address: "172.21.0.4" },
					GwPriority: -1,
				},
			},
		},
	});
});

test("creates an independent auto-removed helper and renames Docker containers", async () => {
	const f = fixture(201, { Id: "helper" });
	expect(
		await f.client.createControlPlaneUpdater({
			name: "paas-test-updater",
			imageId: previousImage,
			entrypoint: ["node", "dist/updater.js"],
			args: ["attempt"],
			host: { binds: ["/state:/state:z"], restartPolicy: { name: "always", maximumRetryCount: 0 } },
			labels: { owner: "test" },
		}),
	).toBe("helper");
	expect(f.calls.at(0)).toMatchObject({
		path: "/containers/create?name=paas-test-updater",
		body: {
			Image: previousImage,
			Entrypoint: ["node", "dist/updater.js"],
			Cmd: ["attempt"],
			Healthcheck: { Test: ["NONE"] },
			HostConfig: { Binds: ["/state:/state:z"], AutoRemove: true, RestartPolicy: { Name: "no" } },
		},
	});
	const rename = fixture(204);
	await rename.client.renameContainer("old/id", "prior+name");
	expect(rename.calls.at(0)).toMatchObject({
		method: "POST",
		path: "/containers/old%2Fid/rename?name=prior%2Bname",
	});
});

test("network inventory validates Engine identities without assuming endpoint membership is present", async () => {
	const client = new DockerClient({
		async request(method, path) {
			expect([method, path]).toEqual(["GET", "/networks"]);
			return {
				status: 200,
				body: JSON.stringify([
					{
						Id: "network",
						Name: "paas-local-demo",
						Driver: "bridge",
						Labels: { "homelab-paas.cluster": "local" },
					},
				]),
			};
		},
	});
	expect(await client.listNetworks()).toEqual([
		{
			id: "network",
			name: "paas-local-demo",
			driver: "bridge",
			labels: { "homelab-paas.cluster": "local" },
			containerIds: [],
		},
	]);
});

test("exposes metrics TCP port without publishing it, preserving explicit host bindings", async () => {
	const bodies: unknown[] = [];
	const client = new DockerClient({
		async request(_method, _path, body) {
			bodies.push(body);
			return { status: 201, body: '{"Id":"created"}' };
		},
	});
	await client.createContainer({ name: "metrics", image: "image", exposedPorts: ["9091/tcp"] });
	expect(bodies.at(0)).toMatchObject({ ExposedPorts: { "9091/tcp": {} }, HostConfig: { PortBindings: undefined } });
	await client.createContainer({
		name: "metrics",
		image: "image",
		exposedPorts: ["9091/tcp"],
		hostPorts: [{ protocol: "udp", containerPort: 53, hostPort: 1053, bindAddress: "127.0.0.1" }],
	});
	expect(bodies.at(1)).toMatchObject({
		ExposedPorts: { "9091/tcp": {}, "53/udp": {} },
		HostConfig: { PortBindings: { "53/udp": [{ HostIp: "127.0.0.1", HostPort: "1053" }] } },
	});
});

test("removes an image by immutable ID including multiple repository tags", async () => {
	const calls: string[] = [];
	const client = new DockerClient({
		async request(method, path) {
			calls.push(`${method} ${path}`);
			return { status: 200, body: "[]" };
		},
	});
	await client.removeImage("sha256:old");
	expect(calls).toEqual(["DELETE /images/sha256%3Aold?force=true"]);
});

test.each([404, 409, 500])("reports image removal status %i", async (status) => {
	const client = new DockerClient({
		async request() {
			return { status, body: "failure" };
		},
	});
	await expect(client.removeImage("image")).rejects.toMatchObject({
		kind: status === 404 ? "not-found" : status === 409 ? "conflict" : "unavailable",
	});
});

test.each([
	{ error: "no space left on device" },
	{ errorDetail: { message: "no space left on device" } },
	{ error: "no space left on device", errorDetail: { message: "no space left on device" } },
])("pull failures expose readable provider messages instead of JSON: %j", async (event) => {
	await expect(fixture(200, event).client.pullImage("app:1")).rejects.toMatchObject({
		kind: "unavailable",
		cause: { message: "Docker image pull failed: no space left on device", cause: undefined },
	});
});

test("pull failures retain distinct provider detail as a nested cause", async () => {
	await expect(
		fixture(200, {
			error: "failed to extract layer",
			errorDetail: { message: "write /node: no space left on device\n    at extract" },
		}).client.pullImage("app:1"),
	).rejects.toMatchObject({
		cause: {
			message: "Docker image pull failed: failed to extract layer",
			cause: { message: "write /node: no space left on device\n    at extract" },
		},
	});
});

test("returns live HostConfig CPU and memory settings independently of specification labels", async () => {
	const f = fixture(200, {
		Id: "id",
		Image: "image",
		State: { Running: true },
		Config: { Labels: { "homelab-paas.spec": "unchanged" } },
		HostConfig: { NanoCpus: 500000000, Memory: 268435456 },
		NetworkSettings: { Networks: {} },
	});
	expect((await f.client.inspectContainer("id"))?.limits).toEqual({ nanoCpus: 500000000, memoryBytes: 268435456 });
});

test("prunes host-wide unused containers, networks, all images and build cache without removing volumes", async () => {
	const calls: { method: string; path: string; body: unknown }[] = [];
	const client = new DockerClient({
		async request(method, path, body) {
			calls.push({ method, path, body });
			return {
				status: 200,
				body: JSON.stringify(path === "/networks/prune" ? { NetworksDeleted: null } : { SpaceReclaimed: 100 }),
			};
		},
	});
	expect(await client.pruneUnused()).toBe(300);
	expect(calls).toEqual([
		{ method: "POST", path: "/containers/prune", body: undefined },
		{ method: "POST", path: "/networks/prune", body: undefined },
		{
			method: "POST",
			path: `/images/prune?filters=${encodeURIComponent(JSON.stringify({ dangling: ["false"] }))}`,
			body: undefined,
		},
		{ method: "POST", path: "/build/prune?all=true", body: undefined },
	]);
});

test.each(["/containers/prune", "/networks/prune", "/images/prune", "/build/prune"])(
	"reports prune failures at %s and permits a subsequent retry",
	async (failedPath) => {
		let fail = true;
		const client = new DockerClient({
			async request(_method, path) {
				if (fail && path.startsWith(failedPath)) return { status: 500, body: "prune failed" };
				return {
					status: 200,
					body: JSON.stringify(path === "/networks/prune" ? { NetworksDeleted: [] } : { SpaceReclaimed: 0 }),
				};
			},
		});
		await expect(client.pruneUnused()).rejects.toMatchObject({ kind: "unavailable" });
		fail = false;
		expect(await client.pruneUnused()).toBe(0);
	},
);

test.each(["not json", "{}", '{"SpaceReclaimed":-1}', '{"SpaceReclaimed":"100"}'])(
	"rejects malformed prune responses: %s",
	async (raw) => {
		await expect(fixture(200, undefined, raw).client.pruneUnused()).rejects.toMatchObject({
			kind: "invalid-response",
		});
	},
);

test.each([
	{ exitCode: 0, owner: undefined },
	{ exitCode: 1, owner: undefined },
	{ exitCode: 0, owner: "472:0" },
])("prepares host mount roots through an isolated helper and cleans up: %j", async ({ exitCode, owner }) => {
	const calls: { method: string; path: string; body: unknown }[] = [];
	const client = new DockerClient({
		async request(method, path, body) {
			calls.push({ method, path, body });
			if (path === "/containers/create") return { status: 201, body: JSON.stringify({ Id: "helper" }) };
			if (path.endsWith("/wait?condition=not-running"))
				return { status: 200, body: JSON.stringify({ StatusCode: exitCode }) };
			if (path.includes("/logs?"))
				return { status: 200, body: "", bytes: new TextEncoder().encode("chown: permission denied") };
			return { status: 204, body: "" };
		},
	});
	const result = client.prepareVolumeOwnership(
		"controller-image",
		["/srv/data", "/srv/file with spaces"],
		{
			"homelab-paas.role": "volume-init",
		},
		owner,
	);
	if (exitCode)
		await expect(result).rejects.toMatchObject({
			kind: "unavailable",
			cause: expect.objectContaining({ message: expect.stringContaining("chown: permission denied") }),
		});
	else await result;
	expect(calls.map(({ method, path }) => [method, path])).toEqual([
		["POST", "/containers/create"],
		["POST", "/containers/helper/start"],
		["POST", "/containers/helper/wait?condition=not-running"],
		...(exitCode
			? [["GET", "/containers/helper/logs?stdout=true&stderr=true&timestamps=true&tail=200&follow=false"]]
			: []),
		["DELETE", "/containers/helper?force=true"],
	]);
	expect(calls.at(0)?.body).toMatchObject({
		Image: "controller-image",
		User: "0:0",
		Entrypoint: ["chown"],
		Cmd: ["-h", owner ?? "1000:1000", "/volumes/0", "/volumes/1"],
		HostConfig: {
			NetworkMode: "none",
			ReadonlyRootfs: true,
			Binds: ["/srv/data:/volumes/0:rw,z", "/srv/file with spaces:/volumes/1:rw,z"],
		},
	});
});

test("preserves both helper and cleanup failures", async () => {
	const client = new DockerClient({
		async request(_method, path) {
			if (path === "/containers/create") return { status: 201, body: '{"Id":"helper"}' };
			throw new Error(path.endsWith("/start") ? "start failed" : "cleanup failed");
		},
	});
	await expect(client.prepareVolumeOwnership("image", ["/srv/data"], {})).rejects.toMatchObject({
		cause: {
			errors: [
				expect.objectContaining({ cause: new Error("start failed") }),
				expect.objectContaining({ cause: new Error("cleanup failed") }),
			],
		},
	});
});

test("cleans up a helper when startup fails", async () => {
	const paths: string[] = [];
	const client = new DockerClient({
		async request(_method, path) {
			paths.push(path);
			if (path === "/containers/create") return { status: 201, body: '{"Id":"helper"}' };
			if (path.endsWith("/start")) throw new Error("start failed");
			return { status: 204, body: "" };
		},
	});
	await expect(client.prepareVolumeOwnership("image", ["/srv/data"], {})).rejects.toMatchObject({
		kind: "unavailable",
	});
	expect(paths.at(-1)).toBe("/containers/helper?force=true");
});

test("maps Docker mount metadata for host secret file discovery", async () => {
	const f = fixture(200, {
		Id: "controller",
		Image: "image",
		State: { Running: true },
		HostConfig: { NanoCpus: 0, Memory: 0 },
		Config: { Labels: {} },
		NetworkSettings: { Networks: {} },
		Mounts: [{ Type: "bind", Source: "/srv/config", Destination: "/etc/paas", RW: true }],
	});
	expect((await f.client.inspectContainer("controller"))?.mounts).toEqual([
		{ type: "bind", source: "/srv/config", destination: "/etc/paas", readOnly: false },
	]);
});

test.each([undefined, true, false])(
	"SELinux labeling %s only disables confinement on explicit opt-out",
	async (selinuxLabeling) => {
		const f = fixture(201, { Id: "c" });
		await f.client.createContainer({ name: "app", image: "image", selinuxLabeling });
		expect(f.calls.at(0)?.body).toHaveProperty(
			"HostConfig.SecurityOpt",
			selinuxLabeling === false ? ["label=disable"] : undefined,
		);
	},
);

test.each([undefined, true, false])("only enables privileged mode on explicit opt-in: %s", async (privileged) => {
	const f = fixture(201, { Id: "c" });
	await f.client.createContainer({ name: "app", image: "image", privileged });
	const body = f.calls.at(0)?.body;
	if (privileged === true) expect(body).toHaveProperty("HostConfig.Privileged", true);
	else expect(body).not.toHaveProperty("HostConfig.Privileged");
});

test("maps devices with default and explicit permissions and numeric supplementary groups", async () => {
	const f = fixture(201, { Id: "c" });
	await f.client.createContainer({
		name: "app",
		image: "image",
		devices: [
			{ hostPath: "/dev/dri", mountPath: "/dev/dri" },
			{ hostPath: "/dev/null", mountPath: "/dev/custom", permissions: "rw" },
		],
		supplementaryGroups: [0, 109],
	});
	expect(JSON.parse(JSON.stringify(f.calls.at(0)?.body))).toEqual({
		Image: "image",
		HostConfig: {
			Devices: [
				{ PathOnHost: "/dev/dri", PathInContainer: "/dev/dri", CgroupPermissions: "rwm" },
				{ PathOnHost: "/dev/null", PathInContainer: "/dev/custom", CgroupPermissions: "rw" },
			],
			GroupAdd: ["0", "109"],
		},
	});
});

test("publishes TCP and UDP host ports, retaining multiple bindings for a container port", async () => {
	const f = fixture(201, { Id: "c" });
	await f.client.createContainer({
		name: "app",
		image: "image",
		hostPorts: [
			{ protocol: "tcp", containerPort: 8080, hostPort: 18080, bindAddress: "127.0.0.1" },
			{ protocol: "tcp", containerPort: 8080, hostPort: 18081, bindAddress: "::1" },
			{ protocol: "udp", containerPort: 8080, hostPort: 18080, bindAddress: "0.0.0.0" },
		],
	});
	expect(f.calls.at(0)?.body).toMatchObject({
		ExposedPorts: { "8080/tcp": {}, "8080/udp": {} },
		HostConfig: {
			PortBindings: {
				"8080/tcp": [
					{ HostIp: "127.0.0.1", HostPort: "18080" },
					{ HostIp: "::1", HostPort: "18081" },
				],
				"8080/udp": [{ HostIp: "0.0.0.0", HostPort: "18080" }],
			},
		},
	});
});

test("creates shared SELinux binds with explicit access and converts CPU/memory limits to Docker units", async () => {
	const f = fixture(201, { Id: "c" });
	await f.client.createContainer({
		name: "app",
		image: "image",
		volumes: [
			{ hostPath: "/srv/media", mountPath: "/media", readOnly: true },
			{ hostPath: "/mnt/other disk/data", mountPath: "/data" },
			{ hostPath: "/srv/writable", mountPath: "/writable", readOnly: false },
		],
		limits: { cpus: 0.5, memoryMiB: 512 },
	});
	expect(f.calls.at(0)?.body).toMatchObject({
		HostConfig: {
			Binds: ["/srv/media:/media:ro,z", "/mnt/other disk/data:/data:rw,z", "/srv/writable:/writable:rw,z"],
			NanoCpus: 500000000,
			Memory: 536870912,
		},
	});
	expect(f.calls.at(0)?.body).not.toHaveProperty("HostConfig.Mounts");
});

test.each([{ cpus: 1 }, { memoryMiB: 64 }])("applies independently optional CPU/memory limits: %j", async (limits) => {
	const f = fixture(201, { Id: "c" });
	await f.client.createContainer({ name: "app", image: "image", limits });
	expect(JSON.parse(JSON.stringify(f.calls.at(0)?.body))).toEqual({
		Image: "image",
		HostConfig: "cpus" in limits ? { NanoCpus: 1000000000 } : { Memory: 67108864 },
	});
});

function fixture(status = 200, data: unknown = {}, raw?: string) {
	const calls: { method: string; path: string; body?: unknown }[] = [];
	const transport: IDockerTransport = {
		async request(method, path, body) {
			calls.push({ method, path, body });
			return { status, body: raw ?? JSON.stringify(data) };
		},
	};
	return { client: new DockerClient(transport), calls };
}

test("creates networks with caller-supplied names, drivers and labels", async () => {
	const f = fixture(201, { Id: "network" });
	expect(await f.client.createNetwork({ name: "custom", driver: "bridge", labels: { owner: "test" } })).toBe(
		"network",
	);
	expect(f.calls).toEqual([
		{
			method: "POST",
			path: "/networks/create",
			body: { Name: "custom", Driver: "bridge", Labels: { owner: "test" } },
		},
	]);
});

test("inspects networks into plain values and handles null attachments", async () => {
	const f = fixture(200, {
		Id: "n",
		Name: "custom",
		Driver: "bridge",
		Labels: null,
		Containers: { c: { Name: "app" } },
	});
	expect(await f.client.inspectNetwork("name/a")).toEqual({
		id: "n",
		name: "custom",
		driver: "bridge",
		labels: {},
		containerIds: ["c"],
	});
	expect(f.calls.at(0)?.path).toBe("/networks/name%2Fa");
	expect(
		await fixture(200, {
			Id: "n",
			Name: "custom",
			Driver: "bridge",
			Labels: {},
			Containers: null,
		}).client.inspectNetwork("n"),
	).toMatchObject({ containerIds: [] });
});

test("connects, disconnects and removes networks separately", async () => {
	const f = fixture();
	await f.client.connectNetwork("n/a", "c", ["app"]);
	await f.client.disconnectNetwork("n/a", "c");
	expect(f.calls).toEqual([
		{
			method: "POST",
			path: "/networks/n%2Fa/connect",
			body: { Container: "c", EndpointConfig: { Aliases: ["app"] } },
		},
		{ method: "POST", path: "/networks/n%2Fa/disconnect", body: { Container: "c" } },
	]);
	const removed = fixture(204);
	await removed.client.removeNetwork("n/a");
	expect(removed.calls).toEqual([{ method: "DELETE", path: "/networks/n%2Fa", body: undefined }]);
});

test("lists running containers by default with optional stopped containers and label filters", async () => {
	const f = fixture(200, [{ Id: "c", Names: ["/app"], ImageID: "sha256:a", State: "exited", Labels: null }]);
	expect(await f.client.listContainers({ all: true, labels: { owner: "a&b" } })).toEqual([
		{ id: "c", names: ["/app"], imageId: "sha256:a", state: "exited", labels: {} },
	]);
	const query = new URLSearchParams(f.calls.at(0)?.path.split("?").at(1));
	expect(query.get("all")).toBe("true");
	expect(JSON.parse(query.get("filters") ?? "null")).toEqual({ label: ["owner=a&b"] });
	await f.client.listContainers();
	expect(f.calls.at(-1)?.path).toBe("/containers/json?all=false");
});

test("inspects container state and network addresses without interpreting labels", async () => {
	const f = fixture(200, {
		Id: "c",
		Image: "sha256:a",
		State: { Running: false },
		HostConfig: { NanoCpus: 0, Memory: 0 },
		Config: { Labels: { owner: "x" }, Env: ["SECRET=value"] },
		NetworkSettings: { Networks: { custom: { IPAddress: "10.0.0.2", Aliases: null } } },
	});
	expect(await f.client.inspectContainer("c/a")).toEqual({
		env: { SECRET: "value" },
		id: "c",
		imageId: "sha256:a",
		running: false,
		labels: { owner: "x" },
		limits: { nanoCpus: 0, memoryBytes: 0 },
		networks: { custom: { address: "10.0.0.2", aliases: [] } },
	});
	expect(f.calls.at(0)?.path).toBe("/containers/c%2Fa/json");
});

test("creates containers with explicit configuration and no platform policy", async () => {
	const f = fixture(201, { Id: "c" });
	expect(
		await f.client.createContainer({
			name: "my/app",
			image: "sha256:a",
			command: ["node", "app.js"],
			env: { TOKEN: "a=b" },
			labels: { owner: "x" },
			network: "custom",
			aliases: ["app"],
			restartPolicy: "unless-stopped",
		}),
	).toBe("c");
	expect(f.calls.at(0)).toEqual({
		method: "POST",
		path: "/containers/create?name=my%2Fapp",
		body: {
			Image: "sha256:a",
			Cmd: ["node", "app.js"],
			Env: ["TOKEN=a=b"],
			Labels: { owner: "x" },
			HostConfig: { NetworkMode: "custom", RestartPolicy: { Name: "unless-stopped" } },
			NetworkingConfig: { EndpointsConfig: { custom: { Aliases: ["app"] } } },
		},
	});
	await f.client.createContainer({ name: "minimal", image: "app" });
	expect(JSON.parse(JSON.stringify(f.calls.at(-1)?.body))).toEqual({ Image: "app", HostConfig: {} });
});

test("starts, stops and removes containers without deleting volumes or forcing removal", async () => {
	const f = fixture(204);
	await f.client.startContainer("c/a");
	await f.client.stopContainer("c/a", 30);
	await f.client.removeContainer("c/a");
	expect(f.calls).toEqual([
		{ method: "POST", path: "/containers/c%2Fa/start", body: undefined },
		{ method: "POST", path: "/containers/c%2Fa/stop?t=30", body: undefined },
		{ method: "DELETE", path: "/containers/c%2Fa", body: undefined },
	]);
	await fixture(304).client.startContainer("c");
	await fixture(304).client.stopContainer("c", 0);
});

test("image inspection and pulling are independent operations", async () => {
	const f = fixture(200, { Id: "sha256:a" });
	expect(await f.client.inspectImage("registry/app:local")).toEqual({ id: "sha256:a" });
	expect(f.calls.at(0)?.path).toBe("/images/registry%2Fapp%3Alocal/json");
	const pull = fixture(200, undefined, '{"status":"pulling"}\n{"status":"done"}\n');
	await pull.client.pullImage("registry/app:local");
	expect(pull.calls).toEqual([
		{ method: "POST", path: "/images/create?fromImage=registry%2Fapp%3Alocal", body: undefined },
	]);
});

test("inspection returns null for missing objects; mutations expose absence and conflicts", async () => {
	const f = fixture(404, { message: "secret" });
	expect(await f.client.inspectContainer("c")).toBeNull();
	expect(await f.client.inspectNetwork("n")).toBeNull();
	expect(await f.client.inspectImage("app")).toBeNull();
	await expect(f.client.removeContainer("c")).rejects.toMatchObject({ kind: "not-found" });
	await expect(fixture(409).client.removeNetwork("n")).rejects.toMatchObject({ kind: "conflict" });
});

test("sanitizes transport errors and unsuccessful responses", async () => {
	const client = new DockerClient({
		async request() {
			throw new Error("SECRET");
		},
	});
	await expect(client.listContainers()).rejects.toEqual(new DockerClientError("unavailable"));
	await expect(fixture(500, { message: "SECRET" }).client.listContainers()).rejects.toEqual(
		new DockerClientError("unavailable"),
	);
	await expect(fixture(201, []).client.listContainers()).rejects.toEqual(new DockerClientError("unavailable"));
});

test.each(["not json", "{}", '[{"Id":"c"}]'])("rejects invalid container lists: %s", async (raw) => {
	await expect(fixture(200, undefined, raw).client.listContainers()).rejects.toEqual(
		new DockerClientError("invalid-response"),
	);
});

test("validates every returned resource and creation identity", async () => {
	const f = fixture(200, {});
	await expect(f.client.inspectContainer("c")).rejects.toMatchObject({ kind: "invalid-response" });
	await expect(f.client.inspectNetwork("n")).rejects.toMatchObject({ kind: "invalid-response" });
	await expect(f.client.inspectImage("app")).rejects.toMatchObject({ kind: "invalid-response" });
	await expect(fixture(201, { Id: "" }).client.createNetwork({ name: "n", driver: "bridge" })).rejects.toMatchObject({
		kind: "invalid-response",
	});
	await expect(fixture(201, {}).client.createContainer({ name: "c", image: "app" })).rejects.toMatchObject({
		kind: "invalid-response",
	});
});

test.each(['{"error":"SECRET"}\n', '{"errorDetail":{"message":"SECRET"}}\n', "broken\n", "null\n"])(
	"detects failures inside successful image pull responses: %s",
	async (raw) => {
		await expect(fixture(200, undefined, raw).client.pullImage("app")).rejects.toBeInstanceOf(DockerClientError);
	},
);
test("reads bounded timestamped log tails and decodes Docker multiplex frames", async () => {
	const frame = (stream: number, content: string) => {
		const bytes = Buffer.from(content);
		const header = Buffer.alloc(8);
		header[0] = stream;
		header.writeUInt32BE(bytes.length, 4);
		return Buffer.concat([header, bytes]);
	};
	const bytes = Buffer.concat([frame(1, "hello 🌍\n"), frame(2, "failure\n")]);
	const calls: string[] = [];
	const client = new DockerClient({
		async request(_method, path) {
			calls.push(path);
			return { status: 200, body: "", bytes };
		},
	});
	expect(await client.readContainerLogs("a/b")).toBe("hello 🌍\nfailure\n");
	expect(calls).toEqual(["/containers/a%2Fb/logs?stdout=true&stderr=true&timestamps=true&tail=200&follow=false"]);
	const malformed = new DockerClient({
		async request() {
			return { status: 200, body: "", bytes: bytes.subarray(0, 9) };
		},
	});
	await expect(malformed.readContainerLogs("c")).rejects.toMatchObject({ kind: "invalid-response" });
});
test("container inspection normalizes environment values for log redaction", async () => {
	const f = fixture(200, {
		Id: "c",
		Image: "image",
		State: { Running: true },
		HostConfig: { NanoCpus: 0, Memory: 0 },
		Config: { Labels: {}, Env: ["PASSWORD=a=b", "EMPTY="] },
		NetworkSettings: { Networks: {} },
	});
	expect((await f.client.inspectContainer("c"))?.env).toEqual({ PASSWORD: "a=b", EMPTY: "" });
});
