import { expect, test, vi } from "vitest";

import { testConfig } from "../../util/test/config.ts";
import { TlsCertProvisionService } from "./cert-provision-service.ts";

test("requests one certificate for both wildcard zones independently of configured services", async () => {
	const config = testConfig({ ingress: { baseDomain: "apps.example.com" } });
	const provision = vi.fn(async () => ({ key: "key", cert: "cert" }));
	const service = new TlsCertProvisionService(config, { provision });
	expect(await service.provisionCert()).toEqual({ key: "key", cert: "cert" });
	expect(provision).toHaveBeenCalledWith({ domains: ["*.internal.apps.example.com", "*.public.apps.example.com"] });
	config.getServices()["demo"] = { remote: "https://example.com/demo", descriptorPath: "demo.sd.yaml" };
	expect(service.requiredDomains()).toEqual(["*.internal.apps.example.com", "*.public.apps.example.com"]);
});
