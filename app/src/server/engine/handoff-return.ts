import { LINKED_CHILD_UNAVAILABLE } from "./linked-child-content";
import { productionTaskEntityMutationBoundary } from "./user-signals";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { survivingResultReviewActorWhere } from "@/server/db/result-review-actor-deletion";
import { registerRetentionAggregateEvidence } from "./retention/aggregate-authority";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { settleHardDelete, type HardDeleteSettlement } from "./hard-delete";
import { armTaskNotice } from "@/server/integrations/outbound/lifecycle";
import { withHandoffProjectLabelWrite } from "./handoff-reference-history";
import { reopenCompletedTaskForAgent, reopenConversationalTaskForAgent } from "./review";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { ChildAdmission } from "./child-admissions";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  pendingAgentInputs,
  projects,
  projectLinks,
  resultReviews,
  taskHandoffs,
  taskChildAdmissions,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { agentInputCapability } from "./agent-input-capability";
import { loadHandoffResult } from "./handoff-result";
import { hasConversationRetention } from "@/lib/task-policy";
import { formatTaskRef } from "@/lib/unc-ref";
import {
  authorizeRecordedHandoff,
  HandoffRefusal,
  lockRecordedHandoffAuthority,
} from "./handoff-authority";
import { EmittedSystemInputs, insertPendingAgentInput } from "./pending-input-insert";
import { insertTaskEventRowIfAbsent } from "./events";
import { buildSystemInputPayload } from "./system-input-payload";
import { freezeDocumentAwareInput } from "./document-manifest";
import { reserveRevivedTargetInputInTransaction } from "./delivery";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "./pending-input-outbox";
import {
  unsettledHandoffReturn,
  HANDOFF_RETURN_NOTIFICATION_PREFIX,
} from "./handoff-return-inputs";
import { getCoordinatorAgentForTask } from "./coordinator";
import { HandoffReturnDeferred, validateHandoffReturnEvidence } from "./handoff-return-evidence";
import type { AuthenticatedHandoffReturn } from "./handoff-return-contract";
import type { IntegrationReopenOptions } from "@/server/integrations/routing/reopen-contract";
import { FOLLOWUP_REMOVAL_WAIT_CODE } from "./agent-data-removal-state";
import { lockedFollowupRemovalRetryAt } from "./agent-data-removal";

type Handoff = typeof taskHandoffs.$inferSelect;
const RETURN_REPAIR_MS = 30_000;

export async function handoffTargetSlug(tx: Tx, row: Handoff) {
  const [project] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(and(eq(projects.id, row.targetProjectIdentity), eq(projects.accountId, row.accountId)));
  // A tombstone keeps its historical label, never an authoritative live reference.
  return project?.slug ?? row.targetProjectSlug;
}
export async function handoffReturnText(tx: Tx, row: Handoff) {
  return `Development task ${formatTaskRef(await handoffTargetSlug(tx, row), row.targetNumber)}: ${row.targetTitle}\n${row.terminalStatus ?? "completed"}\n${row.terminalResult?.summary ?? "No Result was submitted."}`
    .slice(0, 24_000)
    .replace(/[\uD800-\uDBFF]$/u, "");
}

export function handoffExemptedText(returnText: string, reason: string): string {
  return `${returnText}\nCoordinator delivery exempted: ${reason.replaceAll("_", " ")}`;
}

export function handoffWithheldText(reason: string) {
  if (reason === "target_deleted") return "Result withheld: target deleted";
  return reason === "project_link_removed"
    ? "Result withheld: project link removed"
    : "Result withheld: execution principal is no longer authorized";
}

async function transcript(
  tx: Tx,
  row: Handoff,
  text: string,
  emitted: EmittedSystemInputs | undefined,
  suffix: string,
) {
  if (!row.sourceTaskId) return null;
  const recorded = await insertTaskEventRowIfAbsent(tx, {
    taskId: row.sourceTaskId,
    eventType: "SystemInput",
    source: "system",
    agentId: null,
    publication: emitted ? "caller" : undefined,
    dedupeKey: `${row.id}:return:${suffix}`,
    payload: buildSystemInputPayload({ kind: "task_notice", text, body: text }),
  });
  if (recorded.inserted) emitted?.add(recorded.row);
  if (recorded.row) return recorded.row.id;
  const [existing] = await tx
    .select({ id: events.id })
    .from(events)
    .where(
      and(eq(events.taskId, row.sourceTaskId), eq(events.dedupeKey, `${row.id}:return:${suffix}`)),
    );
  if (!existing) throw new Error("handoff transcript missing after dedupe");
  return existing.id;
}

