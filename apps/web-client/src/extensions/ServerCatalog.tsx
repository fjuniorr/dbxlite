import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useServerDatabases } from "../hooks/useServerDatabases";
import { queryService } from "../services/streaming-query-service";
import type { ConnectorType, DataSource } from "../types/data-source";

const ServerCatalog = createContext<ReturnType<typeof useServerDatabases> | null>(null);

// Explorer unmounts when hidden. Keep the catalog alive for the editor across sidebar toggles.
export function ServerCatalogProvider({ children }: { children: ReactNode }) {
	const server = useServerDatabases(queryService.getMode() === "http");
	return <ServerCatalog.Provider value={server}>{children}</ServerCatalog.Provider>;
}

export function useServerCatalog() {
	const server = useContext(ServerCatalog);
	if (!server) throw new Error("Missing ServerCatalogProvider");
	return server;
}

export function useEditorSources(sources: DataSource[] | undefined, connector: ConnectorType) {
	const { databases, lastRefreshed } = useServerCatalog();
	return useMemo(() => {
		if (connector !== "duckdb" || !lastRefreshed || !databases.length) return sources;

		// Server attachments belong to the running DuckDB process. Never persist them as uploads.
		const attached = databases.map<DataSource>((db) => ({
			id: `server:${db.name}`,
			name: db.name,
			type: "duckdb",
			uploadedAt: lastRefreshed,
			schemas: db.schemas,
		}));
		const names = new Set(databases.map((db) => db.name));
		const remaining = (sources ?? []).filter(
			(s) => s.type !== "duckdb" || !names.has(s.attachedAs || s.name),
		);
		return [...attached, ...remaining];
	}, [connector, databases, lastRefreshed, sources]);
}
