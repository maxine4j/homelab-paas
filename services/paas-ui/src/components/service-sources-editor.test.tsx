import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";

import { ServiceSourceDialog } from "./service-source-dialog.tsx";
import { ServiceSourcesEditor } from "./service-sources-editor.tsx";

test.each([false, true])("service cards show source details without credential controls (readOnly=%s)", (readOnly) => {
	const html = renderToStaticMarkup(
		<ServiceSourcesEditor
			rows={[
				{
					serviceId: "data-logger",
					remote: "git@github.com:org/repo",
					branch: "main",
					descriptorPath: "data-logger.sd.yaml",
					privateKeyPath: "/keys/private",
				},
			]}
			revision='r1'
			readOnly={readOnly}
			saving={false}
			onSave={async () => true}
		/>,
	);
	expect(html).toContain("<h3>data-logger</h3>");
	expect(html).toContain("git@github.com:org/repo");
	expect(html).toContain("data-logger.sd.yaml");
	expect(html).not.toContain("/keys/private");
	expect(html).not.toContain("<input");
	expect(html.includes("Edit data-logger")).toBe(!readOnly);
	expect(html.includes("Add service")).toBe(!readOnly);
});

test.each([
	["https://github.com/org/repo", "Access token", "Private key path"],
	["git@github.com:org/repo", "Private key path", "Access token"],
	["ssh://git@github.com/org/repo", "Private key path", "Access token"],
])("repository %s selects its credential controls", (remote, visible, hidden) => {
	const html = renderToStaticMarkup(
		<ServiceSourceDialog
			source={{ serviceId: "demo", remote, branch: "", descriptorPath: "file.yaml", accessToken: "[redacted]" }}
			saving={false}
			onClose={() => {}}
			onSave={async () => true}
		/>,
	);
	expect(html).toContain(visible);
	expect(html).not.toContain(hidden);
	if (remote.startsWith("https:")) {
		expect(html).toContain('type="password"');
		expect(html).toContain("Configured");
		expect(html).not.toContain('value="[redacted]"');
		expect(html).toContain("Remove access token");
	}
});

test.each(["local", "/repo", "http://example.com/repo", ""])("repository %s shows no credentials", (remote) => {
	const html = renderToStaticMarkup(
		<ServiceSourceDialog
			source={{ serviceId: "demo", remote, branch: "", descriptorPath: "file.yaml" }}
			saving={false}
			onClose={() => {}}
			onSave={async () => true}
		/>,
	);
	expect(html).not.toContain("Access token");
	expect(html).not.toContain("Private key path");
});