/** Terminal sources keep their return record; no lifecycle reopen or coordinator wake is authorized. */
export async function exemptHandoffReturn(
  tx: Tx,
  row: Handoff,
  reason: string,
  emitted: EmittedSystemInputs | undefined,
  withheld = false,
) {
  if (row.returnState === "consumed" || row.returnState === "exempted") {
    await tx
      .update(taskHandoffs)
      .set({ coordinatorNextAttemptAt: null })
      .where(
        and(
          eq(taskHandoffs.id, row.id),
          inArray(taskHandoffs.returnState, ["consumed", "exempted"]),
        ),
      );
    // A settled return still owes the source transcript its withheld notice,
    // unless this same exemption already recorded it.
    if (withheld && row.coordinatorExemption !== reason)
      await transcript(tx, row, handoffWithheldText(reason), emitted, `withheld:${reason}`);
    return;
  }
  if (row.pendingInputId) {
    const [pending] = await tx
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, row.pendingInputId));
    if (pending)
      await terminallyRemovePendingInput(tx, {
        identity: pendingInputTerminalRemovalIdentity(pending),
        reason: "dropped",
        cause: "refused",
      });
    else if (row.returnState === "enqueued")
      await tx
        .update(taskHandoffs)
        .set({
          returnState: "removed_before_consumption",
          removedAt: new Date(),
          removalReason: reason,
          coordinatorNextAttemptAt: new Date(),
        })
        .where(and(eq(taskHandoffs.id, row.id), eq(taskHandoffs.returnState, "enqueued")));
  }
  const entry = await transcript(
    tx,
    row,
    withheld
      ? handoffWithheldText(reason)
      : handoffExemptedText(await handoffReturnText(tx, row), reason),
    emitted,
    `exempt:${reason}`,
  );
  await tx
    .update(taskHandoffs)
    .set({
      returnState: "exempted",
      coordinatorExemption: reason,
      ...(reason === "target_deleted" ? { noticeDueAt: new Date() } : {}),
      coordinatorClaimToken: null,
      coordinatorClaimUntil: null,
      coordinatorNextAttemptAt: null,
      ...(entry && !row.returnTranscriptEventId ? { returnTranscriptEventId: entry } : {}),
    })
    .where(eq(taskHandoffs.id, row.id));
  if (reason === "source_closed_again_before_consumption" && row.sourceTaskId)
    await armTaskNotice(tx, {
      taskId: row.sourceTaskId,
      originLogicalKey: row.originLogicalKey,
      transitionId: `${row.id}:source-closed-again`,
      notice: {
        kind: "handoff_source_closed_again",
        data: { handoffId: row.id, phase: "terminal" },
      },
    });
}

/** The caller holds each source task owner; removal and exemption commit before a late receipt. */
export async function settleOwnedHandoffReturns(
  tx: Tx,
  sourceTaskIds: string[],
  reason: "source_failed" | "project_link_removed" | "principal_ineligible" | "target_deleted",
  scope: {
    accountId?: string;
    targetProjectId?: string;
    targetTaskIds?: readonly string[];
    principalUserId?: string;
  } = {},
) {
  if (!sourceTaskIds.length) return;
  const rows = await tx
    .select()
    .from(taskHandoffs)
    .where(
      and(
        inArray(taskHandoffs.sourceTaskIdentity, sourceTaskIds),
        unsettledHandoffReturn(),
        reason === "source_failed"
          ? inArray(taskHandoffs.returnState, ["enqueued", "removed_before_consumption"])
          : undefined,
        scope.accountId ? eq(taskHandoffs.accountId, scope.accountId) : undefined,
        scope.targetProjectId
          ? eq(taskHandoffs.targetProjectIdentity, scope.targetProjectId)
          : undefined,
        scope.targetTaskIds
          ? inArray(taskHandoffs.targetTaskIdentity, [...scope.targetTaskIds])
          : undefined,
        scope.principalUserId ? eq(taskHandoffs.principalUserId, scope.principalUserId) : undefined,
      ),
    )
    .orderBy(taskHandoffs.id)
    .for("update");
  for (const row of rows)
    await exemptHandoffReturn(tx, row, reason, undefined, reason !== "source_failed");
}

/** Deletion takes link authority before its project graph and task owners.
 * Recheck after the project insert fence to include any newly committed edge.
 */
export async function prelockProjectHandoffDeletion(tx: Tx, projectId: string) {
  await tx
    .select({ id: projectLinks.id })
    .from(projectLinks)
    .where(
      or(eq(projectLinks.sourceProjectId, projectId), eq(projectLinks.targetProjectId, projectId)),
    )
    .orderBy(projectLinks.id)
    .for("update", { noWait: true });
}

