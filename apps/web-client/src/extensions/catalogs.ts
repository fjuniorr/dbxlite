import type { Schema } from "../types/data-source";
import { postgresSchemas } from "./postgres/catalog";

type CatalogReader = (database: string) => Promise<Schema[]>;

export const serverCatalogs = new Map<string, CatalogReader>([
	["postgres", postgresSchemas],
]);
