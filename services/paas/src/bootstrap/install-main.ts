import { z } from "zod";

import { AuthStore } from "../ingress/auth/auth-store.ts";
import * as files from "../util/file.ts";
import { ApplianceBootstrap } from "./appliance-bootstrap.ts";
import type { BootstrapIdentity, BootstrapInput } from "./types.ts";

const statusSchema = z.object({
	gateway: z.object({
		state: z.string().regex(/^[a-z-]+$/),
		reason: z.string().regex(/^[a-z-]+$/),
		forwardingReady: z.boolean(),
	}),
	envoy: z.object({ ready: z.boolean() }),
	tls: z.object({ ready: z.boolean() }),
	dns: z.object({ code: z.string().regex(/^[a-z-]+$/) }),
	management: z.object({ ready: z.boolean() }),
});

const readInput = async (): Promise<BootstrapInput> => {
	let content = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) {
		content += chunk;
		if (content.length > 8192) throw new Error("Initialization input exceeds its limit");
	}
	const [baseDomain, token, end, extra] = content.split("\n");
	if (!baseDomain || !token || end !== "" || extra !== undefined)
		throw new Error("Expected domain and token on stdin");
	return { baseDomain: baseDomain.trim().toLowerCase(), token };
};

const printIdentity = ({ clusterId, hostname, setupStatus }: BootstrapIdentity): void => {
	process.stdout.write(`${clusterId}\t${hostname}\t${setupStatus}\n`);
};

const readProgress = async (): Promise<z.infer<typeof statusSchema>> => {
	const response = await fetch("http://127.0.0.1:8080/_paas/bootstrap-status", {
		signal: AbortSignal.timeout(8000),
		redirect: "error",
	});
	if (!response.ok) throw new Error("Bootstrap status unavailable");
	return statusSchema.parse(await response.json());
};

const printProgress = async (): Promise<void> => {
	const { gateway, envoy, tls, dns, management } = await readProgress();
	process.stdout.write(
		[gateway.state, gateway.reason, envoy.ready, tls.ready, dns.code, management.ready].join("\t") + "\n",
	);
};

const mode = process.argv.at(2);
try {
	if (process.argv.length !== 3) throw new Error("Unexpected arguments");
	const appliance = new ApplianceBootstrap(files, (path, domain) => new AuthStore(path, domain), process.geteuid!());
	switch (mode) {
		case "protocol":
			process.stdout.write("1\n");
			break;
		case "initialize":
			printIdentity(await appliance.initialize(readInput));
			break;
		case "identity":
			printIdentity(await appliance.identity());
			break;
		case "setup-code": {
			const setup = await appliance.issueSetupCode();
			process.stdout.write(setup ? `${setup.code}\t${setup.expiresAt}\n` : "complete\n");
			break;
		}
		case "progress":
			await printProgress();
			break;
		case "verify-management":
			process.exitCode = (await readProgress()).management.ready ? 0 : 1;
			break;
		default:
			throw new Error("Unknown bootstrap operation");
	}
} catch {
	// Configuration diagnostics may quote input values. Report only fixed operator-facing messages.
	const message =
		mode === "initialize"
			? "Appliance initialization failed. Check the base domain, DigitalOcean token and private installation files."
			: mode === "progress" || mode === "verify-management"
				? "Control-plane bootstrap status is unavailable."
				: "Cannot read appliance setup state. Check the configuration, initialization record and authentication database.";
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
}
