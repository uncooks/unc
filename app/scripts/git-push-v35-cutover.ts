import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { and, asc, eq, sql } from "drizzle-orm";
import { closeProdPool, getDb } from "@/server/db/client";
import { gitPushRequests, taskEffects } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

const UNKNOWN = "Push outcome unknown after runtime upgrade";

const reservationSchema = z.strictObject({
  id: z.string(),
  taskId: z.string(),
  runtimeId: z.string(),
  projectId: z.string(),
  coordinatorAgentId: z.number(),
  ownerEffectId: z.string().nullable(),
  effectState: z.string().nullable(),
  effectRevision: z.string().nullable(),
  dispatchInstanceId: z.string().nullable(),
  sendAttempts: z.number().int().nonnegative(),
  origin: z.string(),
  state: z.string(),
  failureCause: z.string().nullable(),
});

const inventorySchema = z.strictObject({
  counted: z.array(reservationSchema),
  reconcileOnly: z.array(reservationSchema),
  retainedUnsent: z.array(reservationSchema),
  classifiedUnknown: z.array(reservationSchema),
});

const manifestSchema = z.strictObject({
  allOldAppRuntimeRelayWritersAndHooksStopped: z.literal(true),
  originalQueuesAndVolumesDrainedAndExactReceiptsReconciled: z.literal(true),
  inventory: inventorySchema,
});

export async function inventory(db: AppDbOrTx) {
  const rows = await db
    .select({
      id: gitPushRequests.id,
      taskId: gitPushRequests.taskId,
      runtimeId: gitPushRequests.runtimeId,
      projectId: gitPushRequests.projectId,
      coordinatorAgentId: gitPushRequests.coordinatorAgentId,
      ownerEffectId: gitPushRequests.ownerEffectId,
      effectState: taskEffects.state,
      effectRevision: sql<string | null>`${taskEffects.updatedAt}::text`,
      dispatchInstanceId: gitPushRequests.dispatchInstanceId,
      sendAttempts: gitPushRequests.sendAttempts,
      origin: gitPushRequests.origin,
      state: gitPushRequests.state,
      failureCause: gitPushRequests.failureCause,
      classified: sql<boolean>`coalesce(${gitPushRequests.error} = ${UNKNOWN}, false)`,
    })
    .from(gitPushRequests)
    .leftJoin(taskEffects, eq(taskEffects.id, gitPushRequests.ownerEffectId))
    .where(sql`
      (CASE WHEN ${gitPushRequests.origin} = 'ssh' THEN
        ${taskEffects.payload}->'sshExecution' IS NULL
      ELSE ${gitPushRequests.command}->'verifiedOwner' IS NULL END)
      AND (
        ${gitPushRequests.state} IN ('dispatching', 'awaiting_result', 'running')
        OR (${gitPushRequests.state} = 'failed' AND ${gitPushRequests.failureCause} = 'runtime_no_report')
      )
      AND (${gitPushRequests.origin} = 'ssh' OR ${gitPushRequests.sendAttempts} > 0
        OR ${gitPushRequests.command} IS NOT NULL)
    `)
    .orderBy(asc(gitPushRequests.id));
  const result: z.infer<typeof inventorySchema> = {
    counted: [],
    reconcileOnly: [],
    retainedUnsent: [],
    classifiedUnknown: [],
  };
  for (const { classified, ...row } of rows) {
    if (classified) result.classifiedUnknown.push(row);
    else if (row.sendAttempts > 0 && row.origin === "ssh") result.counted.push(row);
    else if (row.sendAttempts > 0) result.reconcileOnly.push(row);
    else result.retainedUnsent.push(row);
  }
  return result;
}

async function main() {
  try {
    const db = getDb();
    const [mode, path, extra] = process.argv.slice(2);
    if (mode === "inventory" && !path) {
      console.info(JSON.stringify(await inventory(db), null, 2));
    } else if (mode === "apply" && path && !extra) {
      const manifest = manifestSchema.parse(JSON.parse(await readFile(path, "utf8")));
      const verified = await db.transaction(async (tx) => {
        // The operator's external shutdown/drain proof is mandatory. DB exclusion
        // only makes the exact inventory stable for this CAS; it cannot prove an
        // external writer, transfer or hook has stopped.
        await tx.execute(
          sql`LOCK TABLE git_push_requests, task_effects IN SHARE ROW EXCLUSIVE MODE NOWAIT`,
        );
        const previous = await inventory(tx);
        if (JSON.stringify(previous) !== JSON.stringify(manifest.inventory))
          throw new Error("Push inventory changed; reconcile and collect a new offline inventory");
        for (const row of previous.counted) {
          const [changed] = await tx
            .update(gitPushRequests)
            .set({
              state: "failed",
              failureCause: "runtime_no_report",
              error: UNKNOWN,
              errorClass: null,
              completedAt: sql`coalesce(${gitPushRequests.completedAt}, ${dbNow()})`,
              deadlineClaimToken: null,
              deadlineClaimUntil: null,
            })
            .where(
              and(
                eq(gitPushRequests.id, row.id),
                eq(gitPushRequests.taskId, row.taskId),
                eq(gitPushRequests.runtimeId, row.runtimeId),
                eq(gitPushRequests.projectId, row.projectId),
                eq(gitPushRequests.coordinatorAgentId, row.coordinatorAgentId),
                sql`${gitPushRequests.ownerEffectId} IS NOT DISTINCT FROM ${row.ownerEffectId}::text`,
                sql`${gitPushRequests.dispatchInstanceId} IS NOT DISTINCT FROM ${row.dispatchInstanceId}::text`,
                eq(gitPushRequests.sendAttempts, row.sendAttempts),
                sql`${gitPushRequests.state} = ${row.state}`,
                sql`${gitPushRequests.failureCause} IS NOT DISTINCT FROM ${row.failureCause}::text`,
                sql`${gitPushRequests.headSha} IS NULL AND ${gitPushRequests.attemptedHeadSha} IS NULL`,
              ),
            )
            .returning({ id: gitPushRequests.id });
          if (!changed) throw new Error("Counted push reservation did not match exactly");
        }
        const result = await inventory(tx);
        if (result.counted.length) throw new Error("Counted legacy pushes remain unresolved");
        return result;
      });
      console.info(JSON.stringify(verified, null, 2));
    } else {
      throw new Error("Usage: git-push-v35-cutover.ts inventory | apply <manifest.json>");
    }
  } finally {
    await closeProdPool();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
