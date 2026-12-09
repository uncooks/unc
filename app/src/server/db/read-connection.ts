import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "./client";
import { appRelations } from "./schema";

/**
 * Group DB-only advisory reads on one checkout, retaining READ COMMITTED
 * autocommit semantics. Explicit transactions opened by DB-only validation or
 * repair helpers retain root collection/finalization; the checkout itself grants
 * no authority. A transaction/direct client already owns its connection.
 */
export async function withReadConnection<T, D extends AppDb | Tx>(
  db: D,
  read: (reader: D) => Promise<T>,
): Promise<T> {
  if (!("$client" in db) || !(db.$client instanceof Pool)) return read(db);
  const client = await db.$client.connect();
  try {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- advisory readers use the database API, not its Pool-only $client marker.
    const owner = drizzle({ client, relations: appRelations }) as unknown as AppDb;
    return await read(withDispatchCollection(owner) as D);
  } finally {
    client.release();
  }
}