type ChildAdmissionDeletionFact = Pick<
  ChildAdmission,
  "id" | "parentTaskId" | "childTaskId" | "parentTaskIdentity"
>;

/** Linked ownership ancestors precede descendants; unrelated owners retain parent-first priority. */
async function lockChildAdmissionDeletionTasks(
  tx: Tx,
  taskIds: readonly string[],
  admissions: readonly ChildAdmissionDeletionFact[],
): Promise<void> {
  const ids = [...new Set(taskIds)];
  if (!ids.length) return;
  const query = () =>
    tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.id, ids))
      .orderBy(...parentFirstTaskOrder);
  const rootIds = [
    ...new Set(
      admissions.filter((row) => row.parentTaskId !== null).map((row) => row.parentTaskIdentity),
    ),
  ];
  if (!rootIds.length) {
    await query().for(TASK_ROW_LOCK, { noWait: true });
    return;
  }
  const pending = await query();
  const ancestry = await tx.execute<{ taskId: string; path: string[] }>(sql`
    WITH RECURSIVE deletion_ancestors AS (
      SELECT ${tasks.id} AS "taskId", ${tasks.id} AS id, ${tasks.parentTaskId} AS parent_id,
             ARRAY[${tasks.id}]::text[] AS path
      FROM ${tasks} WHERE ${inArray(tasks.id, ids)}
      UNION ALL
      SELECT chain."taskId", parent.id, parent.parent_task_id, chain.path || parent.id
      FROM deletion_ancestors chain JOIN tasks parent ON parent.id = chain.parent_id
      WHERE NOT parent.id = ANY(chain.path)
    )
    SELECT "taskId", path FROM deletion_ancestors WHERE ${inArray(sql`id`, rootIds)}
  `);
  const ancestors = new Map<string, Set<string>>();
  for (const row of ancestry.rows) {
    const parents = ancestors.get(row.taskId) ?? new Set<string>();
    for (const id of row.path.slice(1)) parents.add(id);
    ancestors.set(row.taskId, parents);
  }
  while (pending.length) {
    const waiting = new Set(pending.map((row) => row.id));
    const index = pending.findIndex(
      (row) => ![...(ancestors.get(row.id) ?? [])].some((id) => waiting.has(id)),
    );
    if (index < 0) throw new Error("cyclic linked child deletion ownership");
    const [owner] = pending.splice(index, 1);
    if (!owner) throw new Error("deletion task owner missing");
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, owner.id))
      .for(TASK_ROW_LOCK, { noWait: true });
  }
}

/** Withdraw both legs of linked questions and every pending copy before deleting endpoints. */
async function settleDeletedChildAdmissions(
  tx: Tx,
  deletedTaskIds: readonly string[],
  admissions: readonly ChildAdmissionDeletionFact[],
): Promise<void> {
  if (!deletedTaskIds.length && !admissions.length) return;
  const matches = or(
    deletedTaskIds.length
      ? inArray(pendingAgentInputs.sourceChildTaskId, [...deletedTaskIds])
      : undefined,
    ...admissions.map(
      (row) =>
        sql`starts_with(${pendingAgentInputs.notificationId}, ${`child-admission:${row.id}:`})`,
    ),
  );
  const discovered = await tx
    .select({ taskId: pendingAgentInputs.taskId })
    .from(pendingAgentInputs)
    .where(matches);
  const owners = [
    ...admissions.flatMap((row) =>
      [row.parentTaskId, row.childTaskId].filter((id): id is string => id !== null),
    ),
    ...discovered.map((row) => row.taskId),
  ];
  await lockChildAdmissionDeletionTasks(tx, owners, admissions);
  const inputs = await tx
    .select()
    .from(pendingAgentInputs)
    .where(matches)
    .orderBy(pendingAgentInputs.id);
  if (inputs.some((row) => !owners.includes(row.taskId))) throw new LockContentionBusyError();
  for (const row of inputs)
    await terminallyRemovePendingInput(tx, {
      identity: pendingInputTerminalRemovalIdentity(row),
      reason: "dropped",
      cause: "refused",
    });

  const boundary = productionTaskEntityMutationBoundary();
  const endpoints = new Map<string, { parent: string[]; child: string[] }>();
  for (const admission of admissions) {
    for (const [id, side] of [
      [admission.parentTaskId, "parent"],
      [admission.childTaskId, "child"],
    ] as const) {
      if (!id) continue;
      let pair = endpoints.get(id);
      if (!pair) {
        pair = { parent: [], child: [] };
        endpoints.set(id, pair);
      }
      pair[side].push(admission.id);
    }
  }
  for (const [taskId, pair] of endpoints) {
    await boundary.mutateInTransaction(tx, taskId, async (ownerTx) => {
      for (const [admissionIds, resolution] of [
        [pair.parent, LINKED_CHILD_UNAVAILABLE],
        [pair.child, "cancelled: linked parent deleted"],
      ] as const) {
        if (!admissionIds.length) continue;
        await ownerTx
          .update(todos)
          .set({ completed: true, completedAt: new Date(), resolution })
          .where(
            and(
              eq(todos.taskId, taskId),
              inArray(todos.childAdmissionId, admissionIds),
              eq(todos.completed, false),
            ),
          );
      }
      return {
        value: undefined,
        sources: pair.parent.length ? ["todos", "artifacts", "result_items"] : ["todos"],
        committed: true,
      };
    });
  }
}

