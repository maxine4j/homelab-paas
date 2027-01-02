import acme from "acme-client";
import { expect, test } from "vitest";

import { AcmeClient } from "../../src/ingress/tls/acme-client.ts";
import { TlsCertProvisionService } from "../../src/ingress/tls/cert-provision-service.ts";
import { TlsCertRenewalTask } from "../../src/ingress/tls/cert-renewal-task.ts";
import { FileCertificateStore } from "../../src/ingress/tls/certificate-store.ts";
import { DigitalOceanDnsAcmeChallengeProvider } from "../../src/ingress/tls/dns-challenge/digitalocean-dns-challenge-provider.ts";
import { atomicWriteFile, readFile } from "../../src/util/file.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { MockDigitalOcean } from "../mocks/digitalocean.ts";
import { artifactDirectory } from "../util/git.ts";
import { createTls } from "../util/tls.ts";

test("certificate orchestration uses real DNS HTTP contracts and retains valid PEM after failure", async () => {
	const directory = await artifactDirectory("certificate");
	const certificate = await createTls(directory, "apps.example.test");
	const dns = new MockDigitalOcean();
	await dns.server.listen();
	const config = testConfig({ ingress: { baseDomain: "apps.example.test" } });
	const provider = new DigitalOceanDnsAcmeChallengeProvider(config, fetch, `${dns.server.url}/v2`);
	let requestedDomains: string[] | undefined;
	// Inject the ACME SDK boundary. DNS and certificate publication retain their real transports.
	const sdk = {
		...acme,
		crypto: {
			...acme.crypto,
			createCsr: async (options: Parameters<typeof acme.crypto.createCsr>[0]): Promise<[Buffer, Buffer]> => {
				requestedDomains = options?.altNames;
				return [Buffer.from(certificate.key), Buffer.from("test csr")];
			},
		},
		Client: class {
			async auto(options: acme.ClientAutoOptions) {
				for (const network of ["internal", "public"]) {
					const authorization = {
						identifier: { type: "dns", value: `${network}.apps.example.test` },
					} as acme.Authorization;
					const challenge = { type: "dns-01", url: network } as Parameters<
						typeof options.challengeCreateFn
					>[1];
					await options.challengeCreateFn(authorization, challenge, "proof");
					await options.challengeRemoveFn(authorization, challenge, "proof");
				}
				return certificate.cert;
			}
		} as unknown as typeof acme.Client,
	};
	const client = new AcmeClient(
		provider,
		{
			readAccountKey: async () => "persisted account",
			writeAccountKey: async () => {
				throw new Error("Must reuse account");
			},
		},
		sdk,
	);
	const store = new FileCertificateStore(directory, readFile, atomicWriteFile);
	let now = new Date();
	const provisioner = new TlsCertProvisionService(config, client);
	const task = new TlsCertRenewalTask(
		provisioner,
		store,
		() => now,
		() => provisioner.requiredDomains(),
	);
	try {
		await task.run();
		expect(requestedDomains).toEqual(["*.internal.apps.example.test", "*.public.apps.example.test"]);
		expect(dns.records.size).toBe(0);
		const requests = dns.server.requests;
		expect(requests.filter((r) => r.method === "GET").map((r) => r.url.pathname)).toEqual([
			"/v2/domains/internal.apps.example.test",
			"/v2/domains/apps.example.test",
			"/v2/domains/example.test",
			"/v2/domains/public.apps.example.test",
			"/v2/domains/apps.example.test",
			"/v2/domains/example.test",
		]);
		expect(requests.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body))).toEqual(
			["internal", "public"].map((network) => ({
				type: "TXT",
				name: `_acme-challenge.${network}.apps`,
				data: "proof",
				ttl: 300,
			})),
		);
		expect(requests.filter((r) => r.method === "DELETE").map((r) => r.url.pathname)).toEqual([
			"/v2/domains/example.test/records/1",
			"/v2/domains/example.test/records/2",
		]);
		const pem = await readFile(`${directory}/ingress.pem`);
		expect(pem).toContain(certificate.cert.trim());
		await task.run();
		expect(dns.server.requests.filter((r) => r.method === "POST")).toHaveLength(2);
		now = new Date((await store.read())!.expiresAt - 86400_000);
		dns.failCreate = true;
		await expect(task.run()).rejects.toThrow("current certificate retained");
		expect(await readFile(`${directory}/ingress.pem`)).toBe(pem);
	} finally {
		await dns.server.close();
	}
});
