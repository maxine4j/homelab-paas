import { readFile } from "../dist/util/file.js";

/** @implements {import("../../src/releases/version-discovery.ts").IVersionDiscovery} */
export class VersionDiscovery {
	async discover() {
		const version = process.env["BUILD_VERSION"];
		const image = await readFile("/etc/homelab-paas/update-candidate");
		if (!image) throw new Error("Update candidate fixture is missing");
		return {
			installed: { version },
			status: version === "v1.0.0" ? "update-available" : "up-to-date",
			candidate: { image, version: "v2.0.0" },
		};
	}
}
