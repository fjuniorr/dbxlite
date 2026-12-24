/**
 * Monaco completion provider factory for SQL.
 *
 * Dependencies (mode, data sources) are injected via callbacks so the
 * factory has no React/Zustand coupling. The only React-shaped piece
 * that remains is the consumer wiring in `EditorPane.tsx`.
 */

import type * as monaco from "monaco-editor";
import type { Scope, Source } from "../../extensions/sql/scope";
import { catalogSuggestions } from "../../extensions/catalogSuggestions";
import {
	getSchemaFromAllSources,
	getSchemaStub,
} from "../schema-service";
import type { AutocompleteMode } from "../../stores/settingsStore";
import type { DataSource } from "../../types/data-source";
import { createLogger } from "../../utils/logger";
import { extractQueryAtCursor } from "../../utils/queryExtractor";
import { parseTableAliases } from "./alias-resolver";
import {
	detectSQLContext,
	getContextualCompletions,
} from "./context-detector";
import { parseCTENames } from "./cte-extractor";
import { getDialectOnlyLabels } from "./dialect-registry";
import type { DialectKey } from "./dialects/types";
import { applyRanking } from "./ranking";

const logger = createLogger("SQLCompletion");

/** A Snowflake identifier safe to leave unquoted: bare uppercase token. */
const SNOWFLAKE_SAFE_BARE = /^[A-Z_][A-Z0-9_$]*$/;

/** A generic SQL identifier safe to leave unquoted. */
const SAFE_BARE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Wrap an identifier in the quoting style required by the source's dialect:
 *   - BigQuery: backticks (`proj.dataset.table`)
 *   - DuckDB file sources: single quotes ('foo-bar.parquet'), because file
 *     paths routinely contain characters (hyphens, spaces, slashes) that
 *     DuckDB's bare-identifier lexer rejects. Without quoting, the user
 *     accepts a suggestion like `export_foo-bar.parquet` and DuckDB then
 *     parses the hyphen as subtraction and errors.
 *   - Snowflake: double quotes, but only when needed. Snowflake folds an
 *     unquoted identifier to UPPERCASE, so an already-uppercase name resolves
 *     fine bare; a name with lowercase or special characters was created as a
 *     quoted identifier and must be double-quoted to match its stored form,
 *     else the fold makes the reference miss. Embedded quotes are doubled.
 *   - Everything else: bare identifier.
 *
 * `sourceType` here is the schema-service classification (which includes
 * `file`, not a dialect), so this stays keyed on the source rather than
 * living in the dialect registry.
 */
function quoteIdentifier(
	name: string,
	sourceType: string | undefined,
): string {
	if (sourceType === "bigquery") return `\`${name}\``;
	if (sourceType === "file") return `'${name}'`;
	if (sourceType === "snowflake") {
		return SNOWFLAKE_SAFE_BARE.test(name)
			? name
			: `"${name.replace(/"/g, '""')}"`;
	}
	return name;
}

/**
 * Quote a COLUMN identifier. Distinct from `quoteIdentifier`, which quotes a
 * table/source reference: a file source's *reference* is single-quoted
 * (`FROM 'foo.parquet'`), but its *columns* are ordinary SQL identifiers, so
 * single-quoting them would produce a string literal and a parser error
 * (`SELECT x.'airline'`). Columns are left bare when safe, otherwise quoted
 * with the dialect's identifier delimiter.
 */
function quoteColumn(name: string, sourceType: string | undefined): string {
	if (sourceType === "bigquery") {
		return SAFE_BARE_IDENT.test(name) ? name : `\`${name.replace(/`/g, "")}\``;
	}
	if (sourceType === "snowflake") {
		return SNOWFLAKE_SAFE_BARE.test(name)
			? name
			: `"${name.replace(/"/g, '""')}"`;
	}
	// DuckDB, file sources, and everything else use standard double-quote
	// identifier quoting, and only when the bare form wouldn't parse.
	return SAFE_BARE_IDENT.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/**
 * Dependencies the provider needs at suggestion time. Both are
 * read-on-each-keystroke so updates to mode or data sources don't
 * require re-registering with Monaco.
 */
