import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerCatalogProvider, useEditorSources, useServerCatalog } from "../ServerCatalog";
import { useDataSourceState } from "../../hooks/useDataSourceState";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../services/streaming-query-service", () => ({
	queryService: {
		executeQueryOnConnector: query,
		getMode: () => "http",
		isConnectorReady: () => true,
		isBigQueryConnected: () => false,
		onSchemaChange: () => () => {},
		onConnectorState: () => () => {},
	},
}));

beforeEach(() => {
	vi.useFakeTimers();
	query.mockReset().mockRejectedValue(new Error("Connection refused"));
});

afterEach(() => { vi.useRealTimers(); });

it.each(["focus", "toolbar"])("recovers both Explorer sections on %s after a tunnel outage", async (trigger) => {
	const register = vi.fn();
	const props = {
		dataSources: [],
		isHttpMode: true,
		onServerDatabaseRefresh: register,
		onInsertQuery: vi.fn(),
		onFileDelete: vi.fn(),
		onDatabaseDelete: vi.fn(),
		onDeleteFolder: vi.fn(),
		onDeleteDomain: vi.fn(),
	};
	const { result } = renderHook(() => useDataSourceState(props), { wrapper: ServerCatalogProvider });
	await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
	const sections = () => result.current.treeSections.map((section) => section.id);
	expect(sections()).toEqual(["session-tables"]);

	query.mockImplementation(async (_, sql: string) => ({
		rows: sql.includes("duckdb_databases()")
			? [{ database_name: "reports", type: "postgres", readonly: true }]
			: [],
	}));
	await act(async () => {
		if (trigger === "toolbar") await register.mock.lastCall?.[0]();
		else window.dispatchEvent(new Event("focus"));
	});
	expect(sections()).toEqual(["server-databases"]);

	query.mockClear();
	await act(async () => { window.dispatchEvent(new Event("focus")); });
	expect(query).not.toHaveBeenCalled();
});

it("shares attached schemas with the DuckDB editor and drops detached names", async () => {
	query.mockImplementation(async (_, sql: string) => ({
		rows: sql.includes("duckdb_databases()")
			? [{ database_name: "reports", type: "postgres", readonly: true }]
			: [{ schema_name: "sales", table_name: "orders", column_name: "accountid", data_type: "VARCHAR" }],
	}));
	const { result } = renderHook(() => ({
		server: useServerCatalog(),
		duckdb: useEditorSources([], "duckdb"),
		cloud: useEditorSources([], "snowflake"),
	}), { wrapper: ServerCatalogProvider });
	await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
	expect(result.current.duckdb?.[0].schemas?.[0].tables[0].columns[0].name).toBe("accountid");
	expect(result.current.cloud).toEqual([]);
	expect(query).toHaveBeenCalledTimes(2);

	query.mockResolvedValue({ rows: [] });
	await act(async () => { await result.current.server.refreshDatabases(); });
	expect(result.current.duckdb).toEqual([]);
});
