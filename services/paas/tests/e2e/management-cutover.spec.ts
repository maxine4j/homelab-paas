import { expect, test } from "../util/browser-fixtures.ts";

test("management cutover stays unavailable before gateway enrollment", async ({ environment: env, page }) => {
	await page.goto(env.url("", "/#/cluster"));
	await page.getByRole("link", { name: "Continue with GitHub" }).click();
	const gateway = page.getByRole("region", { name: "Tailscale gateway" });
	await expect(gateway.getByText("Disabled", { exact: true })).toBeVisible();
	await expect(gateway.getByRole("button", { name: "Enable gateway" })).toBeEnabled();
	await expect(gateway.getByRole("button", { name: "Test browser access" })).toBeDisabled();
	await expect(gateway.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
	await expect(gateway.getByText(/GitHub OAuth/)).toBeVisible();
});
