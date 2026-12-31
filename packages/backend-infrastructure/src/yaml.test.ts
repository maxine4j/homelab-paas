import { expect, test } from "vitest";

import { editableYamlString, parseYaml, stringifyYaml, YamlError } from "./yaml.ts";

test.each(["secret: [private-token", "secret: private-token\nsecret: duplicate", "!private-token { secret: value }"])(
	"rejects malformed or warning-producing YAML without source excerpts",
	(source) => {
		try {
			parseYaml(source, "input.yaml");
			throw new Error("Expected parser rejection");
		} catch (error) {
			expect(error).toBeInstanceOf(YamlError);
			expect(String(error)).not.toContain("private-token");
			expect((error as YamlError).location).toMatch(/^input\.yaml(?::\d+:\d+)?$/);
		}
	},
);

test("stringifies and parses plain state values", () => {
	const value = { version: 1, endpoints: [{ public: false, address: "127.0.0.1" }] };
	expect(parseYaml(stringifyYaml(value), "state.yaml")).toEqual(value);
});

test.each(["image: old:v1", 'image: "old:v1"', "image: 'old:v1'"])(
	"replaces a scalar in place while preserving the surrounding YAML (%s)",
	(pin) => {
		const source = `# comment\r\nservice: { ${pin}, other: &existing image:v2 }\r\nunrelated: *existing\r\n`;
		const edit = editableYamlString(source, "compose.yaml", ["service", "image"]);
		expect(edit.value).toBe("old:v1");
		expect(edit.replace("new:v2")).toBe(source.replace("old:v1", "new:v2"));
		expect(parseYaml(edit.replace("true"), "compose.yaml")).toMatchObject({ service: { image: "true" } });
	},
);

test.each([
	"image: *shared\nother: &shared old:v1",
	"image: &shared old:v1\nother: *shared",
	"image: |-\n  old:v1",
	"image: [old:v1]",
	"image: old:v1\nimage: duplicate",
])("rejects a noneditable scalar (%s)", (source) => {
	expect(() => editableYamlString(source, "compose.yaml", ["image"])).toThrow(YamlError);
});
