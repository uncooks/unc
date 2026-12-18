import {
  applyParentAgentTaskRefsInTransaction,
  parentAgentTaskCitationsChanged,
  validateParentAgentTaskRefsInTransaction,
  publishParentAgentDocumentGrants,
  type ParentAgentDocumentGrants,
  type ParentAgentTaskRefAdmission,
  type PreparedParentAgentTaskRefs,
} from "@/server/engine/parent-agent-document-refs";
import { getTransactionParent } from "@/server/db/transaction-scope";
import { loadChildAdmission } from "./child-admissions";
import { HandoffRefusal } from "./handoff-authority";
import { childAdmissionMarker } from "./handoff-event";
import { prelockCollabParentAcceptance } from "./results/collab-parent-authority";
import {
  authorizeCollabParentCommand,
  type CollabParentAcceptance,
} from "./results/parent-acceptance";
import { loadChildRouting } from "@/server/engine/child-routing";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  events,
  findingDecisions,
  projects,
  taskStates,
  tasks,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { McpToolError, requestPendingInputDrain } from "@/server/engine/delivery";
import { ensureAgentRunningForPendingInput } from "@/server/engine/dormancy-wake";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import {
  lockFindingOwnerDecisionInputs,
  withdrawFindingOwnerNotifications,
} from "@/server/engine/finding-owner-notifications";
import { decideFinding, ownerAnswerText } from "@/server/engine/findings";
import { lockGoalChildParentRows } from "@/server/engine/goal-child-locks";
import { formatFindingDecisionNotice } from "@/server/engine/messages/notices";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { publishPostCommitTaskMutation } from "@/server/engine/user-signals";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";
import { formatTaskRef } from "@/lib/unc-ref";

async function readParentTaskRef(tx: Tx, taskId: string): Promise<string> {
  const [row] = await tx
    .select({ number: tasks.number, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!row) throw new McpToolError("parent task not found");
  return formatTaskRef(row.projectSlug, row.number);
}

/** Match the normalized decision text consumed by the secondary citation check. */
export function findingDecisionMarkdown(answer?: string, comment?: string): string {
  return [comment?.trim(), answer?.trim()].filter(Boolean).join("\n\n");
}

export interface GoalieFindingDecisionInput {
  beforeTaskLock?: (tx: Tx) => Promise<void>;
  parentAuthority?: CollabParentAcceptance;
  goalTaskId: string;
  goalieAgentId: number;
  findingId: string;
  decision: "answer" | "reject";
  /** For `answer`: option N (1-based) of the escalation, or `answer` text. */
  option?: number;
  answer?: string;
  /** A note on an answer, or the reason for a rejection. */
  comment?: string;
  commandId: string;
  prepareParentTaskRefs?: (tx: Tx) => Promise<PreparedParentAgentTaskRefs | undefined>;
}

/**
 * The goal child that answers for a finding now: the replacement child its
 * lineage is carried to, else the task that owns the validation.
 */
async function liveRecipientTaskId(
  tx: Tx,
  finding: { lineageRootFindingId: string; owningTaskId: string },
  lock: boolean,
): Promise<string> {
  const query = tx
    .select({ carriedToTaskId: validationFindings.carriedToTaskId })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.lineageRootFindingId, finding.lineageRootFindingId),
        eq(validationFindings.status, "open"),
      ),
    )
    .orderBy(asc(validationFindings.id));
  const members = lock ? await query.for("update") : await query;
  return (
    members.find((member) => member.carriedToTaskId !== null)?.carriedToTaskId ??
    finding.owningTaskId
  );
}

/** Read-only: the child that answers for a finding now. */
export async function findFindingRecipient(
  db: AppDb | Tx,
  findingId: string,
): Promise<{ taskId: string; projectId: string } | null> {
  const [finding] = await db
    .select({
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      owningTaskId: validations.taskId,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!finding) return null;
  const recipientTaskId = await liveRecipientTaskId(db as Tx, finding, false);
  const [recipient] = await db
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, recipientTaskId))
    .limit(1);
  return recipient ? { taskId: recipientTaskId, projectId: recipient.projectId } : null;
}

