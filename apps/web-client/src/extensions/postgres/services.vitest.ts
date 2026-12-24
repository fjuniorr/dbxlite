import { beforeEach, describe, expect, it, vi } from "vitest";
import { listServices, toggleService } from "./services";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../services/streaming-query-service", () => ({
	queryService: { executeQueryOnConnector: query },
}));

describe("PostgreSQL services", () => {
	beforeEach(() => {
		query.mockReset().mockResolvedValue({ rows: [] });
	});

	it("only attaches a service reference, read-only, on the native DuckDB connector", async () => {
		await toggleService({ name: "reports-1", state: "available" });
		expect(query.mock.calls.map(([connector, sql]) => [connector, sql])).toEqual([
			["duckdb", "LOAD postgres"],
			["duckdb", `ATTACH 'service=reports-1' AS "reports-1" (TYPE postgres, READ_ONLY)`],
		]);
	});

	it("does not pass arbitrary SQL or libpq options to ATTACH", async () => {
		for (const name of ["reports sslmode=disable", "bad';--", ""]) {
			await expect(toggleService({ name, state: "available" })).rejects.toThrow();
		}
		expect(query).not.toHaveBeenCalled();
	});

	it("does not detach a different database that took the same name", async () => {
		query.mockResolvedValue({ rows: [{ service: "reports", occupied: true, connected: false }] });
		expect(await listServices()).toEqual([{ name: "reports", state: "conflict" }]);
		await expect(toggleService({ name: "reports", state: "connected" })).rejects.toThrow("changed");
		expect(query.mock.calls.some(([, sql]) => sql.startsWith("DETACH"))).toBe(false);
	});

	it("can detach an existing read-only attachment", async () => {
		query.mockResolvedValue({ rows: [{ service: "reports", occupied: true, connected: true }] });
		await toggleService({ name: "reports", state: "connected" });
		expect(query.mock.calls[1][1]).toBe('DETACH "reports"');
	});
});
