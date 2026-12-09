import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import { lockProjectInsertFence } from "@/server/engine/serials";
import type { CompletionRecord } from "@/server/replica/completions";
import type { AppDbOrTx, SessionAuthority } from "./session-authority";

export class CompletionOwnerChangedError extends Error {
  constructor() {
    super("Runtime completion execution owner changed");
  }
}
export class CompletionExpiredError extends Error {}
export async function withCompletionOwner<T>(
  db: AppDb,
  record: CompletionRecord,
  authority: SessionAuthority,
  remainingMs: number,
  run: (tx: AppDbOrTx) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const owner = record.owner;
  if (authority.runtimeId !== owner.runtimeId) throw new CompletionOwnerChangedError();
  return db.transaction(async (tx) => {
    await authority.assertHeld(tx);
    if (owner.projectId) await lockProjectInsertFence(tx, owner.projectId);
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, owner.taskId),
          owner.projectId ? eq(tasks.projectId, owner.projectId) : undefined,
        ),
      )
      .for(TASK_ROW_LOCK)
      .limit(1);
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.id, owner.agentId),
          eq(agents.taskId, owner.taskId),
          eq(agents.runtimeId, owner.runtimeId),
          eq(agents.executionGeneration, owner.executionGeneration),
          eq(agents.turnIncarnationId, owner.spawnIncarnationId),
        ),
      )
      .for("update")
      .limit(1);
    if (!task || !agent) throw new CompletionOwnerChangedError();
    if (performance.now() - started >= remainingMs) throw new CompletionExpiredError();
    return run(tx);
  });
}
