import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDbOrTx } from "./session-authority";

const revisionSchema = z.coerce.number().int().positive();
export const allocateMcpRevision = sql`nextval('mcp_config_revision_seq')`.mapWith((value) =>
  revisionSchema.parse(value),
);

/** Allocate before reading an execution's authorized MCP server set. */
export async function nextMcpConfigRevision(db: AppDbOrTx): Promise<number> {
  const result = await db.execute(sql`SELECT ${allocateMcpRevision} AS revision`);
  const [row] = z.array(z.object({ revision: revisionSchema })).parse(result.rows);
  if (!row) throw new Error("MCP configuration revision allocation returned no row");
  return row.revision;
}

/** Reserve every batch revision before any member reads its authorized set. */
export async function nextMcpConfigRevisions(db: AppDbOrTx, count: number): Promise<number[]> {
  if (count === 0) return [];
  const result = await db.execute(sql`
    SELECT ${allocateMcpRevision} AS revision FROM generate_series(1, ${count})
  `);
  return z
    .array(z.object({ revision: revisionSchema }))
    .length(count)
    .parse(result.rows)
    .map(({ revision }) => revision);
}
