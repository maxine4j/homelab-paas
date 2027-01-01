import { readFile } from "../dist/util/file.js";

/** @implements {import("../../src/releases/version-discovery.ts").IVersionDiscovery} */
export class VersionDiscovery {
	async discover(track = "stable") {
		const version = process.env["BUILD_VERSION"];
		const image = await readFile("/etc/homelab-paas/update-candidate");
		if (!image) throw new Error("Update candidate fixture is missing");
		const stableImage = track === "stable" && (await readFile("/etc/homelab-paas/update-stable-candidate"));
		return {
			installed: { version },
			status: version === "v1.0.0" ? "update-available" : "up-to-date",
			candidate: { image: stableImage || image, version: track === "latest" ? "a".repeat(40) : "v2.0.0" },
		};
	}
}