/** Deletion facts read with the authority prefix, unlocked. */
export interface TaskHandoffDeletionFacts {
  /** Admission facts of the admissions naming the deleted tasks as parent or child. */
  childAdmissions: ChildAdmissionDeletionFact[];
  /** Live source tasks of handoffs targeting the deleted tasks. */
  targetSourceTaskIds: string[];
  /** A pending input has a source-child FK to one of the deleted tasks. */
  hasSourceInputs: boolean;
  /** A surviving Result review refers to a deleting actor. */
  hasSurvivingReviewActors: boolean;
}

const NO_TASK_HANDOFF_DELETION_FACTS: TaskHandoffDeletionFacts = {
  childAdmissions: [],
  targetSourceTaskIds: [],
  hasSourceInputs: false,
  hasSurvivingReviewActors: false,
};

/**
 * Authority prefix for exact task deletion; acquire before project/Canvas/task owners.
 * Also returns the deletion facts that settlement consumes.
 */
export async function prelockTaskHandoffDeletion(
  tx: Tx,
  taskIds: readonly string[],
): Promise<TaskHandoffDeletionFacts> {
  if (!taskIds.length) return NO_TASK_HANDOFF_DELETION_FACTS;
  const none = sql<string | null>`NULL::text`;
  const empty = {
    source: none.as("source_project_identity"),
    target: none.as("target_project_identity"),
    targetSourceTaskId: none.as("target_source_task_id"),
    admissionId: none.as("admission_id"),
    parentTaskId: none.as("parent_task_id"),
    childTaskId: none.as("child_task_id"),
    parentTaskIdentity: none.as("parent_task_identity"),
    hasSourceInput: sql<boolean>`false`.as("has_source_input"),
    hasSurvivingReviewActor: sql<boolean>`false`.as("has_surviving_review_actor"),
  };
  // One snapshot and round trip; only the handoff branch contributes link authority.
  const rows = await tx
    .select({
      ...empty,
      source: sql<string | null>`${taskHandoffs.sourceProjectIdentity}`.as(
        "source_project_identity",
      ),
      target: sql<string | null>`${taskHandoffs.targetProjectIdentity}`.as(
        "target_project_identity",
      ),
      targetSourceTaskId: sql<
        string | null
      >`CASE WHEN ${inArray(taskHandoffs.targetTaskIdentity, [...taskIds])} THEN ${taskHandoffs.sourceTaskId} END`.as(
        "target_source_task_id",
      ),
    })
    .from(taskHandoffs)
    .where(
      or(
        inArray(taskHandoffs.targetTaskIdentity, [...taskIds]),
        inArray(taskHandoffs.sourceTaskIdentity, [...taskIds]),
      ),
    )
    .unionAll(
      tx
        .select({
          ...empty,
          admissionId: taskChildAdmissions.id,
          parentTaskId: taskChildAdmissions.parentTaskId,
          childTaskId: taskChildAdmissions.childTaskId,
          parentTaskIdentity: taskChildAdmissions.parentTaskIdentity,
        })
        .from(taskChildAdmissions)
        .where(
          or(
            inArray(taskChildAdmissions.childTaskIdentity, [...taskIds]),
            inArray(taskChildAdmissions.parentTaskIdentity, [...taskIds]),
          ),
        ),
    )
    .unionAll(
      tx
        .select({ ...empty, hasSourceInput: sql<boolean>`true`.as("has_source_input") })
        .from(pendingAgentInputs)
        .where(inArray(pendingAgentInputs.sourceChildTaskId, [...taskIds]))
        .limit(1),
    )
    .unionAll(
      tx
        .select({
          ...empty,
          hasSurvivingReviewActor: sql<boolean>`true`.as("has_surviving_review_actor"),
        })
        .from(resultReviews)
        .where(survivingResultReviewActorWhere(tx, { taskIds }))
        .limit(1),
    );
  const handoffs = rows.flatMap((row) =>
    row.source !== null && row.target !== null
      ? [{ source: row.source, target: row.target, targetSourceTaskId: row.targetSourceTaskId }]
      : [],
  );
  const facts: TaskHandoffDeletionFacts = {
    childAdmissions: rows.flatMap((row) =>
      row.admissionId !== null && row.parentTaskIdentity !== null
        ? [
            {
              id: row.admissionId,
              parentTaskId: row.parentTaskId,
              childTaskId: row.childTaskId,
              parentTaskIdentity: row.parentTaskIdentity,
            },
          ]
        : [],
    ),
    targetSourceTaskIds: [
      ...new Set(
        handoffs.flatMap((row) => (row.targetSourceTaskId ? [row.targetSourceTaskId] : [])),
      ),
    ].sort(),
    hasSourceInputs: rows.some((row) => row.hasSourceInput),
    hasSurvivingReviewActors: rows.some((row) => row.hasSurvivingReviewActor),
  };
  if (!handoffs.length) return facts;
  const links = await tx
    .select({
      id: projectLinks.id,
      accountId: projectLinks.accountId,
      sourceProjectId: projectLinks.sourceProjectId,
      targetProjectId: projectLinks.targetProjectId,
    })
    .from(projectLinks)
    .where(
      or(
        ...handoffs.map((row) =>
          and(
            eq(projectLinks.sourceProjectId, row.source),
            eq(projectLinks.targetProjectId, row.target),
          ),
        ),
      ),
    )
    .orderBy(projectLinks.id)
    .for("key share", { noWait: true });
  registerRetentionAggregateEvidence(tx, { links });
  return facts;
}