interface CollabFindingPrefix {
  owningTaskId: string;
  recipientTaskId: string;
  recipientAuthority: CollabParentAcceptance;
}
const collabFindingPrefixes = new WeakMap<Tx, Map<string, CollabFindingPrefix>>();

/** Both the retained source and live carry recipient must remain accessible. */
export async function prelockCollabFindingDecisionAuthorities(
  tx: Tx,
  findingId: string,
  authority: CollabParentAcceptance,
): Promise<CollabFindingPrefix> {
  const [finding] = await tx
    .select({
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      owningTaskId: validations.taskId,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!finding) throw new McpToolError("validation finding not found");
  const recipientTaskId = await liveRecipientTaskId(tx, finding, false);
  const key = `${findingId}:${authority.parentTaskId}`;
  for (let current: Tx | undefined = tx; current; current = getTransactionParent(current)) {
    const held = collabFindingPrefixes.get(current)?.get(key);
    if (!held) continue;
    if (held.owningTaskId !== finding.owningTaskId || held.recipientTaskId !== recipientTaskId)
      throw new McpToolError("finding recipient changed; retry the decision");
    return held;
  }
  const source = await loadChildAdmission(tx, finding.owningTaskId);
  const recipient = await loadChildAdmission(tx, recipientTaskId);
  const recipientAuthority = { ...authority, admissionId: recipient?.id ?? null };
  if (
    (source?.id ?? null) !== authority.admissionId ||
    (source && source.parentTaskIdentity !== authority.parentTaskId) ||
    (recipient && recipient.parentTaskIdentity !== authority.parentTaskId)
  )
    throw new HandoffRefusal("source_unavailable");
  let entries = collabFindingPrefixes.get(tx);
  if (!entries) collabFindingPrefixes.set(tx, (entries = new Map<string, CollabFindingPrefix>()));
  const prefix = { owningTaskId: finding.owningTaskId, recipientTaskId, recipientAuthority };
  entries.set(key, prefix);
  return prefix;
}

/**
 * Record a goalie's verdict on a child finding and queue its notice for the
 * child coordinator in one transaction, then wake that coordinator after
 * commit. Locks follow the goal-child order: goal task, goal state, goalie,
 * then the recipient child's task, state and coordinator, then the owning task
 * of a carried finding, then the lineage's findings.
 */
export async function recordGoalieFindingDecision(
  db: AppDb,
  input: GoalieFindingDecisionInput,
): Promise<{ validationId: string; replayed: boolean }> {
  const [discovered] = await db
    .select({
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      validationId: validationFindings.validationId,
      owningTaskId: validations.taskId,
      projectId: validations.projectId,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(eq(validationFindings.id, input.findingId))
    .limit(1);
  if (!discovered) throw new McpToolError("validation finding not found");

  let documentGrants: ParentAgentDocumentGrants | null = null;
  const outcome = await db.transaction(async (tx) => {
    documentGrants = null;
    const [committed] = await tx
      .select({ id: findingDecisions.id })
      .from(findingDecisions)
      .where(
        and(
          eq(findingDecisions.commandScopeTaskId, discovered.owningTaskId),
          eq(findingDecisions.commandId, input.commandId),
        ),
      )
      .limit(1);
    const parentTaskRefs = committed ? undefined : await input.prepareParentTaskRefs?.(tx);
    const collabPrefix = input.parentAuthority
      ? await prelockCollabFindingDecisionAuthorities(tx, input.findingId, input.parentAuthority)
      : null;
    await input.beforeTaskLock?.(tx);
    if (input.parentAuthority) {
      await prelockCollabParentAcceptance(tx, discovered.owningTaskId, input.parentAuthority);
      await authorizeCollabParentCommand(tx, discovered.owningTaskId, input.parentAuthority);
      if (collabPrefix)
        await authorizeCollabParentCommand(
          tx,
          collabPrefix.recipientTaskId,
          collabPrefix.recipientAuthority,
        );
    }
    const parent = await lockGoalChildParentRows(tx, {
      goalTaskId: input.goalTaskId,
      goalieAgentId: input.goalieAgentId,
    });
    if (!parent.goal || !parent.goalState || parent.goalie?.taskId !== input.goalTaskId) {
      throw new McpToolError("goal or goalie changed; retry the decision");
    }
    // Carry writers hold the goal prefix, so this read names the committed owner.
    const recipientTaskId = await liveRecipientTaskId(tx, discovered, false);
    if (collabPrefix && collabPrefix.recipientTaskId !== recipientTaskId)
      throw new HandoffRefusal("source_unavailable");
    // The recipient's rows come first, the order its own coordinator's fenced
    // `finding_decision` takes before `decideFinding` reaches the owning task.
    const [recipient] = await tx
      .select({
        id: tasks.id,
        goalTaskId: tasks.goalTaskId,
        relatedTaskId: tasks.relatedTaskId,
        parentTaskId: tasks.parentTaskId,
      })
      .from(tasks)
      .where(eq(tasks.id, recipientTaskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    await tx
      .select({ taskId: taskStates.taskId })
      .from(taskStates)
      .where(eq(taskStates.taskId, recipientTaskId))
      .for("update");
    if (
      input.parentAuthority
        ? recipient?.parentTaskId !== input.parentAuthority.parentTaskId
        : recipient?.goalTaskId !== input.goalTaskId || recipient.relatedTaskId !== input.goalTaskId
    ) {
      throw new McpToolError("finding does not belong to a direct child of this goal");
    }
    if ((await loadChildRouting(tx, recipientTaskId)).contentRecipient !== "parent")
      throw new McpToolError("user-managed child: finding decisions belong to members");
    const [coordinator] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.taskId, recipientTaskId), eq(agents.wireName, "coordinator")))
      .for("update")
      .limit(1);
    if (!coordinator) {
      throw new McpToolError("the child has no coordinator to receive the decision");
    }
    if (discovered.owningTaskId !== recipientTaskId) {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, discovered.owningTaskId))
        .for(TASK_ROW_LOCK);
    }
    // Hold the lineage rows before deciding: a carry that moved since the read
    // above would leave the notice with a child that no longer answers for it.
    if ((await liveRecipientTaskId(tx, discovered, true)) !== recipientTaskId) {
      throw new McpToolError("finding ownership moved while the decision was prepared; retry");
    }

    const answer =
      input.decision === "answer"
        ? await ownerAnswerText(tx, input.findingId, {
            ...(input.option === undefined ? {} : { option: input.option }),
            ...(input.answer === undefined ? {} : { answer: input.answer }),
          })
        : undefined;
    const decide = (proof?: ParentAgentTaskRefAdmission) =>
      decideFinding(
        tx,
        {
          findingId: input.findingId,
          commandId: input.commandId,
          actor: {
            kind: input.parentAuthority ? "collab_parent" : "goalie",
            agentId: input.goalieAgentId,
          },
          decision: input.decision,
          ...(answer === undefined ? {} : { authorizedChange: answer }),
          ...(input.comment === undefined ? {} : { comment: input.comment }),
        },
        undefined,
        proof,
      );
    if (committed) {
      await decide();
      return { replayed: true as const };
    }

    if (
      input.prepareParentTaskRefs &&
      parentAgentTaskCitationsChanged(parentTaskRefs, [
        findingDecisionMarkdown(answer, input.comment),
      ])
    )
      throw new McpToolError("finding decision citations changed; retry");
    const admission = await validateParentAgentTaskRefsInTransaction(
      tx,
      parentTaskRefs,
      recipientTaskId,
    );
    const ownerDecisionInputs = await lockFindingOwnerDecisionInputs(tx, input.findingId);
    await decide(admission);
    documentGrants = await applyParentAgentTaskRefsInTransaction(tx, admission);
    await withdrawFindingOwnerNotifications(tx, {
      findingId: input.findingId,
      inputs: ownerDecisionInputs,
    });
    const [recorded] = await tx
      .select({
        comment: findingDecisions.comment,
        authorizedChange: findingDecisions.authorizedChange,
      })
      .from(findingDecisions)
      .where(
        and(
          eq(findingDecisions.commandScopeTaskId, discovered.owningTaskId),
          eq(findingDecisions.commandId, input.commandId),
        ),
      )
      .limit(1);
    if (!recorded) throw new Error("goalie finding decision returned no row");
    const refs = await formatValidationFindingIds(tx, [input.findingId]);
    const ref = refs.get(input.findingId);
    if (!ref) throw new Error("goalie finding decision ref missing");
    const decidedBy = input.parentAuthority
      ? { parentTaskRef: await readParentTaskRef(tx, input.parentAuthority.parentTaskId) }
      : ("goalie" as const);
    const noticeIdentity = `finding-decision:${input.commandId}`;
    const notificationId = collabPrefix?.recipientAuthority.admissionId
      ? childAdmissionMarker(collabPrefix.recipientAuthority.admissionId, noticeIdentity).dedupeKey
      : noticeIdentity;
    const queued = await insertPendingAgentInput(
      tx,
      {
        id: notificationId,
        taskId: recipientTaskId,
        targetAgentId: coordinator.id,
        payload: formatFindingDecisionNotice({
          ref,
          action: input.decision,
          answer: recorded.authorizedChange,
          note: recorded.comment,
          decidedBy,
        }),
        kind: "finding_notice",
        refId: input.findingId,
        triggeringEventId: null,
        notificationId,
      },
      { emit: { kind: "finding_notice" } },
      { ignoreConflict: true },
    );
    return {
      replayed: false as const,
      recipientTaskId,
      coordinatorAgentId: coordinator.id,
      pendingInputId: queued.row?.id ?? null,
      event: queued.event,
    };
  });

  await publishParentAgentDocumentGrants(db, documentGrants);
  if (!outcome.replayed) {
    const { recipientTaskId, coordinatorAgentId, pendingInputId, event } = outcome;
    runAfterCommit(db, "goalie-finding-decision", async (root) => {
      await deliverGoalieFindingDecision(root, {
        projectId: discovered.projectId,
        owningTaskId: discovered.owningTaskId,
        recipientTaskId,
        coordinatorAgentId,
        pendingInputId,
        event,
      });
    });
  }
  return { validationId: discovered.validationId, replayed: outcome.replayed };
}

