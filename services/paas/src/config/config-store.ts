import { createHash } from "node:crypto";

import type { FileReader, FileWriteOptions, FileWriter } from "../util/file.ts";
import { parseYaml, stringifyYaml, YamlError } from "../util/yaml.ts";
import type { ConfigDocument } from "./types.ts";

const CONFIG_PATH = "/etc/homelab-paas/config.yaml";

export interface IConfigStore {
	/** Reads parsed YAML and an opaque content revision; throws a sanitized infrastructure error. */
	read(): Promise<ConfigDocument>;
	/** Atomically replaces YAML with restricted permissions. A supplied revision is checked just before replacement. */
	write(value: unknown, expectedRevision?: string): Promise<ConfigDocument>;
}

export class ConfigRevisionConflict extends Error {}

export class FileConfigStore implements IConfigStore {
	constructor(
		private readonly readFile: FileReader,
		private readonly writeFile: FileWriter,
	) {}
	async read(): Promise<ConfigDocument> {
		try {
			const content = await this.readFile(CONFIG_PATH);
			if (!content) throw new Error("Configuration file is missing or empty");
			return this.document(content);
		} catch (cause) {
			throw new Error(
				"Cannot load platform configuration; check /etc/homelab-paas/config.yaml against the platform configuration contract",
				{ cause },
			);
		}
	}
	async write(value: unknown, expectedRevision?: string): Promise<ConfigDocument> {
		try {
			const content = stringifyYaml(value);
			const document = this.document(content);
			const options: FileWriteOptions = { mode: 0o600 };
			if (expectedRevision !== undefined) {
				options.beforeRename = async () => {
					const current = await this.readFile(CONFIG_PATH);
					if (current === undefined || this.revision(current) !== expectedRevision)
						throw new ConfigRevisionConflict("Platform configuration changed before replacement");
				};
			}
			await this.writeFile(CONFIG_PATH, content, options);
			return document;
		} catch (cause) {
			if (cause instanceof ConfigRevisionConflict) throw cause;
			throw new Error("Cannot save platform configuration", { cause });
		}
	}
	private document(content: string): ConfigDocument {
		try {
			return {
				value: parseYaml(content, CONFIG_PATH),
				revision: this.revision(content),
			};
		} catch (error) {
			if (!(error instanceof YamlError)) throw error;
			// YAML parser diagnostics can quote the input line, including enrollment credentials.
			throw new Error(`${error.location}: ${error.message}`);
		}
	}

	private revision(content: string): string {
		return createHash("sha256").update(content).digest("hex");
	}
}
