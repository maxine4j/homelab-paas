import { isMap, isScalar, LineCounter, parseDocument, Scalar, stringify } from "yaml";

export class YamlError extends Error {
	readonly location: string;
	constructor(file: string, line?: number, column?: number, options?: ErrorOptions) {
		super("invalid YAML/schema; check required fields, types, unknown fields, and duplicate keys", options);
		this.name = "YamlError";
		this.location = line === undefined ? file : `${file}:${line}:${column}`;
	}
}

export const stringifyYaml = (value: unknown): string => stringify(value);

function readDocument(source: string, file: string): ReturnType<typeof parseDocument> {
	const lineCounter = new LineCounter();

	try {
		const document = parseDocument(source, {
			uniqueKeys: true,
			lineCounter,
			version: "1.2",
		});

		const error = document.errors.at(0);
		if (error) {
			const position = lineCounter.linePos(error.pos.at(0) ?? 0);
			throw new YamlError(file, position.line, position.col, { cause: error });
		}

		if (document.warnings.length > 0)
			throw new YamlError(file, undefined, undefined, { cause: document.warnings.at(0) });

		return document;
	} catch (error) {
		if (error instanceof YamlError) throw error;
		throw new YamlError(file, undefined, undefined, { cause: error });
	}
}

/** Add file context while retaining parser diagnostics as the cause. */
export function parseYaml(source: string, file: string): unknown {
	try {
		return readDocument(source, file).toJS({ maxAliasCount: 100 });
	} catch (error) {
		if (error instanceof YamlError) throw error;
		throw new YamlError(file, undefined, undefined, { cause: error });
	}
}

/** Replace a direct, unanchored string node without reserializing the document. */
export function editableYamlString(
	source: string,
	file: string,
	path: readonly string[],
): { value: string; replace: (value: string) => string } {
	let node: unknown = readDocument(source, file).contents;
	for (const key of path) {
		if (!isMap(node) || node.anchor) throw new YamlError(file);
		node = node.get(key, true);
	}
	if (!isScalar(node) || typeof node.value !== "string" || node.anchor || !node.range) throw new YamlError(file);

	const {
		range: [start, end],
		type,
		value,
	} = node;
	if (type === Scalar.BLOCK_FOLDED || type === Scalar.BLOCK_LITERAL) throw new YamlError(file);
	return {
		value,
		replace: (replacement) => {
			let scalar = JSON.stringify(replacement);
			if (type === Scalar.QUOTE_SINGLE && /^[\x20-\x7e]*$/.test(replacement))
				scalar = `'${replacement.replaceAll("'", "''")}'`;
			if (
				type === Scalar.PLAIN
				&& /^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/.test(replacement)
				&& stringify(replacement).trim() === replacement
			)
				scalar = replacement;
			return source.slice(0, start) + scalar + source.slice(end);
		},
	};
}
