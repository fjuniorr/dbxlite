/** Bind the query blocks containing the cursor to DuckDB catalog and projected columns. */
import type { Node } from "web-tree-sitter";
import type { SchemaForCompletion } from "../../services/schema-service";
import type { TableAlias } from "../../services/sql-completion/alias-resolver";
import type { SQLContext } from "../../services/sql-completion/context-detector";

type Table = SchemaForCompletion["tables"][number];

export interface Source extends TableAlias {
	table?: Table;
	/** Preserve quoting when inserting a bound name, including aliases containing dots. */
	qualifier?: string;
}

export interface Scope {
	context: SQLContext;
	parts: string[];
	sources: Source[];
	ctes: Table[];
}

function child(node: Node, type: string) {
	return node.namedChildren.find((n) => n.type === type);
}

function identifier(node: Node): string {
	const text = node.text;
	const quote = text[0];
	return quote === '"' || quote === "'"
		? text.slice(1, -1).split(quote + quote).join(quote)
		: text;
}

function names(node: Node) {
	return node.namedChildren.filter((n) => n.type === "identifier").map(identifier);
}

export function ancestors(node: Node | null) {
	const path: Node[] = [];
	for (let n = node; n; n = n.parent) path.push(n);
	return path;
}

function contains(node: Node, offset: number) {
	return node.startIndex <= offset && offset < node.endIndex;
}

function cursorContext(path: Node[]): Pick<Scope, "context" | "parts"> {
	const [leaf, parent] = path;
	if (parent?.type === "field") {
		const ref = child(parent, "object_reference");
		return { context: "column", parts: ref ? names(ref) : [] };
	}
	if (parent?.type === "object_reference") {
		return { context: "table", parts: names(parent).slice(0, -1) };
	}
	if (parent?.type === "relation" && parent.childForFieldName("alias")?.equals(leaf)) {
		return { context: "keyword", parts: [] };
	}
	return { context: "all", parts: [] };
}

// A UNION stores multiple SELECT / FROM pairs as siblings. Only one branch
// supplies names at the cursor. The first branch names a derived result.
function branch(block: Node, offset?: number) {
	const set = child(block, "set_operation");
	if (!set) return block.namedChildren;
	const nodes = set.namedChildren;
	let start = 0;
	for (const [i, n] of nodes.entries()) {
		if (n.type !== "select" || i === 0) continue;
		if (offset === undefined || n.startIndex > offset) return nodes.slice(start, i);
		start = i;
	}
	return nodes.slice(start);
}

function project(select: Node | undefined, sources: Source[]) {
	const columns = new Set<string>();
	const terms = select && child(select, "select_expression");
	for (const term of terms?.namedChildren ?? []) {
		const alias = term.childForFieldName("alias");
		const value = term.childForFieldName("value");
		if (alias) {
			columns.add(identifier(alias));
		} else if (value?.type === "field") {
			const name = value.childForFieldName("name");
			if (name) columns.add(identifier(name));
		} else if (value?.type === "literal" && value.text.startsWith('"')) {
			// The general SQL grammar allows double-quoted strings. DuckDB treats these as names.
			columns.add(identifier(value));
		} else if (value?.type === "all_fields") {
			const ref = child(value, "object_reference")?.childForFieldName("name");
			for (const source of sources) {
				if (ref && identifier(ref).toLowerCase() !== source.alias.toLowerCase()) continue;
				for (const name of source.table?.columns ?? []) columns.add(name);
			}
		}
	}
	return [...columns];
}

type Ctes = Map<string, Table>;

export function bindScope(path: Node[], offset: number, tables: Table[]): Scope {
	function catalog(parts: string[]) {
		const [name, schema, db] = parts.map((part) => part.toLowerCase()).reverse();
		const matches = tables.filter((t) => t.name.toLowerCase() === name &&
			(!db || t.databaseName?.toLowerCase() === db) &&
			(!schema || t.schemaName?.toLowerCase() === schema || (!db && t.databaseName?.toLowerCase() === schema)));
		// Resolving an ambiguous short name would require the server's search path.
		return matches.length === 1 ? matches[0] : undefined;
	}

	function relation(node: Node, ctes: Ctes): Source | undefined {
		const alias = node.childForFieldName("alias");
		const query = child(node, "subquery");
		const ref = child(node, "object_reference") ?? child(node, "table_path");
		const parts = ref ? names(ref) : [];
		const name = parts[parts.length - 1] ?? (alias && identifier(alias));
		if (!name) return;
		const cte = parts.length === 1 ? ctes.get(name.toLowerCase()) : undefined;
		const table = query ? { name, columns: output(query, ctes) } : cte ?? catalog(parts);
		const list = child(node, "list");
		const renamed = list?.namedChildren.filter((n) => n.type === "column").map(identifier);
		return {
			alias: alias ? identifier(alias) : name,
			qualifier: alias?.text ?? ref?.childForFieldName("name")?.text,
			tableName: name,
			table: renamed?.length ? { name, columns: [...renamed, ...table?.columns.slice(renamed.length) ?? []] } : table,
			isCTE: Boolean(query || cte),
			databaseName: table?.databaseName ?? parts[parts.length - 3],
			schemaName: table?.schemaName ?? parts[parts.length - 2],
		};
	}

	function bind(block: Node, inherited: Ctes, cursor?: number) {
		const ctes = new Map(inherited);
		for (const cte of block.namedChildren.filter((n) => n.type === "cte")) {
			// A CTE sees earlier siblings, never the main query or later siblings.
			if (cursor !== undefined && cte.endIndex > cursor) return { ctes, sources: [] };
			const id = child(cte, "identifier");
			const query = child(cte, "statement");
			if (!id || !query) continue;
			const name = identifier(id);
			const args = cte.childrenForFieldName("argument").map(identifier);
			const columns = output(query, ctes);
			ctes.set(name.toLowerCase(), { name, columns: [...args, ...columns.slice(args.length)] });
		}

		const nodes = branch(block, cursor);
		const sources: Source[] = [];
		const from = nodes.find((n) => n.type === "from" || n.type === "update");
		for (const item of from?.namedChildren ?? []) {
			const ref = item.type === "join" ? child(item, "relation") : item;
			if (ref?.type !== "relation") continue;
			// A derived table cannot be its own outer source while editing its body.
			if (cursor !== undefined && contains(ref, cursor)) break;
			const source = relation(ref, ctes);
			if (source) sources.push(source);
			if (cursor !== undefined && contains(item, cursor)) break;
		}
		return { ctes, sources, select: nodes.find((n) => n.type === "select") };
	}

	function output(block: Node, inherited: Ctes): string[] {
		const { select, sources } = bind(block, inherited);
		return project(select, sources);
	}

	let ctes: Ctes = new Map();
	const visible = new Map<string, Source>();
	for (const block of [...path].reverse()) {
		if (block.type !== "statement" && block.type !== "subquery") continue;
		const scope = bind(block, ctes, offset);
		ctes = scope.ctes;
		// Inner aliases shadow outer aliases. Other outer names remain available for correlation.
		for (const source of scope.sources) visible.set(source.alias.toLowerCase(), source);
	}
	return { ...cursorContext(path), sources: [...visible.values()], ctes: [...ctes.values()] };
}
