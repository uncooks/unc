import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";

import { formatValidationFindingRef, parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  findingDecisions,
  projects,
  runtimes,
  taskStates,
  tasks,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { agentInputCapability } from "@/server/engine/agent-input-capability";
import {
  lockFindingOwnerDecisionInputs,
  withdrawFindingOwnerNotifications,
} from "@/server/engine/finding-owner-notifications";
import { decideFinding, openLineageMember } from "@/server/engine/findings";
import { formatFindingCommentNotice, formatFindingRejectNotice } from "@/server/engine/messages";
import { insertPendingAgentInput, type EventRow } from "@/server/engine/pending-input-insert";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import type { Tx } from "@/server/task-state/tx";
import {
  attachHumanTextReferencesInTransaction,
  prepareHumanTextReferencesInTransaction,
  reserveHumanTextAttachmentNoticesInTransaction,
  emptyHumanTextAttachments,
  type HumanTextAttachments,
} from "@/server/engine/human-text-attachments";

/**
 * An owner action on an open finding. `comment` is the owner's input: the
 * finding stays open and the agents weigh it. `reject` closes the lineage.
 */
export type FindingOwnerAction = "comment" | "reject";

export interface FindingOwnerActionInput {
  projectId: string;
  taskId: string;
  /** Any member of the lineage; the action lands on its open member. */
  findingRef: string;
  action: FindingOwnerAction;
  text: string;
  commandId: string;
  userId: string;
}

interface FindingIdentity {
  findingId: string;
  lineageRootFindingId: string;
  validationId: string;
}

export interface FindingOwnerActionPrelock {
  identity: FindingIdentity;
  validatorAgentIds: number[];
  coordinatorAgentId: number | null;
  taskIds: string[];
  validatorAgents: (typeof agents.$inferSelect)[];
}

export interface FindingOwnerActionResult {
  findingId: string;
  replayed: boolean;
  recipientAgentIds: number[];
  events: EventRow[];
  /** The documents and wireframes the reason cites. Publish after commit. */
  attachments: HumanTextAttachments;
}

function parsedFindingRef(input: FindingOwnerActionInput) {
  const parsed = parseUncRef(input.findingRef);
  if (parsed?.kind !== "validationFinding") {
    throw new McpToolError("finding ref is malformed");
  }
  if (parsed.projectSlug.length === 0) throw new McpToolError("finding ref is malformed");
  return parsed;
}

async function resolveFindingIdentity(
  db: AppDb | Tx,
  input: FindingOwnerActionInput,
): Promise<FindingIdentity> {
  const parsed = parsedFindingRef(input);
  const [row] = await db
    .select({
      findingId: validationFindings.id,
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      validationId: validations.id,
      projectSlug: projects.slug,
      validationNumber: validations.number,
      findingPosition: validationFindings.position,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(
      and(
        eq(validations.projectId, input.projectId),
        eq(validations.taskId, input.taskId),
        eq(validations.number, parsed.validationSequence),
        eq(validationFindings.position, parsed.findingPosition - 1),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError("finding ref is foreign or stale");
  const canonical = formatValidationFindingRef(
    row.projectSlug,
    row.validationNumber,
    row.findingPosition + 1,
  );
  if (canonical !== input.findingRef) throw new McpToolError("finding ref is malformed");
  return {
    findingId: row.findingId,
    lineageRootFindingId: row.lineageRootFindingId,
    validationId: row.validationId,
  };
}

async function passesForLineage(db: AppDb | Tx, lineageRootFindingId: string) {
  const lineage = await db
    .select({
      validationId: validationFindings.validationId,
      reverifyValidationId: validationFindings.reverifyValidationId,
    })
    .from(validationFindings)
    .where(eq(validationFindings.lineageRootFindingId, lineageRootFindingId));
  const passIds = [
    ...new Set(
      lineage.flatMap((finding) => [
        finding.validationId,
        ...(finding.reverifyValidationId === null ? [] : [finding.reverifyValidationId]),
      ]),
    ),
  ].sort();
  if (passIds.length === 0) return [];
  return db
    .select()
    .from(validations)
    .where(inArray(validations.id, passIds))
    .orderBy(validations.id);
}

async function reviewingPassesForLineage(db: AppDb | Tx, lineageRootFindingId: string) {
  return (await passesForLineage(db, lineageRootFindingId)).filter(
    (pass) => pass.status === "queued" || pass.status === "running",
  );
}

/**
 * Lock the affected task rows in the entity boundary's sorted order, then the
 * reviewing validators, as validation cancellation and the validator MCP fence
 * do. The reviewed task's coordinator follows its task.
 */
export async function prelockFindingOwnerActionRecipients(
  tx: Tx,
  input: FindingOwnerActionInput,
): Promise<FindingOwnerActionPrelock> {
  const identity = await resolveFindingIdentity(tx, input);
  const reviewingPasses = await reviewingPassesForLineage(tx, identity.lineageRootFindingId);
  const [coordinator] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  const validatorAgentIds = [
    ...new Set(reviewingPasses.flatMap((pass) => pass.validatorAgentId ?? [])),
  ].sort((left, right) => left - right);
  const hintedAgents =
    validatorAgentIds.length === 0
      ? []
      : await tx.select().from(agents).where(inArray(agents.id, validatorAgentIds));
  const taskIds = [...new Set([input.taskId, ...hintedAgents.map((agent) => agent.taskId)])].sort(
    (left, right) => left.localeCompare(right),
  );
  const [replayHint] = await tx
    .select({ id: findingDecisions.id })
    .from(findingDecisions)
    .where(
      and(
        eq(findingDecisions.commandScopeTaskId, input.taskId),
        eq(findingDecisions.commandId, input.commandId),
      ),
    )
    .limit(1);
  if (replayHint) await lockTaskBatch(tx, taskIds);
  else
    await prepareHumanTextReferencesInTransaction(
      tx,
      {
        userId: input.userId,
        taskId: input.taskId,
        markdown: input.text.trim(),
      },
      { extraTaskIds: taskIds },
    );
  const lockedAgents =
    validatorAgentIds.length === 0
      ? []
      : await tx
          .select()
          .from(agents)
          .where(inArray(agents.id, validatorAgentIds))
          .orderBy(agents.id)
          .for("update");
  return {
    identity,
    validatorAgentIds,
    coordinatorAgentId: coordinator?.id ?? null,
    taskIds,
    validatorAgents: lockedAgents,
  };
}

/**
 * Apply the locked owner action to the lineage's open member and queue its
 * notice for every independently eligible urgent recipient.
 */
export async function applyLockedFindingOwnerAction(
  tx: Tx,
  input: FindingOwnerActionInput,
  prelock: FindingOwnerActionPrelock,
): Promise<FindingOwnerActionResult> {
  const currentIdentity = await resolveFindingIdentity(tx, input);
  if (
    currentIdentity.findingId !== prelock.identity.findingId ||
    currentIdentity.lineageRootFindingId !== prelock.identity.lineageRootFindingId
  ) {
    throw new McpToolError("finding ref changed while the action was prepared");
  }
  const text = input.text.trim();
  if (text.length === 0) throw new McpToolError(`${input.action} requires text`);
  // A committed decision row is immutable, so an exact retry replays before
  // any check of mutable state: a rejection that closed the lineage leaves no
  // open member for the retry to resolve.
  const [committed] = await tx
    .select({
      findingId: findingDecisions.findingId,
      decision: findingDecisions.decision,
      comment: findingDecisions.comment,
      actorUserId: findingDecisions.actorUserId,
    })
    .from(findingDecisions)
    .where(
      and(
        eq(findingDecisions.commandScopeTaskId, input.taskId),
        eq(findingDecisions.commandId, input.commandId),
      ),
    )
    .limit(1);
  if (committed) {
    if (
      committed.findingId !== currentIdentity.lineageRootFindingId ||
      committed.decision !== input.action ||
      committed.comment !== text ||
      committed.actorUserId !== input.userId
    ) {
      throw new McpToolError("finding command id conflicts with the committed request");
    }
    return {
      findingId: currentIdentity.findingId,
      replayed: true,
      recipientAgentIds: [],
      events: [],
      attachments: emptyHumanTextAttachments(),
    };
  }
  // The caller holds the task row lock that task closure takes.
  const [state] = await tx
    .select({ phase: taskStates.phase })
    .from(taskStates)
    .where(eq(taskStates.taskId, input.taskId))
    .limit(1);
  if (!state || state.phase === "closed") throw new McpToolError("task is closed");
  const currentPasses = await reviewingPassesForLineage(tx, currentIdentity.lineageRootFindingId);
  const currentValidatorAgentIds = [
    ...new Set(currentPasses.flatMap((pass) => pass.validatorAgentId ?? [])),
  ].sort((left, right) => left - right);
  if (JSON.stringify(currentValidatorAgentIds) !== JSON.stringify(prelock.validatorAgentIds)) {
    throw new McpToolError("finding recipients changed while the action was prepared");
  }
  const [coordinator] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")))
    .for("update")
    .limit(1);
  if ((coordinator?.id ?? null) !== prelock.coordinatorAgentId) {
    throw new McpToolError("finding recipients changed while the action was prepared");
  }
  const lineagePasses = await passesForLineage(tx, currentIdentity.lineageRootFindingId);
  const passIds = lineagePasses.map((pass) => pass.id).sort();
  const lockedPasses =
    passIds.length === 0
      ? []
      : await tx
          .select()
          .from(validations)
          .where(inArray(validations.id, passIds))
          .orderBy(validations.id)
          .for("update");
  const ownerDecisionInputs =
    input.action === "reject"
      ? await lockFindingOwnerDecisionInputs(tx, currentIdentity.findingId)
      : [];
  const targetId = await openLineageMember(tx, currentIdentity.findingId);
  if (targetId === null) throw new McpToolError("finding is closed");
  const findingIds = [...new Set([targetId, currentIdentity.lineageRootFindingId])].sort();
  const lockedFindings = await tx
    .select()
    .from(validationFindings)
    .where(inArray(validationFindings.id, findingIds))
    .orderBy(validationFindings.id)
    .for("update");
  const finding = lockedFindings.find((row) => row.id === targetId);
  if (!finding || finding.status === "closed") {
    throw new McpToolError("finding changed while the action was prepared; retry");
  }
  const recheckedLineagePasses = await passesForLineage(tx, currentIdentity.lineageRootFindingId);
  if (
    JSON.stringify(recheckedLineagePasses.map((pass) => pass.id).sort()) !== JSON.stringify(passIds)
  ) {
    throw new McpToolError("finding review ownership changed while the action was prepared");
  }
  const recheckedPasses = recheckedLineagePasses.filter(
    (pass) => pass.status === "queued" || pass.status === "running",
  );
  if (
    JSON.stringify(recheckedPasses.map((pass) => pass.id).sort()) !==
    JSON.stringify(currentPasses.map((pass) => pass.id).sort())
  ) {
    throw new McpToolError("finding review ownership changed while the action was prepared");
  }

  // The grant goes first, so any attachment notice the coordinator still needs
  // precedes the owner notice.
  const attachments = await attachHumanTextReferencesInTransaction(
    tx,
    { userId: input.userId, taskId: input.taskId, markdown: text },
    { deferNotices: true },
  );
  await decideFinding(tx, {
    findingId: finding.id,
    commandId: input.commandId,
    actor: { kind: "user", userId: input.userId },
    decision: input.action,
    comment: text,
  });
  await recordHumanTaskAction(tx, {
    taskId: input.taskId,
    userId: input.userId,
    mentionSource: { markdown: [text] },
  });
  if (input.action === "reject") {
    await withdrawFindingOwnerNotifications(tx, {
      findingId: finding.id,
      inputs: ownerDecisionInputs,
    });
  }

  const agentsById = new Map(prelock.validatorAgents.map((agent) => [agent.id, agent]));
  const validatorRecipients = lockedPasses.flatMap((pass) => {
    if (pass.status !== "queued" && pass.status !== "running") return [];
    if (pass.validatorAgentId === null) return [];
    const agent = agentsById.get(pass.validatorAgentId);
    return agent && agent.executionGeneration === pass.validatorExecutionGeneration ? [agent] : [];
  });
  const [coordinatorRuntime] = coordinator?.runtimeId
    ? await tx
        .select({ id: runtimes.id, status: runtimes.status })
        .from(runtimes)
        .where(eq(runtimes.id, coordinator.runtimeId))
        .limit(1)
    : [];
  const coordinatorRecipients =
    coordinator !== undefined &&
    agentInputCapability(coordinator, coordinatorRuntime ?? null).capability !== "drop"
      ? [coordinator]
      : [];
  const recipients = [
    ...new Map(
      [...validatorRecipients, ...coordinatorRecipients].map((agent) => [agent.id, agent]),
    ).values(),
  ].sort((left, right) => left.id - right.id);
  const recipientRuntimeIds = [
    ...new Set(recipients.flatMap((recipient) => recipient.runtimeId ?? [])),
  ];
  const recipientRuntimes =
    recipientRuntimeIds.length === 0
      ? []
      : await tx
          .select({ id: runtimes.id, status: runtimes.status })
          .from(runtimes)
          .where(inArray(runtimes.id, recipientRuntimeIds));
  const runtimesById = new Map(recipientRuntimes.map((runtime) => [runtime.id, runtime]));
  const ref =
    (await formatValidationFindingIds(tx, [finding.id])).get(finding.id) ?? input.findingRef;
  const payloadFor = (recipient: (typeof recipients)[number]) =>
    input.action === "reject"
      ? formatFindingRejectNotice({ ref, reason: text })
      : formatFindingCommentNotice({
          ref,
          text,
          recipient: recipient.id === coordinator?.id ? "coordinator" : "validator",
        });
  const coordinatorRecipient = recipients.find((recipient) => recipient.id === coordinator?.id);
  const coveredAttachmentNotices = await reserveHumanTextAttachmentNoticesInTransaction(
    tx,
    attachments,
    coordinatorRecipient
      ? { targetAgentId: coordinatorRecipient.id, text: payloadFor(coordinatorRecipient) }
      : undefined,
  );
  const events: EventRow[] = [];
  const recipientAgentIds: number[] = [];
  for (const recipient of recipients) {
    const payload = payloadFor(recipient);
    const queued = await insertPendingAgentInput(
      tx,
      {
        id: ulid(),
        taskId: recipient.taskId,
        targetAgentId: recipient.id,
        payload,
        kind: "finding_notice",
        refId: finding.id,
        triggeringEventId: null,
        notificationId: `finding-owner-action:${input.commandId}:${String(recipient.id)}`,
        coveredAttachmentNotices:
          recipient === coordinatorRecipient ? coveredAttachmentNotices : null,
        interruptAfterInput:
          recipient.state === "working" &&
          recipient.pid !== null &&
          recipient.runtimeId !== null &&
          recipient.turnIncarnationId !== null &&
          runtimesById.get(recipient.runtimeId)?.status === "connected",
      },
      { emit: { kind: "finding_notice" } },
    );
    if (queued.event) events.push(queued.event);
    if (queued.row) recipientAgentIds.push(recipient.id);
  }
  return { findingId: finding.id, replayed: false, recipientAgentIds, events, attachments };
}
