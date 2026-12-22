import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { artifacts, events } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

type Db = AppDb | Tx;

interface CoordinatorBranch {
  taskId: string;
  agentId: number;
  branch: string;
}

/**
 * The coordinator's newest `CommitDetected` lifecycle fact naming `branch`.
 *
 * A fast-forward onto a worker's head W emits `CommitDetected(W)` from the
 * coordinator's monitor, but the artifact insert dedupes per (task, sha), so
 * the worker's row is the only `commit` artifact for W until the reconcile
 * inserts the coordinator's. The lifecycle event is journaled on every path of
 * that handler, so it is the coordinator's own record that its branch carries
 * W.
 *
 * `payload.branch` is the branch the commit landed on, and it is a WHERE
 * clause: a commit on a detour branch moves the assigned ref not at all.
 * A preclassified-obsolete fact (`streamObsoleteReason`) is not evidence.
 */
export async function latestCoordinatorCommitObservation(
  db: Db,
  input: CoordinatorBranch,
): Promise<{ headSha: string; createdAt: Date; eventId: string } | null> {
  const [row] = await db
    .select({
      headSha: sql<string | null>`${events.payload}->>'sha'`,
      createdAt: events.createdAt,
      eventId: events.id,
    })
    .from(events)
    .where(
      and(
        eq(events.taskId, input.taskId),
        eq(events.agentId, input.agentId),
        eq(events.eventType, "CommitDetected"),
        sql`${events.payload}->>'branch' = ${input.branch}`,
        sql`${events.payload}->>'streamObsoleteReason' IS NULL`,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(1);
  return row?.headSha
    ? { headSha: row.headSha.toLowerCase(), createdAt: row.createdAt, eventId: row.eventId }
    : null;
}

/**
 * Whether the coordinator has committed anything on `branch`: any coordinator
 * `commit` artifact there, withdrawn rows included, or a coordinator
 * `CommitDetected` fact naming it.
 *
 * The one predicate behind the repository freeze, publication arming, the
 * publication owner gate and the unsubmitted-Result reminder. Withdrawn rows
 * count because a rebase that withdrew every row still leaves commits on the
 * branch; the freeze then takes its head from the branch journal, and the
 * publication gates must accept the same submission.
 */
export async function hasCoordinatorCommitEvidence(
  db: Db,
  input: CoordinatorBranch,
): Promise<boolean> {
  const [row] = await db
    .select(coordinatorCommitEvidenceSelection(db, input))
    .from(sql`(select 1) as evidence`);
  return row?.artifact === true || row?.observed === true;
}

export function coordinatorCommitEvidenceSelection(db: Db, input: CoordinatorBranch) {
  return {
    artifact: sql<boolean>`exists (${db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(
        and(
          eq(artifacts.taskId, input.taskId),
          eq(artifacts.agentId, input.agentId),
          eq(artifacts.type, "commit"),
          sql`${artifacts.refData}->>'branch' = ${input.branch}`,
        ),
      )})`,
    observed: sql<boolean>`coalesce((select nullif(${events.payload}->>'sha', '') is not null
      from ${events} where ${events.taskId} = ${input.taskId}
        and ${events.agentId} = ${input.agentId} and ${events.eventType} = 'CommitDetected'
        and ${events.payload}->>'branch' = ${input.branch}
        and ${events.payload}->>'streamObsoleteReason' is null
      order by ${events.createdAt} desc, ${events.id} desc limit 1), false)`,
  };
}
