import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { mkdtemp, readFile, rm, writeFile } from "../util/file.ts";
import { telemetryServerName, type ITelemetryCertificateIssuer } from "./docker-telemetry-certificates.ts";
import type { TelemetryCertificatePair } from "./types.ts";

const execute = promisify(execFile);
const keyOptions = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "key.pem"];

export class OpenSslTelemetryIssuer implements ITelemetryCertificateIssuer {
	createAuthority(key?: string): Promise<TelemetryCertificatePair> {
		return this.generate(async (cwd) => {
			if (key !== undefined) await writeFile(join(cwd, "key.pem"), key, { mode: 0o600 });
			await this.openssl(cwd, [
				"req",
				"-x509",
				...(key === undefined ? keyOptions : ["-key", "key.pem"]),
				"-subj",
				"/CN=Homelab PaaS Docker Telemetry CA",
				"-days",
				"3650",
				"-sha256",
				"-set_serial",
				this.serial(),
				"-out",
				"cert.pem",
				"-addext",
				"basicConstraints=critical,CA:TRUE,pathlen:0",
				"-addext",
				"keyUsage=critical,keyCertSign,cRLSign",
			]);
		});
	}

	issue(authority: TelemetryCertificatePair, peer: "server" | "client"): Promise<TelemetryCertificatePair> {
		return this.generate(async (cwd) => {
			const extensions = [
				"basicConstraints=critical,CA:FALSE",
				"keyUsage=critical,digitalSignature",
				...(peer === "server"
					? ["extendedKeyUsage=serverAuth", `subjectAltName=DNS:${telemetryServerName}`]
					: ["extendedKeyUsage=clientAuth"]),
			];
			await Promise.all([
				writeFile(join(cwd, "ca.pem"), authority.cert, { mode: 0o600 }),
				writeFile(join(cwd, "ca.key"), authority.key, { mode: 0o600 }),
				writeFile(join(cwd, "extensions.cnf"), `${extensions.join("\n")}\n`, { mode: 0o600 }),
			]);
			await this.openssl(cwd, [
				"req",
				"-new",
				...keyOptions,
				"-subj",
				peer === "server" ? `/CN=${telemetryServerName}` : "/CN=Homelab PaaS Telegraf",
				"-out",
				"peer.csr",
			]);
			await this.openssl(cwd, [
				"x509",
				"-req",
				"-in",
				"peer.csr",
				"-CA",
				"ca.pem",
				"-CAkey",
				"ca.key",
				"-set_serial",
				this.serial(),
				"-days",
				"90",
				"-sha256",
				"-extfile",
				"extensions.cnf",
				"-out",
				"cert.pem",
			]);
		});
	}

	private async generate(issue: (cwd: string) => Promise<void>): Promise<TelemetryCertificatePair> {
		const cwd = await mkdtemp(join(tmpdir(), "paas-telemetry-"));
		try {
			await issue(cwd);
			const [cert, key] = await Promise.all([readFile(join(cwd, "cert.pem")), readFile(join(cwd, "key.pem"))]);
			if (!cert || !key) throw new Error("Docker telemetry issuer did not produce a certificate and key");
			return { cert, key };
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	}

	private async openssl(cwd: string, args: string[]): Promise<void> {
		await execute("openssl", args, { cwd, timeout: 15_000, maxBuffer: 64 * 1024 });
	}

	private serial(): string {
		return `0x01${randomBytes(16).toString("hex")}`;
	}
}
