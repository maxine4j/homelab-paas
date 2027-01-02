import type { JsonValue } from "@homelab-paas/shared-contracts";

import { FileConfigStore } from "../../config/config-store.ts";
import { LogRedactor } from "../../config/log-redactor.ts";
import type { IPaasConfig } from "../../config/paas-config.ts";
import { PaasConfig } from "../../config/paas-config.ts";
import { redactSecrets } from "../../config/secret-redaction.ts";
import type { PlatformConfig } from "../../config/types.ts";
import type { FileReader, FileWriter } from "../file.ts";

export const createTestPaasConfig = (
	read: FileReader,
	environment: Readonly<Record<string, string | undefined>> = {},
	write: FileWriter = async () => {
		throw new Error("Unexpected configuration write");
	},
): PaasConfig => new PaasConfig(new FileConfigStore(read, write), environment);

/** Retains concise file-reader fixtures while exercising the real store and service. */
export class TestPaasConfig extends PaasConfig {
	constructor(read: FileReader, environment: Readonly<Record<string, string | undefined>> = {}) {
		super(
			new FileConfigStore(read, async () => {
				throw new Error("Unexpected configuration write");
			}),
			environment,
		);
	}
}

type TestConfigValue = Omit<PlatformConfig, "metadata" | "releaseTrack">
	& Partial<Pick<PlatformConfig, "releaseTrack">>;

/** Mutable configuration source for testing consumers across reloads. */
export const testConfigValue = (overrides: Partial<TestConfigValue> = {}): TestConfigValue => ({
	ingress: { baseDomain: "example.test" },
	dns: { digitalOcean: { apiToken: "token" } },
	git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 60 },
	reconciliation: { retryBackoffSeconds: 1, maxRetryBackoffSeconds: 4 },
	services: {},
	...overrides,
});

/** Mutable consumer fixture; configuration policy is tested against PaasConfig itself. */
export const testConfig = (
	{ metadata, ...overrides }: Partial<PlatformConfig> = {},
	environment: Readonly<Record<string, string | undefined>> = {},
): IPaasConfig => {
	const value = testConfigValue(overrides);
	const redact = (text: string, additional: string[] = []): string => {
		return redactSecrets(text, [value.dns.digitalOcean.apiToken, ...additional]);
	};
	const sanitize = (entry: unknown, secrets: string[] = [], key = ""): JsonValue => {
		if (/secret|password|token|signingkey|command|credentials/i.test(key)) return "[redacted]";
		if (typeof entry === "string") return redact(entry, secrets);
		if (typeof entry === "number" || typeof entry === "boolean" || entry === null) return entry;
		if (Array.isArray(entry)) return entry.map((value) => sanitize(value, secrets));
		if (typeof entry === "object")
			return Object.fromEntries(
				Object.entries(entry)
					.filter(([, value]) => value !== undefined)
					.map(([key, value]) => [key, sanitize(value, secrets, key)]),
			);
		return null;
	};
	const source: IPaasConfig = {
		createLogRedactor: () => new LogRedactor(),
		getClusterId: () => metadata?.clusterId ?? "local",
		getIngressConfig: () => value.ingress,
		getDnsConfig: () => value.dns,
		getRevision: () => "fixture",
		getGitConfig: () => value.git,
		getGitEnvironment: () => environment,
		getReconciliationConfig: () => value.reconciliation,
		hasService: (serviceId) => Object.hasOwn(value.services, serviceId),
		getServices: () => value.services,
		getEditableConfig: () => ({ config: sanitize(value), revision: "fixture", fields: [] }),
		updateConfig: async () => {
			throw new Error("Unexpected configuration update");
		},
		redact,
		sanitize,
	};
	return source;
};
