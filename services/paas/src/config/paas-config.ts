import { createHash } from "node:crypto";

import type {
	JsonValue,
	ParsedServiceDescriptor,
	ServiceDescriptor,
	UiConfigField,
	UiConfigUpdate,
	UiEditableConfig,
} from "@homelab-paas/shared-contracts";
import {
	maxServiceResourceIdLength,
	parseDescriptor,
	primaryIngressResourceId,
	serviceIdSchema,
	uiPaasReleaseTracks,
} from "@homelab-paas/shared-contracts";
import { z } from "zod";

import type { IChangeBus } from "../events/change-bus.ts";
import type { GitFileSource } from "../git/types.ts";
import { dnsName, inZone, isTailnetAddress, normalizeAddress, normalizeName } from "../ingress/dns/record-schema.ts";
import { resourceHostnames, serviceHostname } from "../ingress/ingress-hostnames.ts";
import { createLogger } from "../util/logger.ts";
import { parseYaml } from "../util/yaml.ts";
import { ConfigRevisionConflict, type IConfigStore } from "./config-store.ts";
import { resolveDomainTemplate } from "./domain-template-resolver.ts";
import { resolveImageTag } from "./image-tag-resolver.ts";
import { LogRedactor, type ILogRedactor } from "./log-redactor.ts";
import { redactSecrets } from "./secret-redaction.ts";
import type { ConfigDocument, PlatformConfig } from "./types.ts";

const dnsTokenPath = "dns.digitalOcean.apiToken";
const publicIngressTargetPath = "dns.publicIngressTarget";

export interface IPaasConfig {
	createLogRedactor(): ILogRedactor;
	getClusterId(): string;
	getIngressConfig(): PlatformConfig["ingress"];
	getDnsConfig(): PlatformConfig["dns"];
	getRevision(): string;
	getGitConfig(): PlatformConfig["git"];
	getGitEnvironment(): Readonly<Record<string, string | undefined>>;
	getReconciliationConfig(): PlatformConfig["reconciliation"];
	/** Tests membership in the accepted configuration without copying service sources. */
	hasService(serviceId: string): boolean;
	getServices(): PlatformConfig["services"];
	/** Independent public snapshot. Secret values are never included. */
	getEditableConfig(): UiEditableConfig;
	/** Validates, persists, then publishes. Throws ConfigEditError; omitted fields retain their disk values. */
	updateConfig(update: UiConfigUpdate): Promise<UiEditableConfig>;
	/** Redacts known platform secrets and additional caller-supplied secrets. */
	redact(value: string, additionalSecrets?: string[]): string;
	sanitize(value: unknown, additionalSecrets?: string[]): JsonValue;
}

export class ConfigEditError extends Error {
	constructor(
		public readonly kind: "invalid" | "conflict" | "unavailable",
		options?: ErrorOptions,
	) {
		super(
			kind === "invalid"
				? "Invalid configuration edit; check values and read-only fields"
				: kind === "conflict"
					? "Configuration changed; reload before saving"
					: "Cannot save configuration; check host file access and retry",
			options,
		);
	}
}

