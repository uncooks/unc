import { currentRequests } from "@/server/integrations/forge/current-requests";
import { liveRequestOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { artifactCiHostSql } from "@/server/engine/results/pinned-pr-key";
import { isDeepStrictEqual } from "node:util";
import { lockTaskBatch, taskNotClosedSql } from "@/server/task-state/task-batch-locks";
import { recomputeTaskEntityFieldsBatch } from "@/server/task-state/entity-recompute";
import { CI_KEY } from "./machine-inbox";
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import {
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  artifacts,
  forgeCiHeadStates,
  projects,
  tasks,
  taskStates,
} from "@/server/db/schema";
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
 * Open tasks reading this head through a PR artifact or live GitLab
 * designation, scoped to the immutable request on native dispatch. The
 * match is the entity derivation's own join, so these are exactly the tasks a
 * head or delivery change can repaint.
 */
export async function ciHandoffTaskIds(
  db: AppDbOrTx,
  head: CiHandoffHead,
  exact?: { mr: string | null; requestId: string | null },
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ taskId: tasks.id })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, head.accountId),
        exact
          ? sql`${artifacts.prNumber}::text=${exact.mr} and ${artifacts.refData}->>'providerId'=${exact.requestId}`
          : undefined,
        sql`${artifacts.type} = 'pr'`,
        ne(taskStates.phase, "closed"),
        sql`${artifacts.refData}->'repository'->>'provider' = ${head.provider}`,
        sql`${artifactCiHostSql(sql`artifacts`)} = ${head.host}`,
        sql`${artifacts.refData}->'repository'->>'forgeRepoId' = ${head.forgeRepoId}`,
        sql`lower(${artifacts.refData}->>'headSha') = ${head.headSha.toLowerCase()}`,
      ),
    )
    .orderBy(asc(tasks.id));
  const ids = new Set(rows.map((row) => row.taskId));
  if (head.provider === "gitlab" && (!exact || exact.requestId))
    for (const id of await linkedTaskIds(db, head, exact)) ids.add(id);
  return [...ids].sort();
}

async function linkedTaskIds(
  db: AppDbOrTx,
  head: CiHandoffHead,
  exact?: { mr: string | null; requestId: string | null },
) {
  const linked = await db.execute<{ task_id: string }>(sql`
      SELECT DISTINCT i.task_id FROM ${currentRequests({ head })} i
      JOIN project_git_remotes r ON r.id=i.payload->>'remoteId'
      WHERE i.connection_key='forge_machine:request:v1' AND i.account_id=${head.accountId} AND i.provider=${head.provider}
        AND split_part(r.origin,'://',2)=${head.host} AND r.forge_repo_id=${head.forgeRepoId}
        AND i.payload->>'sha'=${head.headSha.toLowerCase()}
        AND i.payload->>'designationId' IS NOT NULL
        ${exact ? sql`AND i.payload->>'number'=${exact.mr} AND i.payload->>'requestId'=${exact.requestId}` : sql``}
        AND ${liveRequestOwnerSql(sql`i`)}`);
  return linked.rows.map((r) => r.task_id);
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
        AND ${artifactCiHostSql(sql`artifacts`)} = ${forgeCiHeadStates.host}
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
  const [exact] = await db
    .select({
      accountId: inbox.accountId,
      head: sql<string>`${inbox.accessTarget}#>>'{frozen,head}'`,
      mr: sql<string | null>`${inbox.accessTarget}#>>'{frozen,mr}'`,
      requestId: sql<string | null>`${inbox.accessTarget}#>>'{frozen,requestId}'`,
    })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(work.id, deliveryId),
        eq(inbox.connectionKey, CI_KEY),
        eq(inbox.provider, "gitlab"),
        sql`${inbox.accessTarget}#>>'{frozen,mr}' is not null`,
      ),
    );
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
      exact
        ? and(
            eq(forgeCiHeadStates.accountId, exact.accountId),
            eq(forgeCiHeadStates.provider, "gitlab"),
            eq(forgeCiHeadStates.id, exact.head),
          )
        : and(
            isNotNull(forgeCiHeadStates.outcomeDeliveryId),
            eq(forgeCiHeadStates.outcomeDeliveryId, deliveryId),
          ),
    );
  const taskIds = new Set<string>();
  for (const head of heads)
    for (const id of await ciHandoffTaskIds(db, head, exact)) taskIds.add(id);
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

/** Projection readers need no provider credential. Hold their task prefix before
 * the head lock; only changed projections consume a cursor on this commit. */
export async function lockPinnedCiProjection(
  tx: Tx,
  heads: CiHandoffHead[],
  exact?: { mr: string; requestId: string | null },
) {
  const ids = new Set<string>();
  for (const head of heads) {
    for (const id of await ciHandoffTaskIds(tx, head, exact)) ids.add(id);
    if (head.provider === "github") for (const id of await linkedTaskIds(tx, head)) ids.add(id);
  }
  const live = ids.size
    ? await tx
        .select({ id: tasks.id })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(
          and(
            inArray(tasks.id, [...ids]),
            taskNotClosedSql(),
            sql`${projects.canvasDeletionStartedAt} is null`,
          ),
        )
        .orderBy(projects.id)
        .for("share", { of: projects, noWait: true })
    : [];
  const locked = await lockTaskBatch(
    tx,
    live.map((t) => t.id),
    { noWait: true, excludeClosed: true },
  );
  const read = () =>
    recomputeTaskEntityFieldsBatch(
      tx,
      locked.map(({ id: taskId }) => ({
        taskId,
        selection: {
          entityFields: ["ciOutcomeHandoff", "reviewChecksPending", "ciReportDueBy"],
          internalFields: [],
        },
      })),
    );
  const before = await read();
  return async (
    source: "forge_ci_head_states" | "integration_inbox_deliveries" = "forge_ci_head_states",
  ) => {
    const after = await read();
    const changed = locked.filter(
      ({ id }) => !isDeepStrictEqual(before.get(id)?.entity, after.get(id)?.entity),
    );
    const boundary = productionTaskEntityMutationBoundary();
    const targets = changed.map(({ id: taskId }) => ({
      taskId,
      sources: [source],
      committed: true,
    }));
    const staged = targets.filter((t) => latestTaskCardCursor(tx, t.taskId) !== undefined);
    const fresh = targets.filter((t) => latestTaskCardCursor(tx, t.taskId) === undefined);
    if (fresh.length)
      await boundary.mutateBatchInTransaction(
        tx,
        fresh.map((t) => t.taskId),
        () => Promise.resolve({ value: null, targets: fresh }),
      );
    if (staged.length) await boundary.captureCommittedBatchInTransaction(tx, staged);
  };
}
