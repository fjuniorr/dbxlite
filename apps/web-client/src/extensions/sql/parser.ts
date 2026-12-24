import grammar from "@l1xnan/tree-sitter-sql/tree-sitter-sql.wasm?url";
import { Language, Parser } from "web-tree-sitter";
import runtime from "web-tree-sitter/web-tree-sitter.wasm?url";
import type { SchemaForCompletion } from "../../services/schema-service";
import { ancestors, bindScope, type Scope } from "./scope";

async function initialize() {
	await Parser.init({ locateFile: () => runtime });
	const language = await Language.load(grammar);
	return new Parser().setLanguage(language);
}

let ready: Promise<Parser> | undefined;

/** Parse a private copy with a valid identifier in the unfinished expression. */
export async function analyzeSQL(
	sql: string, start: number, end: number, tables: SchemaForCompletion["tables"],
): Promise<Scope | null> {
	const parser = await (ready ??= initialize());
	const input = sql.slice(0, start) + "__completion" + sql.slice(end);
	const deadline = performance.now() + 35;
	function parse(text: string) {
		const result = parser.parse(text, null, { progressCallback: () => performance.now() > deadline });
		if (!result) parser.reset();
		return result;
	}

	let tree = parse(input);
	if (!tree) return null;
	try {
		let path = ancestors(tree.rootNode.descendantForIndex(start));
		if (tree.rootNode.hasError && input.includes("/*")) {
			// Incomplete block comments are otherwise tokenized as division and multiplication.
			const closed = parse(input + "*/");
			if (closed) {
				const comment = closed.rootNode.descendantForIndex(start)?.type === "marginalia";
				closed.delete();
				if (comment) return null;
			}
		}
		if (path.some((n) => n.isError)) {
			// A missing closing parenthesis can detach the qualifier from its field.
			const open = path.filter((n) => n.type === "subquery" &&
				n.children.some((c) => c.isMissing && c.type === ")"));
			const fragment = path[0]?.isError && input[start - 1] === "." && path.length === 2;
			if (open.length || fragment) {
				const prefix = fragment ? "SELECT " : "";
				const repaired = parse(prefix + input + ")".repeat(open.length));
				if (repaired) {
					tree.delete();
					tree = repaired;
					start += prefix.length;
					path = ancestors(tree.rootNode.descendantForIndex(start));
				}
			}
		}
		const leaf = path[0];
		if (!leaf || ["comment", "marginalia", "literal"].includes(leaf.type) ||
			(leaf.isError && leaf.text.startsWith("'"))) return null;
		return bindScope(path, start, tables);
	} finally {
		tree.delete();
	}
}
