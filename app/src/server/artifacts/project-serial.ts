import { lockTaskOwner, OwnerContext } from "@/server/task-state/owner-context";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { HardDeleteSettlement } from "@/server/engine/hard-delete";
import { lockProjectRoutingLoopDeletion } from "@/server/integrations/routing/project-deletion";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { asc, eq, inArray, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documentBindings,
  documentRevisions,
  documents,
  integrationEntities,
  projectArtifactSerials,
  projectSerials,
  tasks,
} from "@/server/db/schema";
import { LONG_LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { lockProjectDeletionGraph } from "@/server/db/wave1-deletion";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type Db = AppDb | Tx;

/** Acquire the project artifact counter without consuming a serial. */
export async function lockProjectArtifactSerial(tx: Tx, projectId: string): Promise<void> {
  const [locked] = await tx
    .insert(projectArtifactSerials)
    .values({ projectId, value: 0 })
    .onConflictDoUpdate({
      target: projectArtifactSerials.projectId,
      set: { value: sql`${projectArtifactSerials.value}` },
    })
    .returning();
  if (!locked) throw new Error("artifact serial lock failed");
}

/**
 * Take deletion's owners in the order every other writer takes them: rows
 * first, shared counters last.
 *
 * The project row is the insert fence. Its lock waits out creators whose new
 * tasks are invisible to the subsequent task-row scan. Artifact serials are
 * acquired only after all visible owner rows and the deletion guard checks.
 *
 * It comes through the shared deletion graph rather than a bare `projects`
 * lock: `beginResultCardDeletion` reaches the project row through the
 * installation and binding rows, and a deletion that took the project first
 * would cross with a peer deletion still inside that fence.
 *
 * Task rows are locked `NOWAIT`. A transaction that updates a task row it has
 * already written in the same transaction rechecks that row's foreign keys and
 * takes `KEY SHARE` on its project and parent task rows. This transaction holds
 * the project `FOR UPDATE`, so waiting on such a writer's task row would close
 * a cycle. A held task row raises `55P03` here instead, and the caller reruns
 * the whole deletion through `runProjectDeletionTransaction`.
 */
export async function lockProjectArtifactDeletion(
  tx: Tx,
  projectIds: readonly string[],
  beforeCounters?: () => Promise<HardDeleteSettlement> | Promise<void>,
  options: { releaseTaskIds?: readonly string[] } = {},
): Promise<HardDeleteSettlement> {
  const ordered = [...new Set(projectIds)].sort();
  await lockProjectDeletionGraph(tx, ordered);
  if (options.releaseTaskIds?.length) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(or(inArray(tasks.projectId, ordered), inArray(tasks.id, options.releaseTaskIds)))
      .orderBy(...parentFirstTaskOrder)
      .for(TASK_ROW_LOCK, { noWait: true });
  }
  for (const projectId of ordered) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.projectId, projectId))
      .orderBy(...parentFirstTaskOrder)
      // oxlint-disable-next-line unc/no-task-row-for-update -- Project deletion blocks task-referencing inserts until the rows are gone.
      .for("update", { noWait: true });
  }
  for (const projectId of ordered) {
    await tx
      .select({ id: integrationEntities.id })
      .from(integrationEntities)
      .innerJoin(documentBindings, eq(documentBindings.integrationEntityId, integrationEntities.id))
      .where(eq(documentBindings.projectId, projectId))
      .orderBy(asc(integrationEntities.id))
      .for("update", { of: integrationEntities });
  }
  for (const projectId of ordered) {
    await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(eq(documentBindings.projectId, projectId))
      .orderBy(asc(documentBindings.id))
      .for("update");
  }
  for (const projectId of ordered) {
    await tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.projectId, projectId))
      .orderBy(asc(documents.id))
      .for("update");
  }
  for (const projectId of ordered) {
    await tx
      .select({ id: documentRevisions.id })
      .from(documentRevisions)
      .innerJoin(documents, eq(documents.id, documentRevisions.documentId))
      .where(eq(documents.projectId, projectId))
      .orderBy(asc(documentRevisions.id))
      .for("update", { of: documentRevisions });
  }
  await lockProjectRoutingLoopDeletion(tx, ordered);
  const settled = await beforeCounters?.();
  if (settled?.status === "deferred") return settled;
  for (const projectId of ordered) await lockProjectArtifactSerial(tx, projectId);
  for (const projectId of ordered) {
    await tx
      .select({ kind: projectSerials.kind })
      .from(projectSerials)
      .where(eq(projectSerials.projectId, projectId))
      .orderBy(asc(projectSerials.kind))
      .for("update");
  }
  return { status: "ready" };
}

/** `lock_not_available`: the deletion's `NOWAIT` task scan met a held task row. */
const LOCK_NOT_AVAILABLE: ReadonlySet<string> = new Set(["55P03"]);

export interface ProjectDeletionRetryOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Run a project deletion transaction that calls `lockProjectArtifactDeletion`.
 * `run` opens a fresh transaction per attempt. {@link LONG_LOCK_TIMEOUT_CONTENTION_RETRY}
 * keeps retrying for up to 20 s: an attempt can wait out the retention
 * aggregate final check's 2 s `lock_timeout` before task writers commit.
 * Exhaustion raises `LockContentionBusyError`.
 */
export async function runProjectDeletionTransaction<T>(
  run: () => Promise<T>,
  options: ProjectDeletionRetryOptions = {},
): Promise<T> {
  return withDbRetry(run, {
    extraRetryableCodes: LOCK_NOT_AVAILABLE,
    ...LONG_LOCK_TIMEOUT_CONTENTION_RETRY,
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
}

export async function allocateProjectArtifactSerial(
  db: Db,
  taskId: string,
): Promise<{ projectId: string; seq: number }> {
  const owners = OwnerContext.bound(db);
  const retained = owners?.held(db, "task", taskId, {
    lock: "share",
    fields: ["projectId"],
  });
  const task =
    retained ??
    (owners && !("$client" in db)
      ? await lockTaskOwner(db, owners, taskId, "no_key_update")
      : (
          await db
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .for(TASK_ROW_LOCK)
            .limit(1)
        )[0]);
  if (!task) throw new Error("artifact owner task not found");
  const [allocated] = await db
    .insert(projectArtifactSerials)
    .values({ projectId: task.projectId, value: 1 })
    .onConflictDoUpdate({
      target: projectArtifactSerials.projectId,
      set: { value: sql`${projectArtifactSerials.value} + 1` },
    })
    .returning();
  const seq = allocated?.value;
  if (!seq) throw new Error("artifact serial allocation failed");
  return { projectId: task.projectId, seq };
}
