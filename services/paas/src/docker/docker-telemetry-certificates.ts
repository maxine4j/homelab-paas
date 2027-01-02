import { createPrivateKey, X509Certificate } from "node:crypto";
import { join } from "node:path";

import { platformDirectory } from "../store/platform-paths.ts";
import type { FileReader, FileWriter } from "../util/file.ts";
import type { DockerTelemetryCredentials, TelemetryCertificatePair } from "./types.ts";

export const telemetryDirectory = join(platformDirectory, "telemetry");
export const telemetryClientDirectory = `${telemetryDirectory}/client`;
export const telemetryServerName = "control-plane.paas.internal";
export const telemetryServiceId = "metrics";
export const telemetryResourceId = "telegraf";

const renewalWindowMs = 30 * 24 * 60 * 60 * 1000;
const authorityRenewalWindowMs = 180 * 24 * 60 * 60 * 1000;

export interface ITelemetryCertificateIssuer {
	createAuthority(key?: string): Promise<TelemetryCertificatePair>;
	issue(authority: TelemetryCertificatePair, peer: "server" | "client"): Promise<TelemetryCertificatePair>;
}

export interface IDockerTelemetryCertificates {
	/** Reuses the persisted CA and atomically creates or renews each peer identity. */
	refresh(): Promise<DockerTelemetryCredentials>;
}

export class DockerTelemetryCertificates implements IDockerTelemetryCertificates {
	constructor(
		private readonly directory: string,
		private readonly issuer: ITelemetryCertificateIssuer,
		private readonly read: FileReader,
		private readonly write: FileWriter,
		private readonly now: () => number,
	) {}

	async refresh(): Promise<DockerTelemetryCredentials> {
		const clientCaPath = join(this.directory, "client", "ca.pem");
		const [savedAuthority, clientCa] = await Promise.all([
			this.read(join(this.directory, "authority.pem")),
			this.read(clientCaPath),
		]);
		if (savedAuthority === undefined && clientCa !== undefined)
			throw new Error("Docker telemetry CA state is missing");
		const authority = await this.authority(savedAuthority);
		const ca = new X509Certificate(authority.cert);
		const server = await this.peer(authority, ca, "server", join(this.directory, "server.pem"));
		const client = await this.peer(authority, ca, "client", join(this.directory, "client", "identity.pem"));
		if (clientCa !== authority.cert) await this.write(clientCaPath, authority.cert, { mode: 0o600 });
		return {
			ca: authority.cert,
			...server,
			clientFingerprint: `${ca.fingerprint256}/${new X509Certificate(client.cert).fingerprint256}`,
		};
	}

	private async authority(saved: string | undefined): Promise<TelemetryCertificatePair> {
		const previous = saved === undefined ? undefined : this.readPair(saved);
		const previousCertificate = previous && this.certificate(previous);
		if (previousCertificate) {
			if (!previousCertificate.ca || !previousCertificate.verify(previousCertificate.publicKey))
				throw new Error("Invalid Docker telemetry CA");
			if (this.validThrough(previousCertificate, authorityRenewalWindowMs)) return previous;
		}
		const pair = await this.issuer.createAuthority(previous?.key);
		const certificate = this.certificate(pair);
		if (
			!certificate.ca
			|| !certificate.verify(previousCertificate?.publicKey ?? certificate.publicKey)
			|| !this.validThrough(certificate, authorityRenewalWindowMs)
		)
			throw new Error("Invalid issued Docker telemetry CA");
		await this.persist(join(this.directory, "authority.pem"), pair);
		return pair;
	}

	private async peer(
		authority: TelemetryCertificatePair,
		ca: X509Certificate,
		peer: "server" | "client",
		path: string,
	): Promise<TelemetryCertificatePair> {
		const saved = await this.read(path);
		if (saved !== undefined) {
			const pair = this.readPair(saved);
			const certificate = this.certificate(pair);
			if (this.validPeer(certificate, ca, peer) && this.validThrough(certificate, renewalWindowMs)) return pair;
		}
		const pair = await this.issuer.issue(authority, peer);
		const certificate = this.certificate(pair);
		if (!this.validPeer(certificate, ca, peer) || !this.validThrough(certificate, renewalWindowMs))
			throw new Error(`Invalid issued Docker telemetry ${peer} certificate`);
		await this.persist(path, pair);
		return pair;
	}

	private validPeer(certificate: X509Certificate, ca: X509Certificate, peer: "server" | "client"): boolean {
		const purpose = peer === "server" ? "1.3.6.1.5.5.7.3.1" : "1.3.6.1.5.5.7.3.2";
		return (
			!certificate.ca
			&& certificate.checkIssued(ca)
			&& certificate.verify(ca.publicKey)
			&& certificate.keyUsage?.length === 1
			&& certificate.keyUsage.includes(purpose)
			&& (peer === "client" || certificate.checkHost(telemetryServerName, { subject: "never" }) !== undefined)
		);
	}

	private validThrough(certificate: X509Certificate, windowMs: number): boolean {
		const now = this.now();
		return certificate.validFromDate.getTime() <= now && certificate.validToDate.getTime() > now + windowMs;
	}

	private certificate(pair: TelemetryCertificatePair): X509Certificate {
		const certificate = new X509Certificate(pair.cert);
		if (!certificate.checkPrivateKey(createPrivateKey(pair.key))) throw new Error("Docker telemetry key mismatch");
		return certificate;
	}

	private readPair(pem: string): TelemetryCertificatePair {
		const cert = new X509Certificate(pem).toString();
		return { cert, key: createPrivateKey(pem).export({ format: "pem", type: "pkcs8" }).toString() };
	}

	private persist(path: string, pair: TelemetryCertificatePair): Promise<void> {
		return this.write(path, `${pair.cert.trim()}\n${pair.key.trim()}\n`, { mode: 0o600 });
	}
}
