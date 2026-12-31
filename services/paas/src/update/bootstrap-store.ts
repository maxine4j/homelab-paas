import { z } from "zod";

import type * as files from "../util/file.ts";
import { editableYamlString, parseYaml } from "../util/yaml.ts";
import { type BootstrapSnapshot, updateImagePattern } from "./types.ts";

const composeSchema = z.object({
	include: z.undefined().optional(),
	services: z.object({
		paas: z.object({ extends: z.undefined().optional() }),
	}),
});
const literalPin =
	/^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?\/)?(?:[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*\/)*[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$/;

export class BootstrapStoreError extends Error {
	constructor(
		readonly code: "unsupported" | "unavailable" | "changed" | "write-failed",
		options?: ErrorOptions,
	) {
		super(`Installed bootstrap ${code === "changed" ? "changed since snapshot" : code}`, options);
		this.name = "BootstrapStoreError";
	}
}

export interface IBootstrapStore {
	/** Reads a single installed Compose file and its explicit control-plane image pin. */
	snapshot(): Promise<BootstrapSnapshot>;
	/** Changes the pin only if the file still matches the supplied snapshot. */
	writePin(original: Uint8Array, image: string): Promise<void>;
	/** Restores the original bytes if the file is unchanged or contains exactly the pin written by this attempt. */
	restore(original: Uint8Array, attemptedImage: string): Promise<void>;
}

export class BootstrapStore implements IBootstrapStore {
	constructor(
		private readonly fs: typeof files,
		private readonly path = "/etc/homelab-paas/docker-compose.yaml",
	) {}

	async snapshot(): Promise<BootstrapSnapshot> {
		const bytes = await this.read();
		return { bytes, image: this.editablePin(bytes).value };
	}

	async writePin(original: Uint8Array, image: string): Promise<void> {
		const replacement = this.replacement(original, image);
		const current = await this.read();
		if (!current.equals(original)) throw new BootstrapStoreError("changed");
		if (!current.equals(replacement)) await this.write(replacement);
	}

	async restore(original: Uint8Array, attemptedImage: string): Promise<void> {
		const replacement = this.replacement(original, attemptedImage);
		const current = await this.read();
		if (current.equals(original)) return;
		if (!current.equals(replacement)) throw new BootstrapStoreError("changed");
		await this.write(original);
	}

	private replacement(original: Uint8Array, image: string): Buffer {
		const pin = this.editablePin(original);
		if (!updateImagePattern.test(image)) throw new BootstrapStoreError("unsupported");
		return Buffer.from(pin.replace(image));
	}

	private editablePin(bytes: Uint8Array): ReturnType<typeof editableYamlString> {
		try {
			const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
			composeSchema.parse(parseYaml(source, this.path));
			const pin = editableYamlString(source, this.path, ["services", "paas", "image"]);
			if (!literalPin.test(pin.value)) throw new Error("Expected a literal image pin");
			return pin;
		} catch (cause) {
			throw new BootstrapStoreError("unsupported", { cause });
		}
	}

	private async read(): Promise<Buffer> {
		try {
			if (!(await this.fs.lstat(this.path)).isFile()) throw new BootstrapStoreError("unsupported");
			return await this.fs.readFileBytes(this.path);
		} catch (cause) {
			if (cause instanceof BootstrapStoreError) throw cause;
			throw new BootstrapStoreError("unavailable", { cause });
		}
	}

	private async write(bytes: Uint8Array): Promise<void> {
		try {
			await this.fs.atomicWriteFile(this.path, bytes, { mode: 0o600 });
		} catch (cause) {
			throw new BootstrapStoreError("write-failed", { cause });
		}
	}
}