export class PaasConfig implements IPaasConfig {
	private readonly log = createLogger(PaasConfig.name);
	private current: PlatformConfig | undefined;
	private document: ConfigDocument | undefined;
	private pending: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly store: IConfigStore,
		private readonly environment: Readonly<Record<string, string | undefined>> = {},
		private readonly changes?: IChangeBus,
	) {}
	async load(): Promise<PlatformConfig> {
		return this.serial(async () => {
			const document = await this.store.read();
			const next = this.parseDocument(document.value);
			this.assertCompatible(next);
			const changed = this.document?.revision !== document.revision;
			this.current = next;
			this.document = document;
			if (changed) this.changes?.publish({ desiredInputs: true });
			return structuredClone(next);
		});
	}

	getBuildRevision(): string {
		return this.environment["BUILD_SHA"] || "unknown";
	}

	/** Failed reloads retain the last validated configuration and report the cause. */
	async reload(): Promise<void> {
		try {
			await this.load();
		} catch (err) {
			this.log.error(
				{ err },
				"Cannot reload platform configuration; retaining previous configuration; check config.yaml",
			);
		}
	}

	getClusterId(): string {
		return this.requireConfig().metadata.clusterId;
	}
	getIngressConfig(): PlatformConfig["ingress"] {
		return structuredClone(this.requireConfig().ingress);
	}
	getDnsConfig(): PlatformConfig["dns"] {
		return structuredClone(this.requireConfig().dns);
	}
	getGitConfig(): PlatformConfig["git"] {
		return structuredClone(this.requireConfig().git);
	}
	getGitEnvironment(): Readonly<Record<string, string | undefined>> {
		return { ...this.environment };
	}
	getReconciliationConfig(): PlatformConfig["reconciliation"] {
		return structuredClone(this.requireConfig().reconciliation);
	}
	hasService(serviceId: string): boolean {
		return Object.hasOwn(this.requireConfig().services, serviceId);
	}
	getServices(): PlatformConfig["services"] {
		return structuredClone(this.requireConfig().services);
	}
	getEditableConfig(): UiEditableConfig {
		const { metadata: _metadata, ...current } = this.requireConfig();
		const fields: UiConfigField[] = [];
		const visit = (value: unknown, path: string): void => {
			if (value === undefined) return;
			if (path !== "services" && typeof value === "object" && value !== null && !Array.isArray(value)) {
				for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
				return;
			}
			const secret = path === dnsTokenPath;
			const safe = this.sanitize(value);
			const comparable =
				path === "services"
					? Object.fromEntries(
							Object.entries(current.services).map(([id, source]) => [
								id,
								{ ...source, ...(source.accessToken ? { accessToken: "[redacted]" } : {}) },
							]),
						)
					: value;
			fields.push({
				path,
				kind: secret
					? "secret"
					: path === "services"
						? "json"
						: Array.isArray(value)
							? "list"
							: typeof value === "number"
								? "number"
								: "text",
				...(secret ? { configured: Boolean(value) } : { value: safe }),
				managedByEnvironment: false,
				readOnly:
					path === "ingress.baseDomain" || (!secret && JSON.stringify(safe) !== JSON.stringify(comparable)),
			});
		};
		visit(current, "");
		if (current.dns.publicIngressTarget === undefined) visit("", publicIngressTargetPath);
		return { config: this.sanitize(current), revision: this.document!.revision, fields };
	}

	getRevision(): string {
		return this.document!.revision;
	}

	async updateConfig(update: UiConfigUpdate): Promise<UiEditableConfig> {
		return this.serial(async () => {
			try {
				if (!update.changes.length || update.changes.length > 128) throw new ConfigEditError("invalid");
				const snapshot = this.getEditableConfig();
				const document = await this.store.read();
				if (update.revision !== snapshot.revision || document.revision !== snapshot.revision)
					throw new ConfigEditError("conflict");
				const candidate = structuredClone(document.value) as Record<string, unknown>;
				const seen = new Set<string>();
				for (const change of update.changes) {
					const field = snapshot.fields.find((entry) => entry.path === change.path);
					if (
						!field
						|| field.readOnly
						|| seen.has(change.path)
						|| (field.kind === "secret"
							&& (typeof change.value !== "string" || !change.value || change.value === "[redacted]"))
					)
						throw new ConfigEditError("invalid");
					seen.add(change.path);
					if (
						change.path === "services"
						&& change.value
						&& typeof change.value === "object"
						&& !Array.isArray(change.value)
					) {
						const services = structuredClone(change.value);
						for (const [id, source] of Object.entries(services)) {
							if (
								!source
								|| typeof source !== "object"
								|| Array.isArray(source)
								|| source["accessToken"] !== "[redacted]"
							)
								continue;
							const previous = this.requireConfig().services[id];
							if (!previous?.accessToken || source["remote"] !== previous.remote)
								throw new ConfigEditError("invalid");
							source["accessToken"] = previous.accessToken;
						}
						candidate["services"] = services;
						continue;
					}
					const parts = change.path.split(".");
					let parent = candidate;
					for (const key of parts.slice(0, -1)) {
						parent[key] ??= {};
						parent = parent[key] as Record<string, unknown>;
					}
					const key = parts.at(-1)!;
					if (change.path === publicIngressTargetPath && change.value === "") delete parent[key];
					else parent[key] = structuredClone(change.value);
				}
				let next: PlatformConfig;
				try {
					next = this.parseDocument(candidate);
					this.assertCompatible(next);
				} catch (cause) {
					throw new ConfigEditError("invalid", { cause });
				}
				const saved = await this.store.write(candidate, document.revision);
				this.document = saved;
				this.current = next;
				this.changes?.publish({ desiredInputs: true });
				return this.getEditableConfig();
			} catch (cause) {
				if (cause instanceof ConfigEditError) throw cause;
				if (cause instanceof ConfigRevisionConflict) throw new ConfigEditError("conflict", { cause });
				throw new ConfigEditError("unavailable", { cause });
			}
		});
	}

	redact(value: string, additionalSecrets: string[] = []): string {
		return redactSecrets(value, this.logSecrets(additionalSecrets));
	}

	createLogRedactor(): ILogRedactor {
		return new LogRedactor();
	}

	private logSecrets(additionalSecrets: string[]): string[] {
		const current = this.requireConfig();
		const secrets = [
			current.dns.digitalOcean.apiToken,
			...Object.values(current.services).map((source) => source.accessToken),
			...additionalSecrets,
		]
			.filter((entry): entry is string => Boolean(entry))
			.sort((a, b) => b.length - a.length);
		return secrets;
	}

	sanitize(value: unknown, additionalSecrets: string[] = []): JsonValue {
		const visit = (entry: unknown, key = ""): JsonValue => {
			if (/secret|password|token|signingkey|authkey|command|credentials/i.test(key)) return "[redacted]";
			if (typeof entry === "string") return this.redact(entry, additionalSecrets);
			if (typeof entry === "number" || typeof entry === "boolean" || entry === null) return entry;
			if (Array.isArray(entry)) return entry.map((value) => visit(value));
			if (typeof entry === "object")
				return Object.fromEntries(
					Object.entries(entry)
						.filter(([, value]) => value !== undefined)
						.map(([key, value]) => [key, visit(value, key)]),
				);
			return null;
		};
		return visit(value);
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pending.then(operation);
		this.pending = result.catch(() => {});
		return result;
	}

	private requireConfig(): PlatformConfig {
		if (!this.current) throw new Error("Platform configuration has not been loaded");
		return this.current;
	}

	private assertCompatible(next: PlatformConfig): void {
		if (this.current && next.ingress.baseDomain !== this.current.ingress.baseDomain)
			throw new Error("The platform base domain is immutable after installation");
	}

	private parseDocument(raw: unknown): PlatformConfig {
		try {
			return parseConfig(raw);
		} catch (cause) {
			throw new Error(
				"Cannot load platform configuration; check /etc/paas/config.yaml against the platform configuration contract",
				{ cause },
			);
		}
	}
}