async function deliverGoalieFindingDecision(
  db: AppDb,
  input: {
    projectId: string;
    owningTaskId: string;
    recipientTaskId: string;
    coordinatorAgentId: number;
    pendingInputId: string | null;
    event: typeof events.$inferSelect | undefined;
  },
): Promise<void> {
  // The pending row committed with the decision; a failed wake-up here leaves
  // it for the ordinary pending-input recovery.
  try {
    if (input.event) await publishInsertedTaskEvent(db, input.event);
    if (input.pendingInputId) await ensureAgentRunningForPendingInput(db, input.pendingInputId);
    await requestPendingInputDrain(db, input.coordinatorAgentId, { kind: "dispatch" });
  } catch (error) {
    console.warn(
      `[finding-decision] goalie decision delivery for task ${input.recipientTaskId}:`,
      error,
    );
  }
  await publishPostCommitTaskMutation(db, {
    taskId: input.recipientTaskId,
    projectId: input.projectId,
    signals: [{ tag: "taskChanged" }, { tag: "validationChanged" }],
    entitySources: ["validations", "task_effects.runtime_input"],
  });
  if (input.owningTaskId !== input.recipientTaskId) {
    await publishPostCommitTaskMutation(db, {
      taskId: input.owningTaskId,
      projectId: input.projectId,
      signals: [{ tag: "validationChanged" }],
      entitySources: ["validations"],
    });
  }
}
