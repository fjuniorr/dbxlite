import type { languages } from "monaco-editor";
import type { SchemaForCompletion } from "../services/schema-service";
import type { Source } from "./sql/scope";
import { escapeIdentifier } from "../utils/sqlSanitizer";

type Table = SchemaForCompletion["tables"][number];

interface CatalogOptions {
	tables: Table[];
	aliases: Source[];
	ctes?: Table[];
	includeColumns: boolean;
	range: languages.CompletionItem["range"];
	kinds: typeof languages.CompletionItemKind;
	quoteColumn: (name: string, sourceType: string | undefined) => string;
}

export function catalogSuggestions({
	tables, aliases, ctes = [], includeColumns, range, kinds, quoteColumn,
}: CatalogOptions): languages.CompletionItem[] {
	const items: languages.CompletionItem[] = [];
	const scoped = includeColumns && aliases.length > 0;
	if (!scoped) {
		for (const cte of ctes) {
			items.push({
				label: { label: cte.name, description: "CTE" },
				kind: kinds.Class,
				insertText: escapeIdentifier(cte.name),
				range,
			});
		}
	}
	const sources: Source[] = scoped ? aliases : tables.map((table) => ({
		table, alias: table.name, tableName: table.name,
	}));
	for (const source of sources) {
		const table = source.table ?? tables.find((t) => t.databaseName === source.databaseName &&
			t.schemaName === source.schemaName && t.name === source.tableName);
		if (!table) continue;
		const { databaseName, schemaName, name } = table;
		const attached = table.sourceType === "duckdb" && databaseName && schemaName;
		const path = attached ? [databaseName, schemaName, name].map(escapeIdentifier).join(".") : "";
		const origin = attached ? `${databaseName}.${schemaName}.${name}` : name;
		// Monaco filters on the short label. Only the accepted completion expands to SQL.
		if (attached && !scoped) {
			items.push({
				label: { label: name, description: `${databaseName}.${schemaName}` },
				kind: kinds.Class,
				insertText: path,
				range,
			});
		}
		if (!includeColumns) continue;

		const explicit = source.alias !== name;
		const description = explicit ? `${source.alias} · ${origin}` : origin;
		for (const column of table.columns) {
			let insertText = quoteColumn(column, table.sourceType);
			if (scoped && (explicit || sources.length > 1)) {
				insertText = `${source.qualifier ?? escapeIdentifier(source.alias)}.${insertText}`;
			} else if (!scoped && path) {
				insertText = `${path}.${escapeIdentifier(column)}`;
			}
			items.push({
				label: attached || scoped ? { label: column, description } : column,
				detail: attached || scoped ? undefined : `Column from ${name}`,
				kind: kinds.Field,
				insertText,
				range,
			});
		}
	}
	return items;
}
