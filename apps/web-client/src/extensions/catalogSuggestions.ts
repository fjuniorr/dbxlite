import type { languages } from "monaco-editor";
import type { SchemaForCompletion } from "../services/schema-service";
import type { TableAlias } from "../services/sql-completion/alias-resolver";
import { escapeIdentifier } from "../utils/sqlSanitizer";

type Table = SchemaForCompletion["tables"][number];

interface CatalogOptions {
	tables: Table[];
	aliases: TableAlias[];
	includeColumns: boolean;
	range: languages.CompletionItem["range"];
	kinds: typeof languages.CompletionItemKind;
	quoteColumn: (name: string, sourceType: string | undefined) => string;
}

export function catalogSuggestions({
	tables, aliases, includeColumns, range, kinds, quoteColumn,
}: CatalogOptions): languages.CompletionItem[] {
	const items: languages.CompletionItem[] = [];
	const scope = new Map<Table, string[]>();
	for (const ref of aliases) {
		if (ref.isCTE || !ref.databaseName || !ref.schemaName) continue;
		const table = tables.find((t) => t.databaseName === ref.databaseName &&
			t.schemaName === ref.schemaName && t.name === ref.tableName);
		if (table) scope.set(table, [...(scope.get(table) ?? []), ref.alias]);
	}

	for (const table of tables) {
		const { databaseName, schemaName, name } = table;
		const attached = table.sourceType === "duckdb" && databaseName && schemaName;
		const path = attached ? [databaseName, schemaName, name].map(escapeIdentifier).join(".") : "";
		const origin = attached ? `${databaseName}.${schemaName}.${name}` : name;
		// Monaco filters on the short label. Only the accepted completion expands to SQL.
		if (attached && (!includeColumns || !scope.size)) {
			items.push({
				label: { label: name, description: `${databaseName}.${schemaName}` },
				kind: kinds.Class,
				insertText: path,
				range,
			});
		}
		if (!includeColumns || (scope.size && !scope.has(table))) continue;

		for (const alias of scope.get(table) ?? [""]) {
			const explicit = alias && alias !== name;
			const description = explicit ? `${alias} · ${origin}` : origin;
			for (const column of table.columns) {
				let insertText = quoteColumn(column, table.sourceType);
				if (explicit) insertText = `${alias}.${insertText}`;
				else if (path && scope.size !== 1) insertText = `${path}.${escapeIdentifier(column)}`;
				items.push({
					label: attached ? { label: column, description } : column,
					detail: attached ? undefined : `Column from ${name}`,
					kind: kinds.Field,
					insertText,
					range,
				});
			}
		}
	}
	return items;
}
