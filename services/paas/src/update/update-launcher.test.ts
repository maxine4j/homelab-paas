import type { UiPaasUpdateAttempt, UiPaasVersions } from "@homelab-paas/shared-contracts";
import { expect, it, vi } from "vitest";

import type { CreateControlPlaneUpdaterOptions, DockerControlPlaneContainer } from "../docker/types.ts";
import type { UpdateRecovery } from "./types.ts";
import { UpdateLauncher } from "./update-launcher.ts";

const image = "ghcr.io/example/paas@sha256:" + "a".repeat(64);
const priorId = "b".repeat(64);
const helperId = "c".repeat(64);
const oldImage = "sha256:" + "d".repeat(64);
const helperName = "paas-test-control-plane-updater";
const pin = "ghcr.io/example/paas@" + oldImage;
const time = "2026-01-01T00:00:00.000Z";
const selected: UiPaasVersions = {
	installed: { version: "v1.0.0" },
	status: "update-available",
	candidate: { version: "v2.0.0", image },
};
const preparing: UiPaasUpdateAttempt = {
	attemptId: "attempt",
	image,
	targetVersion: "v2.0.0",
	phase: "preparing",
	startedAt: time,
	updatedAt: time,
};
const binds = ["/test/etc:/etc/paas:z", "/test/var:/var/lib/paas:rw,z", "/var/run/docker.sock:/var/run/docker.sock"];

const fixture = (targetVersion = preparing.targetVersion) => {
	let latest: UiPaasUpdateAttempt | undefined;
	let helper: DockerControlPlaneContainer | null = null;
	const prior: DockerControlPlaneContainer = {
		id: priorId,
		name: "paas",
		imageId: oldImage,
		imageReference: pin,
		running: true,
		startedAt: time,
		config: {
			labels: { "homelab-paas.cluster": "test", "homelab-paas.role": "control-plane" },
			healthcheck: { test: ["CMD", "check"] },
		},
		health: { status: "healthy", probes: [] },
		host: {
			binds: [...binds, "/test/extra:/extra:ro"],
			securityOptions: ["label=type:spc_t", "label=level:s0", "no-new-privileges"],
		},
		networks: { platform: { id: "network", aliases: ["paas"] } },
	};
	const docker = {
		inspectControlPlane: vi.fn(async (id: string) => (id === priorId ? prior : helper)),
		inspectControlPlaneImage: vi.fn(async () => ({ id: oldImage, config: {} })),
		startContainer: vi.fn(async () => {
			expect(latest).toEqual({ ...preparing, targetVersion });
			if (helper) helper.running = true;
		}),
		removeContainer: vi.fn(async () => {
			helper = null;
		}),
	};
	const infrastructure = {
		pruneVolumeHelpers: vi.fn(async () => 42),
		controlPlaneUpdaterName: () => helperName,
		inspectControlPlaneContainer: vi.fn(async () => ({ id: priorId })),
		createControlPlaneUpdater: vi.fn(async (options: Omit<CreateControlPlaneUpdaterOptions, "name" | "labels">) => {
			helper = {
				...prior,
				id: helperId,
				name: helperName,
				running: false,
				startedAt: "0001-01-01T00:00:00Z",
				config: {
					command: options.args,
					labels: { "homelab-paas.cluster": "test", "homelab-paas.role": "control-plane-updater" },
				},
			};
			return helperId;
		}),
	};
	const store = {
		readLatest: vi.fn(async () => latest),
		readHistory: vi.fn(async () => ({ latest: latest ?? null, recent: [] })),
		writeLatest: vi.fn(async (attempt: UiPaasUpdateAttempt) => {
			latest = attempt;
		}),
		readRecovery: vi.fn(async (): Promise<UpdateRecovery | undefined> => undefined),
	};
	const bootstrap = { snapshot: vi.fn(async () => ({ image: pin, bytes: Buffer.from("bootstrap") })) };
	const discovery = { discover: vi.fn(async (): Promise<UiPaasVersions> => selected) };
	const newLauncher = () =>
		new UpdateLauncher(
			docker,
			infrastructure,
			store,
			bootstrap,
			discovery,
			"test",
			() => "attempt",
			() => Date.parse(time),
		);
	return { docker, infrastructure, store, bootstrap, discovery, newLauncher, launcher: newLauncher(), prior };
};

