import { chromium, test as base, expect } from "@playwright/test";

import { ContainerEnvironment } from "./container-environment.ts";
import { captureDiagnostics } from "./diagnostics.ts";

export const test = base.extend<{ environment: ContainerEnvironment; onboarding: boolean }>({
	onboarding: [false, { option: true }],
	environment: async ({ onboarding }, use, info) => {
		const environment = new ContainerEnvironment();
		try {
			await environment.start(onboarding ? "setup" : "ready");
			await use(environment);
		} finally {
			try {
				await captureDiagnostics(environment);
				await info.attach("cluster", { body: environment.directory, contentType: "text/plain" });
			} finally {
				await environment.close();
			}
		}
	},
	context: async ({ environment }, use) => {
		const browser = await chromium.connect(await environment.startBrowser());
		const context = await browser.newContext();
		if (environment.managementToken)
			await context.addCookies([
				{
					name: "__Host-paas_management",
					value: environment.managementToken,
					url: environment.url(""),
					secure: true,
					httpOnly: true,
				},
			]);
		try {
			await use(context);
		} finally {
			await context.close();
			await browser.close();
		}
	},
});

export { expect };
