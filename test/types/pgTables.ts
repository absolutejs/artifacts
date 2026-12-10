import type { PgTable } from "drizzle-orm/pg-core";
import {
  artifactDrizzleSchema,
  artifactEvents,
  artifactIndexingStates,
  artifactRecords,
  artifactRevisions,
} from "../../src/drizzle";

// Compile-time proof that every exported table is a drizzle-orm 1.0.0-rc.6
// PgTable (rc.5 added a required `isAlias` to the table config type).
export const exportedTables: PgTable[] = [
  artifactEvents,
  artifactIndexingStates,
  artifactRecords,
  artifactRevisions,
];
export const schemaTables: Record<string, PgTable> = artifactDrizzleSchema;
