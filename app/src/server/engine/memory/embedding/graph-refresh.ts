import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { memoryGraphDirty, memoryGraphWork } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { renewDueRowLease } from "@/server/scheduler/due-work";
import { withMemoryWorkPermit } from "@/server/scheduler/memory-work-budget";
import { refreshChunkNeighborGraph } from "./graph";

export const MEMORY_GRAPH_LEASE_MS = 300_000;
/**
 * Batch hooks renew only once this much has passed since the last renewal. A
 * token can only be replaced after its lease expired, which takes a full lease
 * without a renewal, so the next due renewal still detects expiry or
 * replacement; settlement re-checks both under the owner lock.
 */
export const MEMORY_GRAPH_RENEW_INTERVAL_MS = MEMORY_GRAPH_LEASE_MS / 5;
export const memoryGraphRefreshColumns = {
  table: memoryGraphWork,
  idColumn: memoryGraphWork.projectId,
  dueColumn: memoryGraphWork.availableAt,
  claimTokenColumn: memoryGraphWork.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: memoryGraphWork.claimUntil,
};

export class MemoryGraphLeaseExpiredError extends Error {
  constructor(projectId: string) {
    super(`memory graph refresh lease expired for ${projectId}`);
    this.name = "MemoryGraphLeaseExpiredError";
  }
}

export type ChunkGraphClaim = Pick<typeof memoryGraphDirty.$inferSelect, "memoryId" | "revision">[];

export interface MemoryGraphRefreshDependencies {
  now?: () => Date;
  rebuild?: typeof refreshChunkNeighborGraph;
  /** Captured at claim, so a write arriving before execution remains pending. */
  dirty?: ChunkGraphClaim;
}

/** Exact visible rows, never a sequence high-water comparison (commit order differs). */
export async function readChunkGraphClaim(
  db: AppDbOrTx,
  projectId: string,
): Promise<ChunkGraphClaim> {
  return db
    .select({ memoryId: memoryGraphDirty.memoryId, revision: memoryGraphDirty.revision })
    .from(memoryGraphDirty)
    .where(eq(memoryGraphDirty.projectId, projectId))
    .orderBy(memoryGraphDirty.memoryId);
}

/**
 * Delete exactly the claimed `(memory_id, revision)` pairs that are still
 * current. The claim binds as one `jsonb` parameter, so its size is unbounded.
 *
 * `SKIP LOCKED` keeps settlement from ever waiting on a writer: a row a writer
 * holds is being upserted to a new revision and has to survive anyway, and if
 * that writer rolls back the row keeps its claimed revision and only costs one
 * more pass. A row updated and committed after this statement's snapshot is
 * re-checked against its new revision and skipped.
 */
async function deleteCapturedDirty(
  db: AppDbOrTx,
  projectId: string,
  dirty: ChunkGraphClaim,
): Promise<void> {
  if (dirty.length === 0) return;
  const claim = JSON.stringify(
    dirty.map((row) => ({ memory_id: row.memoryId, revision: row.revision })),
  );
  await db.execute(sql`
    WITH claimed AS MATERIALIZED (
      SELECT d.memory_id, d.revision
      FROM memory_graph_dirty d
      JOIN jsonb_to_recordset(${claim}::jsonb) AS c(memory_id text, revision bigint)
        ON c.memory_id = d.memory_id AND c.revision = d.revision
      WHERE d.project_id = ${projectId}
      FOR UPDATE OF d SKIP LOCKED
    )
    DELETE FROM memory_graph_dirty d
    USING claimed c
    WHERE d.project_id = ${projectId} AND d.memory_id = c.memory_id AND d.revision = c.revision
  `);
}

/** Clear only rows included in the manual rebuild, preserving late commits. */
export async function clearChunkGraphRefresh(
  db: AppDb,
  projectId: string,
  claimed: { claim: ChunkGraphClaim },
): Promise<void> {
  await db.transaction(async (tx) => {
    // Match lane settlement: work owner first, then dirty-row CAS, which skips
    // rows a writer holds. Neither path holds chunk/edge locks while touching
    // these scheduler records.
    await tx
      .select({ projectId: memoryGraphWork.projectId })
      .from(memoryGraphWork)
      .where(eq(memoryGraphWork.projectId, projectId))
      .for("update");
    await deleteCapturedDirty(tx, projectId, claimed.claim);
    await tx
      .update(memoryGraphWork)
      .set({ dirtySince: null, writtenAt: null, availableAt: null })
      .where(
        and(
          eq(memoryGraphWork.projectId, projectId),
          sql`NOT EXISTS (
        SELECT 1 FROM memory_graph_dirty d WHERE d.project_id = ${projectId}
      )`,
        ),
      );
  });
}

/** Recompute only the captured dirty neighborhood; settlement is live-token + exact-row CAS. */
export async function runMemoryGraphRefresh(
  db: AppDb,
  row: typeof memoryGraphWork.$inferSelect,
  now?: Date,
  deps: MemoryGraphRefreshDependencies = {},
): Promise<null> {
  const token = row.claimToken;
  if (!token) throw new Error("memory graph refresh claim token missing");
  const currentTime = () => deps.now?.() ?? now;
  const elapsedClock = () => deps.now?.().getTime() ?? Date.now();
  const dirty = deps.dirty ?? (await readChunkGraphClaim(db, row.projectId));
  let renewedAt = 0;
  const renew = async () => {
    const startedAt = elapsedClock();
    if (
      !(await renewDueRowLease(
        db,
        memoryGraphRefreshColumns,
        row.projectId,
        token,
        MEMORY_GRAPH_LEASE_MS,
        currentTime(),
      ))
    )
      throw new MemoryGraphLeaseExpiredError(row.projectId);
    renewedAt = startedAt;
  };
  const renewWhenDue = async () => {
    if (elapsedClock() - renewedAt >= MEMORY_GRAPH_RENEW_INTERVAL_MS) await renew();
  };
  await withMemoryWorkPermit(async () => {
    await renew();
    await (deps.rebuild ?? refreshChunkNeighborGraph)(db, row.projectId, {
      memoryIds: dirty.map((item) => item.memoryId),
      onBatch: renewWhenDue,
    });
    const at = currentTime();
    const clock = at ? sql`${at}::timestamptz` : dbNow();
    await db.transaction(async (tx) => {
      const [owner] = await tx
        .select({
          token: memoryGraphWork.claimToken,
          live: sql<boolean>`${memoryGraphWork.claimUntil} > ${clock}`,
        })
        .from(memoryGraphWork)
        .where(eq(memoryGraphWork.projectId, row.projectId))
        .for("update");
      if (owner?.token !== token) return;
      if (!owner.live) throw new MemoryGraphLeaseExpiredError(row.projectId);
      await deleteCapturedDirty(tx, row.projectId, dirty);
      const remaining = sql`EXISTS (SELECT 1 FROM memory_graph_dirty d WHERE d.project_id = ${row.projectId})`;
      await tx
        .update(memoryGraphWork)
        .set({
          dirtySince: sql`CASE WHEN ${remaining} THEN ${memoryGraphWork.dirtySince} ELSE NULL END`,
          writtenAt: sql`CASE WHEN ${remaining} THEN ${memoryGraphWork.writtenAt} ELSE NULL END`,
          availableAt: sql`CASE WHEN ${remaining} THEN coalesce(${memoryGraphWork.availableAt}, ${clock}) ELSE ${memoryGraphWork.availableAt} END`,
        })
        .where(
          and(eq(memoryGraphWork.projectId, row.projectId), eq(memoryGraphWork.claimToken, token)),
        );
    });
  });
  return null;
}
