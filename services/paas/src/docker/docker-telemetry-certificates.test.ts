import { createPrivateKey, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";

import { expect, test, vi } from "vitest";

import { DockerTelemetryCertificates, telemetryServerName } from "./docker-telemetry-certificates.ts";
import { OpenSslTelemetryIssuer } from "./openssl-telemetry-issuer.ts";

test("provisions distinct server and client identities and reuses them after restart", async () => {
	const { files, write, certificates } = fixture();
	const server = await certificates().refresh();
	const clientPem = files.get("/tls/client/identity.pem")!;
	const serverCert = new X509Certificate(server.cert);
	const clientCert = new X509Certificate(clientPem);
	const authority = new X509Certificate(server.ca);
	expect(authority.ca).toBe(true);
	expect(serverCert.checkHost(telemetryServerName, { subject: "never" })).toBe(telemetryServerName);
	expect(serverCert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
	expect(clientCert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
	expect(serverCert.verify(authority.publicKey)).toBe(true);
	expect(clientCert.verify(authority.publicKey)).toBe(true);
	expect(clientCert.checkPrivateKey(createPrivateKey(clientPem))).toBe(true);
	expect(clientCert.checkPrivateKey(createPrivateKey(server.key))).toBe(false);
	expect(() => createSecureContext(server)).not.toThrow();
	expect(files.get("/tls/client/ca.pem")).toBe(server.ca);
	expect([...files.keys()].filter((path) => path.startsWith("/tls/client/"))).toEqual([
		"/tls/client/identity.pem",
		"/tls/client/ca.pem",
	]);
	for (const [, , options] of write.mock.calls) expect(options).toEqual({ mode: 0o600 });
	write.mockClear();
	const restarted = await certificates().refresh();
	expect(restarted.cert).toBe(server.cert);
	expect(restarted.ca).toBe(server.ca);
	expect(restarted.clientFingerprint).toBe(server.clientFingerprint);
	expect(write).not.toHaveBeenCalled();
});

test("reissues a missing client and preserves the authority and server identities", async () => {
	const { files, certificates } = fixture();
	const initial = await certificates().refresh();
	files.delete("/tls/client/identity.pem");
	const repaired = await certificates().refresh();
	expect(repaired.ca).toBe(initial.ca);
	expect(repaired.cert).toBe(initial.cert);
	expect(repaired.clientFingerprint).not.toBe(initial.clientFingerprint);
	files.delete("/tls/authority.pem");
	await expect(certificates().refresh()).rejects.toThrow("CA state is missing");
});

test("a reissued authority retains the signing key and subject trusted by existing peers", async () => {
	const issuer = new OpenSslTelemetryIssuer();
	const authority = await issuer.createAuthority();
	const client = await issuer.issue(authority, "client");
	const renewed = await issuer.createAuthority(authority.key);
	const oldPeer = new X509Certificate(client.cert);
	const renewedCa = new X509Certificate(renewed.cert);
	expect(renewed.cert).not.toBe(authority.cert);
	expect(oldPeer.checkIssued(renewedCa)).toBe(true);
	expect(oldPeer.verify(renewedCa.publicKey)).toBe(true);
});

const fixture = () => {
	const files = new Map<string, string>();
	const write = vi.fn(async (path: string, value: string | Uint8Array, _options?: { mode?: number }) => {
		files.set(path, value.toString());
	});
	const certificates = () =>
		new DockerTelemetryCertificates(
			"/tls",
			new OpenSslTelemetryIssuer(),
			async (path) => files.get(path),
			write,
			Date.now,
		);
	return { files, write, certificates };
};