/** Before counters/cascade: source ownership fences exact receipt consumption and cancellation. */
async function settleDeletedTaskHandoffReturns(
  tx: Tx,
  taskIds: readonly string[],
  captureAuthority = true,
): Promise<TaskHandoffDeletionFacts | null> {
  if (!taskIds.length) return NO_TASK_HANDOFF_DELETION_FACTS;
  // Project deletion already holds its link UPDATE prefix and can cascade those rows.
  const prelocked = captureAuthority ? await prelockTaskHandoffDeletion(tx, taskIds) : null;
  const sourceTaskIds =
    prelocked?.targetSourceTaskIds ??
    [
      ...new Set(
        (
          await tx
            .select({ sourceTaskId: taskHandoffs.sourceTaskId })
            .from(taskHandoffs)
            .where(inArray(taskHandoffs.targetTaskIdentity, [...taskIds]))
        ).flatMap((row) => (row.sourceTaskId ? [row.sourceTaskId] : [])),
      ),
    ].sort();
  if (!sourceTaskIds.length) return prelocked;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(inArray(tasks.id, sourceTaskIds))
    .orderBy(...parentFirstTaskOrder)
    .for(TASK_ROW_LOCK, { noWait: true });
  await settleOwnedHandoffReturns(tx, sourceTaskIds, "target_deleted", { targetTaskIds: taskIds });
  return prelocked;
}

/** The provider guard runs even when no Handoff references the deleted tasks. */
export async function settleTaskHandoffDeletion(
  tx: Tx,
  taskIds: readonly string[],
): Promise<
  | Extract<HardDeleteSettlement, { status: "deferred" }>
  | { status: "ready"; hasSurvivingReviewActors: boolean }
> {
  const settled = await settleHardDelete(tx, { taskIds, projectIds: [] });
  if (settled.status === "deferred") return settled;
  // Re-read deletion facts under the task fence.
  const prelocked = await settleDeletedTaskHandoffReturns(tx, taskIds);
  if (prelocked && (prelocked.childAdmissions.length > 0 || prelocked.hasSourceInputs))
    await settleDeletedChildAdmissions(tx, taskIds, prelocked.childAdmissions);
  return {
    status: "ready",
    hasSurvivingReviewActors: prelocked?.hasSurvivingReviewActors ?? false,
  };
}

