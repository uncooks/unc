import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import { artifacts, forgeCiHeadStates, projects, tasks, taskStates } from "@/server/db/schema";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { latestTaskCardCursor } from "@/server/task-state/card-cursor-intents";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { Tx } from "@/server/task-state/tx";

/** One immutable repository head, as `forge_ci_head_states` identifies it. */
export interface CiHandoffHead {
  accountId: string;
  provider: "github" | "gitlab";
  host: string;
  forgeRepoId: string;
  headSha: string;
}

/**
 * Open tasks whose entity reads this head for `ciOutcomeHandoff`: a `pr`
 * artifact recording its repository and head, in a project of its account. The
 * match is the entity derivation's own join, so these are exactly the tasks a
 * head or delivery change can repaint.
 */
export async function ciHandoffTaskIds(db: AppDbOrTx, head: CiHandoffHead): Promise<string[]> {
  const rows = await db
    .selectDistinct({ taskId: tasks.id })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, head.accountId),
        sql`${artifacts.type} = 'pr'`,
        ne(taskStates.phase, "closed"),
        sql`${artifacts.refData}->'repository'->>'provider' = ${head.provider}`,
        sql`${artifacts.refData}->'repository'->>'host' = ${head.host}`,
        sql`${artifacts.refData}->'repository'->>'forgeRepoId' = ${head.forgeRepoId}`,
        sql`lower(${artifacts.refData}->>'headSha') = ${head.headSha.toLowerCase()}`,
      ),
    )
    .orderBy(asc(tasks.id));
  return rows.map((row) => row.taskId);
}

export function ciHandoffTaskIdsForHeadsQuery(db: AppDbOrTx, headIds: readonly string[]) {
  // Select the affected PRs by repo/head before joining owners; otherwise
  // PostgreSQL can enumerate tasks and walk their latest-PR index.
  const owners = sql`(
    SELECT head_pr.task_id
    FROM (
      SELECT ${artifacts.taskId}
      FROM ${artifacts}
      WHERE ${artifacts.type} = 'pr'
        AND ${artifacts.refData}->'repository'->>'provider' = ${forgeCiHeadStates.provider}::text
        AND ${artifacts.refData}->'repository'->>'host' = ${forgeCiHeadStates.host}
        AND ${artifacts.refData}->'repository'->>'forgeRepoId' = ${forgeCiHeadStates.forgeRepoId}
        AND lower(${artifacts.refData}->>'headSha') = lower(${forgeCiHeadStates.headSha})
      OFFSET 0
    ) head_pr
    JOIN LATERAL (
      SELECT 1 FROM ${tasks}
      WHERE ${tasks.id} = head_pr.task_id
        AND (SELECT ${projects.accountId} FROM ${projects}
          WHERE ${projects.id} = ${tasks.projectId} LIMIT 1) = ${forgeCiHeadStates.accountId}
        AND EXISTS (SELECT 1 FROM ${taskStates} WHERE ${taskStates.taskId} = ${tasks.id}
          AND ${taskStates.phase} <> 'closed' OFFSET 0)
      OFFSET 0
    ) live_owner ON true
    OFFSET 0
  ) ci_owner`;
  const taskId = sql<string>`ci_owner.task_id`;
  return db
    .selectDistinct({ taskId })
    .from(forgeCiHeadStates)
    .crossJoinLateral(owners)
    .where(inArray(forgeCiHeadStates.id, [...headIds]))
    .orderBy(asc(taskId));
}

/** {@link ciHandoffTaskIds} for many heads by id, in one statement; sorted and distinct. */
export async function ciHandoffTaskIdsForHeads(
  db: AppDbOrTx,
  headIds: readonly string[],
): Promise<string[]> {
  if (headIds.length === 0) return [];
  const rows = await ciHandoffTaskIdsForHeadsQuery(db, headIds);
  return rows.map((row) => row.taskId);
}

/** Tasks whose handoff reads the head that admitted this delivery. */
export async function ciHandoffTaskIdsForDelivery(
  db: AppDbOrTx,
  deliveryId: string,
): Promise<string[]> {
  const heads = await db
    .select({
      accountId: forgeCiHeadStates.accountId,
      provider: forgeCiHeadStates.provider,
      host: forgeCiHeadStates.host,
      forgeRepoId: forgeCiHeadStates.forgeRepoId,
      headSha: forgeCiHeadStates.headSha,
    })
    .from(forgeCiHeadStates)
    .where(
      and(
        isNotNull(forgeCiHeadStates.outcomeDeliveryId),
        eq(forgeCiHeadStates.outcomeDeliveryId, deliveryId),
      ),
    );
  const taskIds = new Set<string>();
  for (const head of heads) for (const id of await ciHandoffTaskIds(db, head)) taskIds.add(id);
  return [...taskIds].sort();
}

/**
 * A settled delivery ends its head's `sending` stage. Declared inside the
 * settling transaction, so an owner delivery's own frame absorbs it and a
 * refusal or no-loop settlement still publishes after commit.
 */
export async function declareCiHandoffSettled(tx: Tx, deliveryId: string): Promise<void> {
  for (const taskId of await ciHandoffTaskIdsForDelivery(tx, deliveryId))
    await declareTaskEntitySources(tx, taskId, ["integration_inbox_deliveries"]);
}

/**
 * The webhook core stages each task's frame before its head demand is merged,
 * so that frame would show the red badge without the `preparing` handoff.
 * Re-read the tasks the cores staged in this transaction on their own pending
 * cursor: the capture replaces the staged install instead of adding a version,
 * so the one published frame carries the badge and the handoff together.
 */
export async function recaptureCiHeadTasks(
  tx: Tx,
  head: CiHandoffHead,
  db: AppDb = getDb(),
): Promise<void> {
  const staged = (await ciHandoffTaskIds(tx, head)).filter(
    (taskId) => latestTaskCardCursor(tx, taskId) !== undefined,
  );
  if (!staged.length) return;
  await productionTaskEntityMutationBoundary(db).captureCommittedBatchInTransaction(
    tx,
    staged.map((taskId) => ({ taskId, sources: ["forge_ci_head_states"] as const })),
  );
}