export interface CompletionProviderDeps {
	/** Reads the current `AutocompleteMode` from settings. */
	getMode: () => AutocompleteMode;
	/** Reads the current `DataSource[]` from the app. May be empty/null. */
	getDataSources: () => DataSource[] | null | undefined;
	/**
	 * Reads the active connector / dialect. Used to scope keyword and
	 * function suggestions to the dialect being queried.
	 */
	getDialect: () => DialectKey | undefined;
	/**
	 * Fetch a table's columns on demand when they are not already cached.
	 *
	 * Cloud sources load columns lazily: BigQuery's `listTables` carries no
	 * schema, so a table the user references by name (rather than having
	 * expanded it in the sidebar) has no columns in the completion schema.
	 * When provided, the provider calls this on a qualified/alias dot so
	 * `x.` works without a prior sidebar expand. The implementation is
	 * expected to cache the result (e.g. into the catalog bridge) so the next
	 * lookup is synchronous. Returns null when it cannot resolve them.
	 *
	 * Optional: DuckDB loads columns eagerly and needs no fetch.
	 */
	fetchColumns?: (ref: {
		tableName: string;
		databaseName?: string;
		schemaName?: string;
	}) => Promise<string[] | null>;
	/**
	 * Non-blocking, cache-aware variant of `fetchColumns`, preferred when
	 * present. Returns synchronously: cached columns if known, `{ loading }`
	 * if a background fetch was kicked off (the caller should re-trigger
	 * completion when it lands), or `null` if unresolvable. This is what lets
	 * the popup show a "Loading columns…" placeholder instead of appearing
	 * empty on the first `x.` against a not-yet-cached cloud table.
	 */
	lookupColumns?: (ref: {
		tableName: string;
		databaseName?: string;
		schemaName?: string;
	}) => { columns: string[] } | { loading: true } | null;
	/** Monaco namespace; passed in to avoid re-importing inside the factory. */
	monaco: typeof monaco;
}

/**
 * Build a Monaco-compatible SQL completion provider.
 */