it("serializes concurrent admissions and reserves the helper before writing and starting", async () => {
	const { launcher, infrastructure, docker, store } = fixture();
	const first = launcher.launch(image);
	const second = launcher.launch(image);
	await expect(first).resolves.toEqual({ attemptId: "attempt" });
	await expect(second).rejects.toMatchObject({ code: "active", attemptId: "attempt" });
	await expect(launcher.history()).resolves.toMatchObject({
		admission: "active",
		latest: preparing,
		attemptId: "attempt",
	});
	expect(infrastructure.createControlPlaneUpdater).toHaveBeenCalledExactlyOnceWith({
		imageId: oldImage,
		entrypoint: ["node", "dist/update/updater-main.js"],
		args: ["attempt", "test", priorId],
		host: { binds, securityOptions: ["label=type:spc_t", "label=level:s0"] },
	});
	expect(store.writeLatest).toHaveBeenCalledExactlyOnceWith(preparing);
	expect(docker.startContainer).toHaveBeenCalledExactlyOnceWith(helperId);
});

it.each(["ghcr.io/example/paas:v2.0.0", image.replace(/a$/, "b")])("rejects ineligible selection %s", async (input) => {
	const { launcher, infrastructure } = fixture();
	await expect(launcher.launch(input)).rejects.toMatchObject({ code: "ineligible" });
	expect(infrastructure.createControlPlaneUpdater).not.toHaveBeenCalled();
});

it("rechecks Latest eligibility and records the selected commit", async () => {
	const version = "b".repeat(40);
	const { launcher, discovery, store } = fixture(version);
	discovery.discover.mockResolvedValueOnce({ ...selected, candidate: { version, image } });
	await expect(launcher.launch(image, "latest")).resolves.toEqual({ attemptId: "attempt" });
	expect(discovery.discover).toHaveBeenCalledExactlyOnceWith("latest");
	expect(store.writeLatest).toHaveBeenCalledExactlyOnceWith({ ...preparing, targetVersion: version });
});

it("reports unavailable discovery and declines a candidate with no version comparison", async () => {
	const { launcher, discovery, infrastructure } = fixture();
	discovery.discover.mockResolvedValueOnce({
		status: "discovery-failed",
		installed: {},
		reason: "registry-unavailable",
		message: "Unavailable",
	});
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	discovery.discover.mockResolvedValueOnce({ ...selected, status: "comparison-unavailable" });
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "ineligible" });
	expect(infrastructure.createControlPlaneUpdater).not.toHaveBeenCalled();
});

it("does not reserve a helper when the installed pin does not resolve to the running image", async () => {
	const { launcher, docker, infrastructure } = fixture();
	docker.inspectControlPlaneImage.mockResolvedValueOnce({ id: "different", config: {} });
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	expect(docker.inspectControlPlaneImage).toHaveBeenCalledExactlyOnceWith(pin);
	expect(infrastructure.createControlPlaneUpdater).not.toHaveBeenCalled();
});

it("does not start without a durable attempt and releases the unstarted reservation", async () => {
	const { launcher, store, docker } = fixture();
	store.writeLatest.mockRejectedValueOnce(new Error("storage unavailable"));
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	expect(docker.startContainer).not.toHaveBeenCalled();
	expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(helperId);
});

it("preserves the previous record when Docker cannot create the reservation", async () => {
	const { launcher, store, infrastructure, docker } = fixture();
	await store.writeLatest({ ...preparing, attemptId: "previous", phase: "succeeded" });
	infrastructure.createControlPlaneUpdater.mockRejectedValueOnce(new Error("Docker unavailable"));
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	expect(docker.startContainer).not.toHaveBeenCalled();
	expect(await store.readLatest()).toMatchObject({ attemptId: "previous", phase: "succeeded" });
});

it("cleans up a confirmed never-started helper and records launch failure", async () => {
	const { launcher, docker, store, infrastructure } = fixture();
	docker.startContainer.mockRejectedValueOnce(new Error("start failed"));
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith(helperId);
	expect(await store.readLatest()).toMatchObject({ phase: "failed", failureCode: "launch-failed" });
	await expect(launcher.pruneUnused()).resolves.toBe(42);
	expect(infrastructure.pruneVolumeHelpers).toHaveBeenCalledOnce();
});