export function decodeDescriptorYaml(
	content: string,
	serviceId: string,
	revision?: string,
	baseDomain?: string,
	beforeExpansion?: (descriptor: ServiceDescriptor) => void,
): ParsedServiceDescriptor {
	let descriptor: ParsedServiceDescriptor;
	try {
		descriptor = parseDescriptor(parseYaml(content, `${serviceId}.sd.yaml`), serviceId);
	} catch (cause) {
		throw new Error("Invalid service descriptor: check service identity and resource configuration", { cause });
	}
	beforeExpansion?.(descriptor);
	try {
		const primaryId = primaryIngressResourceId(descriptor.resources);
		const primary = primaryId ? descriptor.resources[primaryId] : undefined;
		const primaryHostname =
			baseDomain && (primary?.type === "web" || primary?.type === "static")
				? serviceHostname(serviceId, baseDomain, primary.ingress.network)
				: undefined;
		for (const [resourceId, resource] of Object.entries(descriptor.resources)) {
			if ("image" in resource) resource.image = resolveImageTag(resource.image, revision);
			if (resource.type === "web" || resource.type === "worker") {
				const domains = {
					BASE_DOMAIN: baseDomain,
					SERVICE_DOMAIN: primaryHostname,
					RESOURCE_DOMAIN:
						resource.type === "web" && baseDomain
							? resourceHostnames(
									`${resourceId}.${serviceId}`,
									{ network: resource.ingress.network, primary: false },
									baseDomain,
								)[0]
							: undefined,
				};
				resource.env = resource.env?.map((entry) =>
					"value" in entry ? { ...entry, value: resolveDomainTemplate(entry.value, domains) } : entry,
				);
			}
		}
		return descriptor;
	} catch (cause) {
		throw new Error("Invalid service descriptor: check service identity and resource configuration", { cause });
	}
}