export function createCompletionProvider(
	deps: CompletionProviderDeps,
): monaco.languages.CompletionItemProvider {
	const { getMode, getDataSources, getDialect, fetchColumns, lookupColumns, monaco: m } = deps;

	return {
		triggerCharacters: [" ", ".", "("],
		provideCompletionItems: async (model, position, context, token) => {
			// Mode gates depth (off / lite / full). See SQL_AUTOCOMPLETE_PLAN.md
			// Axis 5 for the semantics. Lite is the new default for fresh users
			// and the migration target for legacy "word"/"default" values.
			const mode = getMode();
			if (mode === "off") {
				return { suggestions: [] };
			}
			// `lite` skips the heavier paths (column dumps, dot-completion deep
			// schema walks) but still surfaces dialect keywords and top-level
			// table names. `full` enables everything.
			const isFullMode = mode === "full";

			logger.debug("Completion context:", {
				triggerKind: context.triggerKind,
				triggerCharacter: context.triggerCharacter,
			});

			// Merge the data-source store's view with anything the catalog
			// explorer has loaded into the bridge (Snowflake tables/columns
			// live there, not in dataSourceStore). Fall back to the stub
			// only when BOTH sources are empty (true cold start).
			const dataSources = getDataSources() ?? [];
			// Scope the bridge to the active dialect: DuckDB mode must not
			// suggest Snowflake tables the active engine can't run.
			const merged = getSchemaFromAllSources(dataSources, getDialect());
			const schema =
				merged.tables.length > 0 || merged.topLevelSources.length > 0
					? merged
					: await getSchemaStub();

			// Debug: Log the actual schema object
			logger.debug("Schema object:", {
				tablesCount: schema.tables.length,
				topLevelSourcesCount: schema.topLevelSources?.length ?? 0,
				topLevelSourceNames: schema.topLevelSources?.map((s) => s.name) ?? [],
				firstFewTables: schema.tables.slice(0, 3).map((t) => ({
					name: t.name,
					databaseName: t.databaseName,
				})),
			});

			const suggestions: monaco.languages.CompletionItem[] = [];

			// Get word range for completion item range
			const wordInfo = model.getWordUntilPosition(position);
			const range = {
				startLineNumber: position.lineNumber,
				endLineNumber: position.lineNumber,
				startColumn: wordInfo.startColumn,
				endColumn: wordInfo.endColumn,
			};

			// Get current line and full text for context
			const lineContent = model.getLineContent(position.lineNumber);
			const textUntilPosition = model.getValueInRange({
				startLineNumber: 1,
				startColumn: 1,
				endLineNumber: position.lineNumber,
				endColumn: position.column,
			});

			// Pre-compute the active dialect and its dialect-only label set so the
			// rank helper below can run cheaply at each return point.
			const activeDialect = getDialect();
			const dialectOnlyLabels = getDialectOnlyLabels(activeDialect);

			const fullText = model.getValue();
			const offset = model.getOffsetAt(position);
			let scope: Scope | undefined;
			if (activeDialect === "duckdb") {
				try {
					const { analyzeSQL } = await import("../../extensions/sql/parser");
					if (token.isCancellationRequested) return { suggestions: [] };
					const result = await analyzeSQL(fullText, offset - wordInfo.word.length, offset, schema.tables);
					if (!result || token.isCancellationRequested) return { suggestions: [] };
					scope = result;
				} catch (error) {
					logger.warn("SQL parser unavailable, using basic completion", error);
				}
			}
			const sqlContext = scope?.context ?? detectSQLContext(textUntilPosition);

			// Helper: apply ranking + sortText to a suggestion list right before
			// returning to Monaco. Centralised so the 18+ return points all rank
			// consistently. Empty arrays are returned as-is.
			const rank = (
				items: monaco.languages.CompletionItem[],
			): monaco.languages.CompletionItem[] => {
				if (items.length === 0) return items;
				const ranked = applyRanking(items, {
					sqlContext,
					dialectOnlyLabels,
				});
				// applyRanking adds `score` and `sortText` fields. Monaco only
				// cares about sortText; score is for tests/debugging.
				return ranked;
			};

			// Keep the original resolver for cloud dialects and unavailable WASM assets.
			let aliases: Source[];
			let parts: string[];
			if (scope) {
				aliases = scope.sources;
				parts = scope.parts;
			} else {
				const statement = extractQueryAtCursor(fullText, offset) || fullText;
				aliases = parseTableAliases(statement, parseCTENames(statement), activeDialect === "duckdb");
				const prefix = lineContent.slice(0, position.column - 1).match(/((?:(?:"\w+"|\w+)\.)+)\w*$/);
				parts = prefix ? prefix[1].slice(0, -1).replace(/"/g, "").split(".") : [];
			}
			const key = (name: string) => scope ? name.toLowerCase() : name;
			const matches = (name: string | undefined, target: string) => name !== undefined && key(name) === key(target);
			const aliasMap = new Map(aliases.map((a) => [key(a.alias), a]));

			// Build sets of known names for matching
			const topLevelSourceNames = new Set(
				(schema.topLevelSources || []).map((s) => key(s.name)),
			);
			const databaseNames = new Set(
				schema.tables.flatMap((t) => t.databaseName ? [key(t.databaseName)] : []),
			);
			const tableNames = new Set(schema.tables.map((t) => key(t.name)));

			// Helper to find table by name (handles database-qualified names)
			const findTable = (
				tableName: string,
				dbName?: string,
				schemaName?: string,
			) => {
				return schema.tables.find((t) => {
					if (!matches(t.name, tableName)) return false;
					if (dbName && !matches(t.databaseName, dbName)) return false;
					if (schemaName && !matches(t.schemaName, schemaName)) return false;
					return true;
				});
			};

			// Resolve a table's columns for dot-completion, fetching them on
			// demand when the completion schema doesn't already carry them.
			//
			// BigQuery (and any lazily-loaded cloud source) is the reason this
			// exists: its table metadata lives in the explorer's own state, not
			// in the completion schema, so `findTable` returns a table with no
			// columns — or nothing at all. When we can name the table (alias or
			// qualified ref gives project/dataset/table), we ask the connector
			// directly; the result is connector-cached, so the first `x.` pays
			// one round trip and the rest are instant.
			type ResolvedColumns =
				| { columns: string[]; sourceType?: string }
				| { loading: true }
				| null;
			const resolveColumns = async (
				table: (typeof schema.tables)[number] | undefined,
				ref: { tableName: string; databaseName?: string; schemaName?: string },
			): Promise<ResolvedColumns> => {
				if (table && table.columns.length > 0) {
					return { columns: table.columns, sourceType: table.sourceType };
				}
				// Preferred path: non-blocking, cache-aware lookup. Returns
				// immediately with cached columns or a loading marker (a
				// background fetch was started and will re-trigger completion).
				if (lookupColumns) {
					const looked = lookupColumns(ref);
					if (looked && "loading" in looked) return { loading: true };
					if (looked && looked.columns.length > 0) {
						return {
							columns: looked.columns,
							sourceType: table?.sourceType ?? activeDialect,
						};
					}
				} else if (fetchColumns) {
					// Legacy blocking path (kept for callers/tests that wire the
					// async fetch directly).
					const fetched = await fetchColumns(ref).catch((err) => {
						logger.debug("On-demand column fetch failed", err);
						return null;
					});
					if (fetched && fetched.length > 0) {
						return {
							columns: fetched,
							sourceType: table?.sourceType ?? activeDialect,
						};
					}
				}
				return table
					? { columns: table.columns, sourceType: table.sourceType }
					: null;
			};

			// A single, non-selectable placeholder shown while a cloud table's
			// columns are being fetched. sortText pins it to the top; empty
			// filterText keeps it visible as the user's partial word changes.
			const loadingColumnsItem = (
				tableName: string,
			): monaco.languages.CompletionItem => ({
				label: `Loading columns for ${tableName}…`,
				kind: m.languages.CompletionItemKind.Text,
				insertText: "",
				detail: "Refreshing metadata — suggestions appear when ready",
				documentation: `dbxlite is fetching columns for ${tableName}. This list updates automatically once the metadata loads.`,
				sortText: " ",
				filterText: "",
				range,
			});

			// Handle dot notation (e.g., "x." for alias, "data." for database, "data.main." for schema)
			// Qualified/alias dot-resolution runs in lite too: it is scoped by a
			// qualifier the user typed, so it is precise — not the noisy
			// all-columns dump lite exists to suppress (that stays full-only,
			// gated separately below).
			if (parts.length) {
				// Single part: could be alias, database, schema, or table name
				if (parts.length === 1) {
					const prefix = parts[0];
					logger.debug("Checking single part:", {
						prefix,
						inDatabaseNames: databaseNames.has(key(prefix)),
						inTopLevelSourceNames: topLevelSourceNames.has(key(prefix)),
						inTableNames: tableNames.has(key(prefix)),
					});

					// 1. Check if prefix is a table alias
					const aliasInfo = scope?.context === "table" ? undefined : aliasMap.get(key(prefix));
					if (aliasInfo) {
						const table = scope ? aliasInfo.table : findTable(
							aliasInfo.tableName,
							aliasInfo.databaseName,
							aliasInfo.schemaName,
						);
						if (aliasInfo.isCTE && !table?.columns.length) return { suggestions: [] };
						const resolved = await resolveColumns(table, {
							tableName: aliasInfo.tableName,
							databaseName: aliasInfo.databaseName,
							schemaName: aliasInfo.schemaName,
						});
						if (resolved && "loading" in resolved) {
							return {
								suggestions: [loadingColumnsItem(aliasInfo.tableName)],
							};
						}
						if (resolved && resolved.columns.length > 0) {
							for (const c of resolved.columns) {
								suggestions.push({
									label: c,
									kind: m.languages.CompletionItemKind.Field,
									insertText: quoteColumn(c, resolved.sourceType),
									detail: `Column (${aliasInfo.tableName})`,
									documentation: `Column from ${aliasInfo.tableName} (alias: ${prefix})`,
									range,
								});
							}
							return { suggestions: rank(suggestions) };
						}
						// Alias found but no columns resolvable: return empty (don't show keywords)
						logger.debug("Alias found but columns unavailable:", {
							alias: prefix,
							tableName: aliasInfo.tableName,
						});
						return { suggestions: [] };
					}

					// 2. Check if prefix is a database/data source name -> show schemas or tables
					if (
						databaseNames.has(key(prefix)) ||
						topLevelSourceNames.has(key(prefix))
					) {
						// First try to show schemas within this database
						const schemasInDb = new Set<string>();
						for (const t of schema.tables) {
							if (matches(t.databaseName, prefix) && t.schemaName) {
								schemasInDb.add(t.schemaName);
							}
						}

						if (schemasInDb.size > 0) {
							// Database has schemas: show schema names
							for (const schemaName of schemasInDb) {
								suggestions.push({
									label: schemaName,
									kind: m.languages.CompletionItemKind.Module,
									insertText: schemaName,
									detail: `Schema (${prefix})`,
									documentation: `Schema: ${prefix}.${schemaName}`,
									range,
								});
							}
						} else {
							// No schemas: show tables directly
							for (const t of schema.tables) {
								if (matches(t.databaseName, prefix)) {
									const insertText =
										quoteIdentifier(t.name, t.sourceType);
									suggestions.push({
										label: t.name,
										kind: m.languages.CompletionItemKind.Class,
										insertText,
										detail: `Table (${prefix})`,
										documentation: `Table: ${prefix}.${t.name}`,
										range,
									});
								}
							}
						}
						return { suggestions: rank(suggestions) };
					}

					// 3. Check if prefix is a table name (show columns)
					if (tableNames.has(key(prefix))) {
						const table = schema.tables.find((x) => matches(x.name, prefix));
						const resolved = await resolveColumns(table, {
							tableName: prefix,
							databaseName: table?.databaseName,
							schemaName: table?.schemaName,
						});
						if (resolved && "loading" in resolved) {
							return { suggestions: [loadingColumnsItem(prefix)] };
						}
						if (resolved) {
							for (const c of resolved.columns) {
								suggestions.push({
									label: c,
									kind: m.languages.CompletionItemKind.Field,
									insertText: quoteColumn(c, resolved.sourceType),
									detail: "Column",
									documentation: `Column: ${prefix}.${c}`,
									range,
								});
							}
						}
						return { suggestions: rank(suggestions) };
					}
				}

				// Two parts: database.schema -> show tables in that schema
				if (parts.length === 2) {
					const [dbName, schemaName] = parts;
					for (const t of schema.tables) {
						if (matches(t.databaseName, dbName) && matches(t.schemaName, schemaName)) {
							const insertText =
								quoteIdentifier(t.name, t.sourceType);
							suggestions.push({
								label: t.name,
								kind: m.languages.CompletionItemKind.Class,
								insertText,
								detail: `Table (${dbName}.${schemaName})`,
								documentation: `Table: ${dbName}.${schemaName}.${t.name}`,
								range,
							});
						}
					}
					return { suggestions: rank(suggestions) };
				}

				// Three parts: database.schema.table -> show columns
				if (parts.length === 3) {
					const [dbName, schemaName, tableName] = parts;
					const table = findTable(tableName, dbName, schemaName);
					const resolved = await resolveColumns(table, {
						tableName,
						databaseName: dbName,
						schemaName,
					});
					if (resolved && "loading" in resolved) {
						return { suggestions: [loadingColumnsItem(tableName)] };
					}
					if (resolved) {
						for (const c of resolved.columns) {
							suggestions.push({
								label: c,
								kind: m.languages.CompletionItemKind.Field,
								insertText: quoteColumn(c, resolved.sourceType),
								detail: `Column (${tableName})`,
								documentation: `Column: ${dbName}.${schemaName}.${tableName}.${c}`,
								range,
							});
						}
					}
					return { suggestions: rank(suggestions) };
				}

				// Dot notation detected but prefix not recognized.
				// Return empty suggestions: don't fall through to SQL keywords.
				return { suggestions: rank(suggestions) };
			}

			// If triggered by dot but no dot match, suppress SQL keywords.
			// This prevents showing ABS, ALL, etc. when user types "data."
			if (context.triggerCharacter === ".") {
				logger.debug(
					"Triggered by dot but no match found: returning empty suggestions",
				);
				return { suggestions: rank(suggestions) };
			}

			// Get contextual SQL completions (keywords, functions, snippets)
			// scoped to the active dialect (so Snowflake users get QUALIFY,
			// BigQuery users get ARRAY_AGG WITH OFFSET, etc.).
			const sqlCompletions = getContextualCompletions(
				textUntilPosition,
				lineContent,
				activeDialect,
				sqlContext,
			);

			// Add SQL completions
			for (const comp of sqlCompletions) {
				suggestions.push({
					label: comp.label,
					kind: comp.kind,
					insertText: comp.insertText,
					insertTextRules: comp.insertTextRules,
					detail: comp.detail,
					documentation: comp.documentation,
					range,
				});
			}

			if (sqlContext === "table" || sqlContext === "all") {
				for (const src of schema.topLevelSources) {
					suggestions.push({
						label: src.displayName || src.name,
						kind: m.languages.CompletionItemKind.Module,
						insertText: quoteIdentifier(src.name, src.sourceType),
						detail: `Data source (${src.sourceType})`,
						documentation: `${src.sourceType} data source: ${src.name}`,
						range,
					});
				}
			}

			const includeColumns = isFullMode && (sqlContext === "column" || sqlContext === "all");
			if (activeDialect === "duckdb" && (includeColumns || sqlContext === "table" || sqlContext === "all")) {
				const items = catalogSuggestions({
					tables: schema.tables, aliases, includeColumns, range, ctes: scope?.ctes,
					kinds: m.languages.CompletionItemKind, quoteColumn,
				});
				return { suggestions: rank(suggestions.concat(items)) };
			}
			if (includeColumns) {
				for (const t of schema.tables) {
					for (const c of t.columns) {
						suggestions.push({
							label: c,
							kind: m.languages.CompletionItemKind.Field,
							insertText: quoteColumn(c, t.sourceType),
							detail: `Column from ${t.name}`,
							documentation: `Column: ${t.name}.${c}`,
							range,
						});
					}
				}
			}

			return { suggestions: rank(suggestions) };
		},
	};
}
