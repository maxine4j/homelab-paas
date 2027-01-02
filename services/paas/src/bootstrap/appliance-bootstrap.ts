import { join } from "node:path/posix";

import { parseConfig } from "../config/paas-config.ts";
import type { IAuthStore } from "../ingress/auth/auth-store.ts";
import { managementHostname } from "../ingress/ingress-hostnames.ts";
import { authDatabasePath, configDirectory, configPath, platformDirectory } from "../store/platform-paths.ts";
import type * as files from "../util/file.ts";
import { parseYaml, stringifyYaml } from "../util/yaml.ts";
import type { BootstrapIdentity, BootstrapInput, BootstrapPaths } from "./types.ts";

const paths: BootstrapPaths = {
	config: configPath,
	stagedConfig: join(configDirectory, ".bootstrap.yaml"),
	database: authDatabasePath,
	initialized: join(platformDirectory, "initialized"),
};

export interface IApplianceBootstrap {
	/** Validates and publishes an initial configuration after the authentication database is ready. */
	initialize(input: () => Promise<BootstrapInput>): Promise<BootstrapIdentity>;
	/** Requires an installed configuration and a usable database. */
	identity(): Promise<BootstrapIdentity>;
	/** Rotates the code only during incomplete onboarding. */
	issueSetupCode(): Promise<{ code: string; expiresAt: number } | undefined>;
}

export class ApplianceBootstrap implements IApplianceBootstrap {
	constructor(
		private readonly fs: Pick<typeof files, "atomicWriteFile" | "lstat" | "isFileError" | "readFile" | "rm">,
		private readonly createAuthStore: (path: string, baseDomain: string) => IAuthStore,
		private readonly uid: number,
		private readonly layout = paths,
	) {}

	async initialize(input: () => Promise<BootstrapInput>): Promise<BootstrapIdentity> {
		if (await this.isPrivateFile(this.layout.config)) return this.identity();
		const marker = await this.readPrivate(this.layout.initialized);
		const database = await this.isPrivateFile(this.layout.database);
		let staged = await this.readPrivate(this.layout.stagedConfig);
		if (staged === undefined) {
			if (marker !== undefined || database)
				throw new Error("Existing installation state requires its configuration");
			const { baseDomain, token } = await input();
			const initial = { ingress: { baseDomain }, dns: { digitalOcean: { apiToken: token } }, services: {} };
			parseConfig(initial);
			staged = stringifyYaml(initial);
			await this.createPrivate(this.layout.stagedConfig, staged);
		}
		const config = this.parse(staged);
		const { baseDomain } = config.ingress;
		const initialization = `${baseDomain}\n`;
		if (marker !== undefined && (marker !== initialization || !database))
			throw new Error("Existing installation state is incomplete or belongs to another domain");
		const auth = this.createAuthStore(this.layout.database, baseDomain);
		if (database) await auth.open();
		else await auth.initializeFresh();
		try {
			if (auth.getSetupStatus() !== "incomplete")
				throw new Error("Completed onboarding requires its existing configuration");
			if (marker === undefined) await this.createPrivate(this.layout.initialized, initialization);
			await this.createPrivate(this.layout.config, staged);
			await this.fs.rm(this.layout.stagedConfig, { force: true });
			return this.describe(config, auth);
		} finally {
			auth.close();
		}
	}

	async identity(): Promise<BootstrapIdentity> {
		return this.withInstalled((config, auth) => this.describe(config, auth));
	}

	async issueSetupCode(): Promise<{ code: string; expiresAt: number } | undefined> {
		return this.withInstalled((_config, auth) => auth.issueSetupCode());
	}

	private async withInstalled<T>(run: (config: ReturnType<typeof parseConfig>, auth: IAuthStore) => T): Promise<T> {
		const content = await this.readPrivate(this.layout.config);
		if (content === undefined) throw new Error("Platform configuration is missing");
		const config = this.parse(content);
		const { baseDomain } = config.ingress;
		if ((await this.readPrivate(this.layout.initialized)) !== `${baseDomain}\n`)
			throw new Error("Appliance initialization record is missing or invalid");
		if (!(await this.isPrivateFile(this.layout.database))) throw new Error("Authentication database is missing");
		const auth = this.createAuthStore(this.layout.database, baseDomain);
		await auth.open();
		try {
			await this.fs.rm(this.layout.stagedConfig, { force: true });
			return run(config, auth);
		} finally {
			auth.close();
		}
	}

	private describe(config: ReturnType<typeof parseConfig>, auth: IAuthStore): BootstrapIdentity {
		return {
			clusterId: config.metadata.clusterId,
			hostname: managementHostname(config.ingress.baseDomain),
			setupStatus: auth.getSetupStatus(),
		};
	}

	private parse(content: string): ReturnType<typeof parseConfig> {
		return parseConfig(parseYaml(content, "platform configuration"));
	}

	private async readPrivate(path: string): Promise<string | undefined> {
		if (!(await this.isPrivateFile(path))) return undefined;
		const content = await this.fs.readFile(path);
		if (content === undefined) throw new Error("Installation file disappeared");
		return content;
	}

	private async isPrivateFile(path: string): Promise<boolean> {
		try {
			const info = await this.fs.lstat(path);
			// A crash after publishing SQLite can leave its private staging hard link behind.
			const unexpectedLinks = path !== this.layout.database && info.nlink !== 1;
			if (!info.isFile() || info.uid !== this.uid || unexpectedLinks || (info.mode & 0o7777) !== 0o600)
				throw new Error("Unsafe appliance installation file");
			return true;
		} catch (error) {
			if (this.fs.isFileError(error, "ENOENT")) return false;
			throw error;
		}
	}

	private async createPrivate(path: string, content: string): Promise<void> {
		await this.fs.atomicWriteFile(path, content, {
			mode: 0o600,
			beforeRename: async () => {
				if (await this.isPrivateFile(path)) throw new Error("Another initialization already wrote this file");
			},
		});
	}
}
