import { expect, test, vi } from "vitest";

import { PublicIngressClient } from "./public-ingress-client.ts";

test("verifies the discovered IPv4 address using the confirmed hostname and HTTPS port", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("93.184.216.34\n"));
	const verify = vi.fn(async () => {});
	const client = new PublicIngressClient(request, verify);
	await expect(client.discover("auth.example.test", 8444)).resolves.toBe("93.184.216.34");
	expect(request).toHaveBeenCalledWith("https://api.ipify.org/", expect.objectContaining({ redirect: "error" }));
	expect(verify).toHaveBeenCalledWith("93.184.216.34", "auth.example.test", 8444);
});

test.each(["192.168.1.1", "100.83.184.122", "127.0.0.1", "2001:db8::1", "unexpected response"])(
	"rejects a non-public IPv4 answer %s without connecting to it",
	async (address) => {
		const verify = vi.fn(async () => {});
		const client = new PublicIngressClient(async () => new Response(address), verify);
		await expect(client.discover("auth.example.test", 443)).resolves.toBeUndefined();
		expect(verify).not.toHaveBeenCalled();
	},
);

test("holds DNS when the discovered address fails TLS verification", async () => {
	const client = new PublicIngressClient(
		async () => new Response("93.184.216.34"),
		async () => {
			throw new Error("Wrong TLS endpoint");
		},
	);
	await expect(client.discover("auth.example.test", 443)).resolves.toBeUndefined();
});
