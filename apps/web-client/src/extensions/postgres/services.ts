import { queryService } from "../../services/streaming-query-service";
import { buildDetachSQL, escapeIdentifier, escapeStringLiteral } from "../../utils/sqlSanitizer";

export interface PostgresService {
	name: string;
	state: "available" | "connected" | "conflict";
}

function run(sql: string) {
	return queryService.executeQueryOnConnector("duckdb", sql, undefined, true);
}

// Only section names cross the HTTP boundary. Connection parameters stay with libpq.
export async function listServices(): Promise<PostgresService[]> {
	const { rows } = await run(String.raw`
		WITH services AS (
			SELECT DISTINCT regexp_extract(trim(line), '^\[([a-zA-Z0-9_][a-zA-Z0-9_.-]*)\]$', 1) AS service
			FROM read_text('~/.pg_service.conf'), unnest(string_split(content, chr(10))) AS lines(line)
		)
		SELECT service, database_name IS NOT NULL AS occupied,
		       d.type = 'postgres' AND d.readonly AND d.path = 'service=' || service AS connected
		FROM services LEFT JOIN duckdb_databases() d ON lower(database_name) = lower(service)
		WHERE service <> '' ORDER BY service
	`);
	return rows.map((row) => ({
		name: String(row.service),
		state: row.connected ? "connected" : row.occupied ? "conflict" : "available",
	}));
}

export async function toggleService(service: PostgresService): Promise<void> {
	const { name, state } = service;
	if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) || state === "conflict") {
		throw new Error("Invalid or unavailable PostgreSQL service");
	}
	if (state === "connected") {
		// Another window may have replaced an attachment with the same alias.
		const current = await listServices();
		if (!current.some((s) => s.name === name && s.state === "connected")) {
			throw new Error("Attachment changed");
		}
		await run(buildDetachSQL(name));
		return;
	}
	await run("LOAD postgres");
	await run(`ATTACH ${escapeStringLiteral("service=" + name)} AS ${escapeIdentifier(name)} (TYPE postgres, READ_ONLY)`);
}
