import { queryService } from "../../services/streaming-query-service";
import type { Schema, Table } from "../../types/data-source";
import { escapeStringLiteral } from "../../utils/sqlSanitizer";

// Read catalog metadata in batches. Counting remote rows would scan production tables on every refresh.
export async function postgresSchemas(database: string): Promise<Schema[]> {
	const schemas = new Map<string, Schema>();
	const name = escapeStringLiteral(database);
	let lastTable: Table | undefined;
	const pageSize = 5000;
	for (let offset = 0; ; offset += pageSize) {
		const { rows } = await queryService.executeQueryOnConnector("duckdb", `
			SELECT c.schema_name, c.table_name, c.column_name, c.data_type, c.is_nullable,
			       v.view_name IS NOT NULL AS is_view
			FROM duckdb_columns() c
			LEFT JOIN duckdb_views() v ON c.database_name = v.database_name
				AND c.schema_name = v.schema_name AND c.table_name = v.view_name
			WHERE c.database_name = ${name}
			  AND c.schema_name NOT IN ('information_schema', 'pg_catalog')
			ORDER BY c.schema_name, c.table_name, c.column_index
			LIMIT ${pageSize} OFFSET ${offset}
		`);
		for (const row of rows) {
			const schema = String(row.schema_name);
			const table = String(row.table_name);
			if (!lastTable || lastTable.schema !== schema || lastTable.name !== table) {
				const group: Schema = schemas.get(schema) ?? { name: schema, tables: [] };
				lastTable = { name: table, schema, type: row.is_view ? "view" : "table", columns: [] };
				group.tables.push(lastTable);
				schemas.set(schema, group);
			}
			lastTable.columns.push({
				name: String(row.column_name),
				type: String(row.data_type),
				nullable: row.is_nullable === true,
			});
		}
		if (rows.length < pageSize) break;
	}
	return [...schemas.values()];
}