/** One guard for the complete scope, before any target tombstone or label sealing. */
export async function settleProjectHandoffDeletions(
  tx: Tx,
  accountId: string,
  projectIds: readonly string[],
  accountScope = false,
): Promise<HardDeleteSettlement> {
  const actual = projectIds.length
    ? await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.projectId, [...projectIds]))
    : [];
  const targets = projectIds.length
    ? await tx
        .select({ id: taskHandoffs.targetTaskIdentity })
        .from(taskHandoffs)
        .where(
          and(
            eq(taskHandoffs.accountId, accountId),
            inArray(taskHandoffs.targetProjectIdentity, [...projectIds]),
          ),
        )
    : [];
  const taskIds = [...new Set([...actual, ...targets].map((row) => row.id))].sort();
  const settled = await settleHardDelete(tx, {
    taskIds,
    projectIds,
    ...(accountScope ? { accountIds: [accountId] } : {}),
  });
  if (settled.status === "deferred") return settled;
  for (const projectId of [...new Set(projectIds)].sort())
    await prelockProjectHandoffDeletion(tx, projectId);
  await settleDeletedTaskHandoffReturns(tx, taskIds, false);
  const retainedChildAdmissions = projectIds.length
    ? await tx
        .select({
          id: taskChildAdmissions.id,
          parentTaskId: taskChildAdmissions.parentTaskId,
          childTaskId: taskChildAdmissions.childTaskId,
          parentTaskIdentity: taskChildAdmissions.parentTaskIdentity,
        })
        .from(taskChildAdmissions)
        .where(
          and(
            eq(taskChildAdmissions.accountId, accountId),
            or(
              inArray(taskChildAdmissions.targetProjectIdentity, [...projectIds]),
              inArray(taskChildAdmissions.sourceProjectIdentity, [...projectIds]),
            ),
          ),
        )
    : [];
  await settleDeletedChildAdmissions(
    tx,
    actual.map((row) => row.id),
    retainedChildAdmissions,
  );
  for (const projectId of [...new Set(projectIds)].sort())
    await withHandoffProjectLabelWrite(
      tx,
      projectId,
      null,
      () => Promise.resolve(true),
      (written) => written,
    );
  return settled;
}

/** Called inside deletion's pre-counter callback; inverse task edges retry, never wait. */
export async function settleProjectHandoffDeletion(tx: Tx, accountId: string, projectId: string) {
  return settleProjectHandoffDeletions(tx, accountId, [projectId]);
}

export function handoffRefusalExemption(error: HandoffRefusal) {
  return error.code === "project_link_removed" ||
    error.code === "source_access_revoked" ||
    error.code === "target_deleted"
    ? error.code
    : error.code === "source_unavailable"
      ? "source_deleted"
      : "principal_ineligible";
}

/** Called only with source task serialization and a current dispatch claim. */
async function enqueueReturn(
  tx: Tx,
  row: Handoff,
  owner: {
    agent: typeof agents.$inferSelect;
    emitted: EmittedSystemInputs;
    reopening: boolean;
    reopenedEventId?: string;
  },
) {
  await authorizeRecordedHandoff(tx, row);
  const text = await handoffReturnText(tx, row);
  const frozen = await freezeDocumentAwareInput(tx, {
    taskId: row.sourceTaskIdentity,
    agentId: owner.agent.id,
    agentWireName: owner.agent.wireName,
    payload: text,
  });
  // The transcript records the frozen payload, attached documents included.
  const eventId =
    row.returnTranscriptEventId ??
    (await transcript(tx, row, frozen.payload, owner.emitted, "result"));
  if (!eventId) throw new HandoffReturnDeferred("source_deleted");
  const pendingId = ulid();
  const values = {
    id: pendingId,
    taskId: row.sourceTaskIdentity,
    targetAgentId: owner.agent.id,
    payload: frozen.payload,
    documentManifest: frozen.documentManifest,
    notificationId: `${HANDOFF_RETURN_NOTIFICATION_PREFIX}${row.id}`,
    refId: row.id,
    kind: "handoff_return_notice" as const,
  };
  if (owner.reopening) {
    // The lifecycle writer owns the still-closed projection and its forthcoming wake.
    await insertPendingAgentInput(tx, values, { coveredByEventId: eventId });
  } else {
    await reserveRevivedTargetInputInTransaction(
      tx,
      {
        taskId: values.taskId,
        targetAgentId: values.targetAgentId,
        pendingInputId: pendingId,
        payload: values.payload,
        documentManifest: values.documentManifest,
        notificationId: values.notificationId,
        refId: values.refId,
        kind: "handoff_return_notice",
        interruptAfterInput: false,
      },
      { coveredByEventId: eventId },
    );
  }
  await tx
    .update(taskHandoffs)
    .set({
      returnState: "enqueued",
      pendingInputId: pendingId,
      deliveryAttemptId: null,
      returnTranscriptEventId: eventId,
      ...(owner.reopenedEventId
        ? { reopenEventId: owner.reopenedEventId, reopenOwnerAgentId: owner.agent.id }
        : {}),
      coordinatorNextAttemptAt: new Date(Date.now() + RETURN_REPAIR_MS),
      coordinatorClaimToken: null,
      coordinatorClaimUntil: null,
      coordinatorLastError: null,
    })
    .where(eq(taskHandoffs.id, row.id));
}

