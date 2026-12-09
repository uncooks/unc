import { eq, sql } from "drizzle-orm";
import { memorySeqCounters } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

/** Explicit-seq seeders raise the leaf counter in their inserting transaction. */
export async function raiseMemorySeqCounter(
  tx: Tx,
  projectId: string,
  nextSeq: number,
): Promise<void> {
  await tx
    .insert(memorySeqCounters)
    .values({ projectId, nextSeq })
    .onConflictDoUpdate({
      target: memorySeqCounters.projectId,
      set: { nextSeq: sql`greatest(${memorySeqCounters.nextSeq}, ${nextSeq})` },
    });
}

/** The counter is a leaf lock: callers lock stages/memory reference targets first. */
export async function allocateMemorySeq(tx: Tx, projectId: string): Promise<number> {
  await tx.execute(sql`
    INSERT INTO memory_seq_counters (project_id, next_seq)
    SELECT ${projectId}, greatest(
      coalesce((SELECT max(seq) FROM memories WHERE project_id = ${projectId}), 0),
      coalesce((SELECT max(seq) FROM memory_stages WHERE project_id = ${projectId}), 0)
    ) + 1 ON CONFLICT DO NOTHING
  `);
  const [row] = await tx
    .update(memorySeqCounters)
    .set({ nextSeq: sql`${memorySeqCounters.nextSeq} + 1` })
    .where(eq(memorySeqCounters.projectId, projectId))
    .returning({ seq: sql<number>`${memorySeqCounters.nextSeq} - 1` });
  if (!row) throw new Error("Memory sequence counter disappeared");
  return row.seq;
}