it("preserves the reservation and record if a failed start cannot be verified", async () => {
	const { launcher, docker, store } = fixture();
	docker.startContainer.mockImplementationOnce(async () => {
		docker.inspectControlPlane.mockRejectedValueOnce(new Error("inspection unavailable"));
		throw new Error("start response lost");
	});
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "unavailable" });
	expect(docker.removeContainer).not.toHaveBeenCalled();
	expect(store.writeLatest).toHaveBeenCalledTimes(1);
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "active" });
	await expect(launcher.pruneUnused()).resolves.toBeUndefined();
});

it("accepts a running helper after a lost start response", async () => {
	const { launcher, docker, store } = fixture();
	const start = docker.startContainer.getMockImplementation()!;
	docker.startContainer.mockImplementationOnce(async () => {
		await start();
		throw new Error("response lost");
	});
	await expect(launcher.launch(image)).resolves.toEqual({ attemptId: "attempt" });
	expect(docker.removeContainer).not.toHaveBeenCalled();
	expect(store.writeLatest).toHaveBeenCalledTimes(1);
});

it("waits for an in-progress prune before reserving a helper", async () => {
	const { launcher, infrastructure } = fixture();
	const entered = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<number>();
	infrastructure.pruneVolumeHelpers.mockImplementationOnce(() => {
		entered.resolve();
		return finish.promise;
	});
	const prune = launcher.pruneUnused();
	await entered.promise;
	const launch = launcher.launch(image);
	await Promise.resolve();
	expect(infrastructure.createControlPlaneUpdater).not.toHaveBeenCalled();
	finish.resolve(42);
	await expect(prune).resolves.toBe(42);
	await expect(launch).resolves.toEqual({ attemptId: "attempt" });
});

it("defers startup prune in a new process while the helper is still active, even with terminal status", async () => {
	const { launcher, newLauncher, store, docker, infrastructure } = fixture();
	await launcher.launch(image);
	await store.writeLatest({ ...preparing, phase: "succeeded" });
	await expect(newLauncher().pruneUnused()).resolves.toBeUndefined();
	expect(infrastructure.pruneVolumeHelpers).not.toHaveBeenCalled();
	await docker.removeContainer();
	await expect(newLauncher().pruneUnused()).resolves.toBe(42);
});

it("defers prune when the finished helper left a recovery snapshot", async () => {
	const { launcher, store, infrastructure } = fixture();
	await store.writeLatest({ ...preparing, phase: "succeeded" });
	store.readRecovery.mockResolvedValue({
		priorContainerId: priorId,
		priorImageId: oldImage,
		priorContainerName: "paas",
		bootstrapBytes: Buffer.from("bootstrap"),
	});
	await expect(launcher.pruneUnused()).resolves.toBeUndefined();
	await expect(launcher.launch(image)).rejects.toMatchObject({ code: "recovery-required", attemptId: "attempt" });
	expect(infrastructure.pruneVolumeHelpers).not.toHaveBeenCalled();
});

it("reports admission unavailable when the reservation cannot be inspected", async () => {
	const { launcher, docker } = fixture();
	docker.inspectControlPlane.mockRejectedValueOnce(new Error("private Docker failure"));
	await expect(launcher.history()).rejects.toMatchObject({
		code: "unavailable",
		message: "Control-plane update is unavailable",
	});
});

it.each(["replacing", "checking-health", "rolling-back", "rollback-failed"] as const)(
	"protects an interrupted %s attempt after the helper disappears",
	async (phase) => {
		const { launcher, store, infrastructure } = fixture();
		await store.writeLatest({ ...preparing, phase });
		await expect(launcher.pruneUnused()).resolves.toBeUndefined();
		await expect(launcher.launch(image)).rejects.toMatchObject({ code: "recovery-required", attemptId: "attempt" });
		expect(infrastructure.pruneVolumeHelpers).not.toHaveBeenCalled();
		expect(infrastructure.createControlPlaneUpdater).not.toHaveBeenCalled();
		expect(await store.readLatest()).toMatchObject({ phase });
	},
);
