import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { appRelations } from "@/server/db/schema";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";

/** A PGlite-backed app database with the dispatch collection installed, as production wraps its pool. */
export function createPgliteDb(pglite: PGlite) {
  return withDispatchCollection(drizzle({ client: pglite, relations: appRelations }));
}