const positive = z.number().int().positive();
const dnsDomain = dnsName.refine((value) => /\.[a-z][a-z0-9-]*$/.test(value));
const maxIngressId = "x".repeat(maxServiceResourceIdLength);
const baseDomainSchema = dnsDomain.refine(
	(domain) =>
		resourceHostnames(`${maxIngressId}.${maxIngressId}`, { network: "tailscale", primary: false }, domain)[0].length
		<= 253,
);
const dns = z.strictObject({
	digitalOcean: z.strictObject({
		apiToken: z.string().refine((token) => /^\S+$/.test(token) && !/\p{Cc}/u.test(token) && token !== "[redacted]"),
	}),
	publicIngressTarget: z
		.union([
			z.ipv4().refine((data) => !isTailnetAddress({ type: "A", data })),
			z
				.ipv6()
				.transform((data) => normalizeAddress("AAAA", data))
				.refine((data) => !isTailnetAddress({ type: "AAAA", data })),
			z.string().transform(normalizeName).pipe(dnsDomain),
		])
		.optional(),
});
const source = z.strictObject({
	remote: z.string().min(1),
	privateKeyPath: z
		.string()
		.startsWith("/")
		// oxlint-disable-next-line no-control-regex -- Reject control characters in credential paths.
		.regex(/^[^\x00-\x1f\x7f]+$/)
		.optional(),
	accessToken: z
		.string()
		.min(1)
		// oxlint-disable-next-line no-control-regex -- Reject control characters in credentials.
		.regex(/^[^\x00-\x1f\x7f]+$/)
		.refine((value) => value !== "[redacted]")
		.optional(),
	branch: z
		.string()
		.min(1)
		.refine((branch) => !branch.startsWith("-"))
		.optional(),
	descriptorPath: z.string().min(1).optional(),
});
const config = z.strictObject({
	releaseTrack: z.enum(uiPaasReleaseTracks).default("latest"),
	ingress: z.strictObject({ baseDomain: baseDomainSchema }),
	dns,
	git: z
		.strictObject({
			pollIntervalSeconds: positive.default(300),
			operationTimeoutSeconds: positive.default(60),
		})
		.prefault({}),
	reconciliation: z
		.strictObject({
			retryBackoffSeconds: positive.default(5),
			maxRetryBackoffSeconds: positive.default(60),
		})
		.prefault({}),
	services: z.record(serviceIdSchema, source),
});

export function deriveClusterId(baseDomain: string): string {
	return `paas-${createHash("sha256").update(baseDomain).digest("hex").slice(0, 16)}`;
}

export function parseConfig(value: unknown): PlatformConfig {
	const result = config.safeParse(value);
	if (!result.success) throw new Error("Invalid platform configuration", { cause: result.error });
	const { data } = result;
	const publicIngressTarget = data.dns.publicIngressTarget;
	if (publicIngressTarget && inZone(publicIngressTarget, data.ingress.baseDomain))
		throw new Error("Invalid platform configuration: the public ingress target must be outside the base domain");
	const services: Record<string, GitFileSource> = {};
	for (const [serviceId, entry] of Object.entries(result.data.services)) {
		const ssh =
			/^ssh:\/\//i.test(entry.remote)
			|| (/^(?:[^@/:\s]+@)?[^/:\s]+:.+/.test(entry.remote) && !entry.remote.includes("://"));
		if (
			(entry.privateKeyPath !== undefined && !ssh)
			|| (entry.accessToken !== undefined && !/^https:\/\//i.test(entry.remote))
		)
			throw new Error("Invalid platform configuration: privateKeyPath requires SSH; accessToken requires HTTPS");
		const descriptorPath = entry.descriptorPath ?? `${serviceId}.sd.yaml`;
		if (
			entry.remote === "local"
				? !descriptorPath.startsWith("/")
				: descriptorPath.startsWith("/") || descriptorPath.split("/").includes("..")
		)
			throw new Error(
				"Invalid platform configuration: descriptorPath must be absolute for local and repository-relative otherwise",
			);
		services[serviceId] = {
			...entry,
			descriptorPath,
			branch: entry.branch ?? (entry.remote === "local" ? undefined : "main"),
		};
	}
	if (result.data.reconciliation.maxRetryBackoffSeconds < result.data.reconciliation.retryBackoffSeconds)
		throw new Error("Invalid platform configuration: retry bounds");
	return { ...data, metadata: { clusterId: deriveClusterId(data.ingress.baseDomain) }, services };
}