async function claimReturn(db: AppDb, id: string) {
  const token = randomUUID();
  const [row] = await db
    .update(taskHandoffs)
    .set({
      coordinatorClaimToken: token,
      coordinatorClaimUntil: new Date(Date.now() + 120_000),
      coordinatorAttempts: sql`${taskHandoffs.coordinatorAttempts} + 1`,
    })
    .where(
      and(
        eq(taskHandoffs.id, id),
        inArray(taskHandoffs.returnState, ["admitted", "enqueued", "removed_before_consumption"]),
        or(
          isNull(taskHandoffs.coordinatorClaimUntil),
          sql`${taskHandoffs.coordinatorClaimUntil} <= clock_timestamp()`,
        ),
      ),
    )
    .returning();
  return row;
}

/** One coordinator return attempt. Transport is drained by the canonical pending-input outbox. */
export async function dispatchHandoffReturn(db: AppDb, id: string): Promise<void> {
  const claimed = await claimReturn(db, id);
  if (!claimed?.coordinatorClaimToken || !claimed.terminalTransitionId) return;
  const evidence: AuthenticatedHandoffReturn = {
    handoffId: id,
    claimToken: claimed.coordinatorClaimToken,
    terminalTransitionId: claimed.terminalTransitionId,
    resultAttemptId: claimed.terminalResult?.attemptId ?? null,
  };
  const emitted = new EmittedSystemInputs();
  try {
    const reopen = await db.transaction(async (tx) => {
      let refused: HandoffRefusal | undefined;
      try {
        await lockRecordedHandoffAuthority(tx, claimed);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
        refused = error;
      }
      const [source] = await tx
        .select()
        .from(tasks)
        .where(eq(tasks.id, claimed.sourceTaskIdentity))
        .for(TASK_ROW_LOCK);
      const [state] = await tx
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, claimed.sourceTaskIdentity))
        .for("update");
      const [row] = await tx
        .select()
        .from(taskHandoffs)
        .where(
          and(eq(taskHandoffs.id, id), eq(taskHandoffs.coordinatorClaimToken, evidence.claimToken)),
        )
        .for("update");
      if (!row || row.returnState === "consumed" || row.returnState === "exempted") return null;
      if (!source || !state) {
        await exemptHandoffReturn(tx, row, "source_deleted", emitted);
        return null;
      }
      if (!refused) {
        try {
          await authorizeRecordedHandoff(tx, row);
        } catch (error) {
          if (!(error instanceof HandoffRefusal)) throw error;
          refused = error;
        }
      }
      if (refused) {
        await exemptHandoffReturn(tx, row, handoffRefusalExemption(refused), emitted, true);
        return null;
      }
      if (row.returnState === "admitted" && !row.returnTranscriptEventId) {
        const outcome = await loadHandoffResult(tx, row);
        if (outcome.waiting) {
          await tx
            .update(taskHandoffs)
            .set({
              coordinatorClaimToken: null,
              coordinatorClaimUntil: null,
              coordinatorNextAttemptAt: new Date(Date.now() + RETURN_REPAIR_MS),
              coordinatorLastError: "merge_reconcile_pending",
            })
            .where(eq(taskHandoffs.id, id));
          return null;
        }
        await tx
          .update(taskHandoffs)
          .set({ terminalResult: outcome.result })
          .where(eq(taskHandoffs.id, id));
        row.terminalResult = outcome.result;
        evidence.resultAttemptId = outcome.result?.attemptId ?? null;
      }
      if (state.phase === "closed" && state.outcome !== "success") {
        await exemptHandoffReturn(
          tx,
          row,
          state.outcome === "error" ? "source_failed" : "source_cancelled",
          emitted,
        );
        return null;
      }
      const [pending] = row.pendingInputId
        ? await tx
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, row.pendingInputId))
        : [];
      if (pending && state.phase !== "closed") {
        await tx
          .update(taskHandoffs)
          .set({
            coordinatorClaimToken: null,
            coordinatorClaimUntil: null,
            coordinatorNextAttemptAt: new Date(Date.now() + RETURN_REPAIR_MS),
          })
          .where(eq(taskHandoffs.id, id));
        return null;
      }
      if (pending)
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(pending),
          reason: "task_terminal",
        });
      if (state.phase === "closed" && row.reopenEventId) {
        await exemptHandoffReturn(tx, row, "source_closed_again_before_consumption", emitted);
        return null;
      }
      if (row.returnState === "enqueued" && !pending)
        await tx
          .update(taskHandoffs)
          .set({
            returnState: "removed_before_consumption",
            removedAt: new Date(),
            removalReason: "pending_input_missing",
            coordinatorNextAttemptAt: new Date(),
          })
          .where(and(eq(taskHandoffs.id, id), eq(taskHandoffs.returnState, "enqueued")));
      if (row.returnState === "enqueued" || row.returnState === "removed_before_consumption") {
        await tx
          .update(taskHandoffs)
          .set({
            returnState: "admitted",
            coordinatorClaimToken: evidence.claimToken,
            coordinatorClaimUntil: claimed.coordinatorClaimUntil,
          })
          .where(eq(taskHandoffs.id, id));
      }
      const agent = await getCoordinatorAgentForTask(tx, source.id);
      if (!agent) {
        await exemptHandoffReturn(tx, row, "coordinator_deleted", emitted);
        return null;
      }
      if (state.phase === "closed") return { task: source, agent };
      if (agentInputCapability(agent, null).capability === "drop") {
        await exemptHandoffReturn(tx, row, "coordinator_stopped", emitted);
        return null;
      }
      await enqueueReturn(tx, row, { agent, emitted, reopening: false });
      return null;
    });
    await emitted.publish(db);
    if (!reopen) return;
    const options: IntegrationReopenOptions & { source: "system"; userId: string } = {
      source: "system",
      userId: claimed.principalUserId,
      authenticatedHandoffReturn: evidence,
      integrationSettlement: async (tx, owner) => {
        const row = await validateHandoffReturnEvidence(
          tx,
          claimed.sourceTaskIdentity,
          evidence,
          !owner.reopening,
        );
        await enqueueReturn(tx, row, owner);
      },
    };
    const result = hasConversationRetention(reopen.task)
      ? await reopenConversationalTaskForAgent(db, reopen.task.id, reopen.agent, options)
      : await reopenCompletedTaskForAgent(db, reopen.task.id, reopen.agent, options);
    if ("removalWait" in result && result.removalWait) {
      await db.transaction(async (tx) => {
        const next = await lockedFollowupRemovalRetryAt(tx, reopen.task.id, true);
        await tx
          .update(taskHandoffs)
          .set({
            coordinatorClaimToken: null,
            coordinatorClaimUntil: null,
            coordinatorAttempts: sql`greatest(0, ${taskHandoffs.coordinatorAttempts} - 1)`,
            coordinatorLastError: FOLLOWUP_REMOVAL_WAIT_CODE,
            coordinatorNextAttemptAt: next,
          })
          .where(
            and(
              eq(taskHandoffs.id, evidence.handoffId),
              eq(taskHandoffs.coordinatorClaimToken, evidence.claimToken),
            ),
          );
      });
      return;
    }
    // A successful callback consumes the claim. Cleanup/runtime deferral retains the obligation.
    await deferReturn(db, evidence, "reopen_deferred");
  } catch (error) {
    if (error instanceof HandoffRefusal) {
      // Revocation can win after the initial transaction and before canonical reopen admission.
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, claimed.sourceTaskIdentity))
          .for(TASK_ROW_LOCK);
        const [row] = await tx
          .select()
          .from(taskHandoffs)
          .where(
            and(
              eq(taskHandoffs.id, id),
              eq(taskHandoffs.coordinatorClaimToken, evidence.claimToken),
            ),
          )
          .for("update");
        if (row) await exemptHandoffReturn(tx, row, handoffRefusalExemption(error), emitted, true);
      });
      await emitted.publish(db);
    } else
      await deferReturn(
        db,
        evidence,
        error instanceof Error ? error.message : "handoff_return_failed",
      );
  }
}

async function deferReturn(db: AppDb, evidence: AuthenticatedHandoffReturn, reason: string) {
  await db
    .update(taskHandoffs)
    .set({
      coordinatorClaimToken: null,
      coordinatorClaimUntil: null,
      coordinatorLastError: reason.slice(0, 1000),
      coordinatorNextAttemptAt: new Date(Date.now() + RETURN_REPAIR_MS),
    })
    .where(
      and(
        eq(taskHandoffs.id, evidence.handoffId),
        eq(taskHandoffs.coordinatorClaimToken, evidence.claimToken),
      ),
    );
}
