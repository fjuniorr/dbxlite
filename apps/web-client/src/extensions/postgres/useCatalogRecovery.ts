import { useCallback, useEffect } from "react";
import type { useLocalDatabase } from "../../hooks/useLocalDatabase";
import type { useServerDatabases } from "../../hooks/useServerDatabases";

export function useCatalogRecovery(
	isHttpMode: boolean,
	local: ReturnType<typeof useLocalDatabase>,
	server: ReturnType<typeof useServerDatabases>,
) {
	const { refreshSchema } = local;
	const { refreshDatabases } = server;
	const failed = isHttpMode && (local.error || server.error);
	const loading = local.isLoading || server.isLoading;

	// DuckDB can access a remote attachment even when listing only session tables.
	const retry = useCallback(async () => {
		await refreshSchema();
		await refreshDatabases();
	}, [refreshSchema, refreshDatabases]);

	useEffect(() => {
		if (!failed || loading) return;
		window.addEventListener("focus", retry);
		return () => window.removeEventListener("focus", retry);
	}, [failed, loading, retry]);

	return failed ? retry : null;
}
