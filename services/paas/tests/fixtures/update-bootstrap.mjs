import { registerHooks } from "node:module";

import { readFile } from "../dist/util/file.js";
import { runProcess } from "../dist/util/run-process.js";
import { sleep } from "../dist/util/sleep.js";
import { testOptions } from "./test-options.mjs";

// Supply the discovery dependency at the test composition boundary.
const composition = new URL("../dist/start.js", import.meta.url).href;
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (context.parentURL === composition && specifier === "./releases/version-discovery.js")
			return { url: new URL("update-version-discovery.mjs", import.meta.url).href, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});
const { start } = await import(composition);

runProcess(async (lifecycle) => {
	if (process.env["BUILD_VERSION"] === "v2.0.0") {
		// Keep Docker health pending while the test observes the stopped original and live helper.
		while (!(await readFile("/etc/paas/allow-replacement"))) await sleep(100);
	}
	if (process.env["BUILD_VERSION"] === "v1.0.0" && (await readFile("/etc/paas/block-restored-startup"))) {
		// Stay running without serving HTTP so Docker observes an unhealthy restore.
		while (true) await sleep(100);
	}
	await start(lifecycle, testOptions);
});
