import type { ParentAgentTaskRefAdmission } from "@/server/engine/parent-agent-document-refs";
import { loadChildRouting } from "@/server/engine/child-routing";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInputs,
} from "@/server/engine/pending-input-outbox";

import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  resolveStaleMergeNotificationsForTask,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import {
  assertValidatorPassBinding,
  type ValidatorPassBinding,
} from "@/server/engine/validator-pass-authority";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { ulid } from "ulid";
import { formatValidationFindingRef, parseUncRef, type UncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  documentObservations,
  documentRevisions,
  documents,
  findingDecisions,
  members,
  ownerNotificationIntents,
  pendingAgentInputs,
  plans,
  projects,
  resultAttempts,
  resultItems,
  taskPlanCycleClaims,
  taskResults,
  tasks,
  todos,
  validationFindings,
  validationRounds,
  validations,
  workflows,
  users,
  type ValidationFindingRef,
  type ValidationItem,
  type ValidationKind,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { userLineageSql } from "@/server/engine/validation-budget";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import {
  associateWireframeReferencesInTransaction,
  type AuthorizedWireframeReference,
} from "@/server/engine/wireframe-ref-ingress";

type FindingRow = typeof validationFindings.$inferSelect;

export interface ReportFindingInput {
  binding?: ValidatorPassBinding;
  validationId: string;
  callerAgentId: number;
  commandId: string;
  severity: ValidationItem["severity"];
  title: string;
  detail?: string;
  path?: string;
  refs?: readonly string[];
  needsDecision?: boolean;
  proposal?: string;
}

export interface UpdateFindingInput {
  binding?: ValidatorPassBinding;
  findingId: string;
  callerAgentId: number;
  commandId: string;
  outcome: "resolved" | "still_present";
  detail?: string;
}

export type FindingDecisionActor =
  | { kind: "user"; userId: string }
  | { kind: "goalie" | "collab_parent" | "coordinator" | "validator"; agentId: number };

export interface DecideFindingInput {
  findingId: string;
  commandId: string;
  actor: FindingDecisionActor;
  /**
   * `fix` is absent on purpose. It exists only as the column value
   * `reportFinding` defaults to, which means nobody has acted yet. No actor
   * records it. The coordinator answers with `fixed`, `wont_fix` or
   * `needs_decision`; the owner with `answer`, `reject` or `comment`.
   */
  decision: "fixed" | "wont_fix" | "reject" | "answer" | "comment" | "needs_decision";
  comment?: string;
  authorizedChange?: string;
  /** The owner's choices, required with a coordinator `needs_decision`. */
  options?: readonly string[];
}

/** How many choices a coordinator escalation offers the owner. */
export const FINDING_DECISION_OPTIONS_MIN = 2;
export const FINDING_DECISION_OPTIONS_MAX = 4;

export type ValidationFindingTarget =
  | { targetKind: "plan"; planId: string }
  | { targetKind: "result"; attemptId: string };

export interface BulkFindingClosureInput {
  taskId: string;
  commandId: string;
  target?: ValidationFindingTarget;
  /** Kind scope when no exact target names one. */
  kind?: ValidationKind;
}

export interface FindingWithDecision extends FindingRow {
  lineageDecision: FindingRow["decision"];
  lineageDecisionStatus: FindingRow["decisionStatus"];
  lineageProposal: string | null;
  lineageAuthorizedChange: string | null;
}

type FindingDecisionRow = typeof findingDecisions.$inferSelect;

export interface FindingDecisionAuditActor {
  kind: FindingDecisionRow["actorKind"];
  userId: string | null;
  agentId: number | null;
  identity: string;
}

export interface FindingDecisionAuditEntry {
  id: string;
  seq: number;
  decision: FindingDecisionRow["decision"];
  comment: string | null;
  authorizedChange: string | null;
  actor: FindingDecisionAuditActor;
  createdAt: Date;
}

export interface FindingDecisionAudit {
  findingId: string;
  lineageRootFindingId: string;
  lineageRootPosition: number;
  lineageRootValidationNumber: number;
  disposition: FindingRow["decision"];
  decisionStatus: FindingRow["decisionStatus"];
  proposal: string | null;
  /** The owner's numbered choices on a coordinator escalation, from the lineage root. */
  decisionOptions: string[] | null;
  authorizedChange: string | null;
  decisionHistory: FindingDecisionAuditEntry[];
}

function commandPayloadHash(kind: string, payload: object): string {
  return hashTaskStatePayload({ kind, payload });
}

function trimmedOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function withFindingTransaction<T>(db: AppDb | Tx, operation: (tx: Tx) => Promise<T>): Promise<T> {
  return "$client" in db ? withNotificationPublicationTransaction(db, operation) : operation(db);
}

async function readDecisionCommand(
  tx: Tx,
  input: { taskId: string; commandId: string; payloadHash: string },
): Promise<boolean> {
  const [decision] = await tx
    .select({ requestHash: findingDecisions.commandRequestHash })
    .from(findingDecisions)
    .where(
      and(
        eq(findingDecisions.commandScopeTaskId, input.taskId),
        eq(findingDecisions.commandId, input.commandId),
      ),
    )
    .limit(1);
  if (!decision) return false;
  if (decision.requestHash !== input.payloadHash) {
    throw new McpToolError("finding command id conflicts with the committed request");
  }
  return true;
}

async function projectIdForRef(db: AppDb | Tx, projectSlug: string): Promise<string | null> {
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, projectSlug))
    .limit(1);
  return row?.id ?? null;
}

async function resolveRefId(
  db: AppDb | Tx,
  hostProjectId: string,
  ref: UncRef,
): Promise<ValidationFindingRef | null> {
  const projectId = await projectIdForRef(db, ref.projectSlug);
  if (projectId !== hostProjectId) return null;
  switch (ref.kind) {
    case "task": {
      const [row] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, projectId), eq(tasks.number, ref.taskNumber)))
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "todo": {
      const [row] = await db
        .select({ id: todos.id })
        .from(todos)
        .innerJoin(tasks, eq(tasks.id, todos.taskId))
        .where(
          and(
            eq(tasks.projectId, projectId),
            eq(tasks.number, ref.taskNumber),
            eq(todos.seq, ref.todoSequence),
          ),
        )
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "document": {
      const [row] = await db
        .select({ id: documents.id })
        .from(documents)
        .where(
          and(
            eq(documents.projectId, projectId),
            eq(documents.seq, ref.documentSequence),
            eq(documents.state, "live"),
          ),
        )
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "documentRevision": {
      const [row] = await db
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .innerJoin(documents, eq(documents.id, documentRevisions.documentId))
        .where(
          and(
            eq(documents.projectId, projectId),
            eq(documents.seq, ref.documentSequence),
            eq(documents.state, "live"),
            eq(documentRevisions.version, ref.revision),
          ),
        )
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "artifact": {
      const [row] = await db
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(and(eq(artifacts.projectId, projectId), eq(artifacts.seq, ref.artifactSequence)))
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "plan":
    case "planRevision": {
      const [claim] = await db
        .select({ taskId: taskPlanCycleClaims.taskId, cycle: taskPlanCycleClaims.cycle })
        .from(taskPlanCycleClaims)
        .where(
          and(
            eq(taskPlanCycleClaims.projectId, projectId),
            eq(taskPlanCycleClaims.number, ref.planSequence),
          ),
        )
        .limit(1);
      if (!claim) return null;
      const [row] = await db
        .select({ id: plans.id })
        .from(plans)
        .where(
          and(
            eq(plans.taskId, claim.taskId),
            eq(plans.cycle, claim.cycle),
            ref.kind === "planRevision" ? eq(plans.revision, ref.revision) : undefined,
          ),
        )
        .orderBy(desc(plans.isCurrent), desc(plans.revision))
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "result": {
      const [row] = await db
        .select({ id: taskResults.id })
        .from(taskResults)
        .where(
          and(eq(taskResults.projectId, projectId), eq(taskResults.number, ref.resultSequence)),
        )
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "resultAttempt":
    case "resultItem": {
      const [attempt] = await db
        .select({ id: resultAttempts.id })
        .from(resultAttempts)
        .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
        .where(
          and(
            eq(taskResults.projectId, projectId),
            eq(taskResults.number, ref.resultSequence),
            eq(resultAttempts.attemptNumber, ref.attempt),
          ),
        )
        .limit(1);
      if (!attempt) return null;
      if (ref.kind === "resultAttempt") return { kind: ref.kind, id: attempt.id };
      const [item] = await db
        .select({ id: resultItems.id })
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, attempt.id),
            eq(resultItems.position, ref.itemPosition - 1),
          ),
        )
        .limit(1);
      return item ? { kind: ref.kind, id: item.id } : null;
    }
    case "validation":
    case "validationFinding": {
      const [validation] = await db
        .select({ id: validations.id })
        .from(validations)
        .where(
          and(eq(validations.projectId, projectId), eq(validations.number, ref.validationSequence)),
        )
        .limit(1);
      if (!validation) return null;
      if (ref.kind === "validation") return { kind: ref.kind, id: validation.id };
      const [finding] = await db
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .where(
          and(
            eq(validationFindings.validationId, validation.id),
            eq(validationFindings.position, ref.findingPosition - 1),
          ),
        )
        .limit(1);
      return finding ? { kind: ref.kind, id: finding.id } : null;
    }
    case "observation": {
      const [row] = await db
        .select({ id: documentObservations.id })
        .from(documentObservations)
        .where(
          and(
            eq(documentObservations.projectId, projectId),
            eq(documentObservations.number, ref.observationSequence),
          ),
        )
        .limit(1);
      return row ? { kind: ref.kind, id: row.id } : null;
    }
    case "wireframe":
    case "wireframeRevision":
      return null;
  }
}

async function resolveFindingRefs(
  db: AppDb | Tx,
  hostProjectId: string,
  values: readonly string[],
  wireframes: readonly AuthorizedWireframeReference[],
): Promise<ValidationFindingRef[]> {
  if (new Set(values).size !== values.length) throw new McpToolError("duplicate finding refs");
  const resolved: ValidationFindingRef[] = [];
  for (const value of values) {
    const parsed = parseUncRef(value);
    if (parsed?.kind === "wireframe" || parsed?.kind === "wireframeRevision") {
      const wireframe = wireframes.find((candidate) => candidate.value === value);
      if (!wireframe) throw new McpToolError(`finding ref is invalid or unavailable: ${value}`);
      resolved.push({
        kind: "wireframeRevision",
        id: wireframe.revisionId,
        ref: wireframe.exactRef,
      });
      continue;
    }
    const ref = parsed ? await resolveRefId(db, hostProjectId, parsed) : null;
    if (!ref) throw new McpToolError(`finding ref is invalid or unavailable: ${value}`);
    resolved.push({ ...ref, ref: value });
  }
  return resolved;
}

async function nextDecisionSeq(tx: Tx, findingId: string): Promise<number> {
  const [row] = await tx
    .select({ seq: max(findingDecisions.seq) })
    .from(findingDecisions)
    .where(eq(findingDecisions.findingId, findingId));
  return (row?.seq ?? 0) + 1;
}

async function insertDecision(
  tx: Tx,
  input: {
    findingId: string;
    projectId: string;
    decision: (typeof findingDecisions.$inferInsert)["decision"];
    actor: FindingDecisionActor;
    comment?: string;
    authorizedChange?: string;
    command?: { scopeTaskId: string; id: string; requestHash: string };
  },
): Promise<string> {
  const id = input.command
    ? `finding-decision-${hashTaskStatePayload({
        taskId: input.command.scopeTaskId,
        commandId: input.command.id,
      })}`
    : ulid();
  const values = {
    id,
    findingId: input.findingId,
    projectId: input.projectId,
    seq: await nextDecisionSeq(tx, input.findingId),
    decision: input.decision,
    actorKind: input.actor.kind,
    actorUserId: input.actor.kind === "user" ? input.actor.userId : null,
    actorAgentId: "agentId" in input.actor ? input.actor.agentId : null,
    comment: input.comment ?? null,
    authorizedChange: input.authorizedChange ?? null,
    commandScopeTaskId: input.command?.scopeTaskId ?? null,
    commandId: input.command?.id ?? null,
    commandRequestHash: input.command?.requestHash ?? null,
  };
  if (input.command) {
    const inserted = await tx
      .insert(findingDecisions)
      .values(values)
      .onConflictDoNothing({
        target: [findingDecisions.commandScopeTaskId, findingDecisions.commandId],
        where: sql`command_id IS NOT NULL`,
      })
      .returning();
    if (inserted.length !== 1) {
      throw new McpToolError("finding command id conflicts with the committed request");
    }
  } else {
    await tx.insert(findingDecisions).values(values);
  }
  return id;
}

export async function reportFinding(
  db: AppDb | Tx,
  input: ReportFindingInput,
): Promise<FindingRow> {
  return withFindingTransaction(db, async (tx) => {
    if (input.binding) await assertValidatorPassBinding(tx, input.binding);
    const [validation] = await tx
      .select()
      .from(validations)
      .where(eq(validations.id, input.validationId))
      .for("update")
      .limit(1);
    if (!validation) throw new McpToolError("validation not found");
    if (validation.validatorAgentId !== input.callerAgentId) {
      throw new McpToolError("only the assigned validator may report a finding");
    }
    if (validation.status !== "running") {
      throw new McpToolError("findings may only be reported while validation is running");
    }
    const [existing] = await tx
      .select()
      .from(validationFindings)
      .where(
        and(
          eq(validationFindings.validationId, validation.id),
          eq(validationFindings.commandId, input.commandId),
        ),
      )
      .limit(1);
    if (existing) return existing;
    const wireframeRefs = await associateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      taskId: validation.taskId,
      actor: { kind: "agent" },
      markdown: [input.title, input.detail, input.path].filter(Boolean).join("\n\n"),
      selectedWireframeRefs: input.refs,
    });
    if (!input.title.trim()) throw new McpToolError("finding title is required");
    const [positionRow] = await tx
      .select({ position: max(validationFindings.position) })
      .from(validationFindings)
      .where(eq(validationFindings.validationId, validation.id));
    const id = ulid();
    const [finding] = await tx
      .insert(validationFindings)
      .values({
        id,
        projectId: validation.projectId,
        validationId: validation.id,
        attemptId: validation.attemptId,
        position: (positionRow?.position ?? -1) + 1,
        severity: input.severity,
        title: input.title.trim(),
        detail: trimmedOrNull(input.detail),
        path: trimmedOrNull(input.path),
        refs: await resolveFindingRefs(tx, validation.projectId, input.refs ?? [], wireframeRefs),
        status: "open",
        decision: "fix",
        // A validator's escalation is a suggestion. The coordinator triages it
        // and only its `needs_decision` puts the question to the owner.
        decisionStatus: input.needsDecision === true ? "suggested" : "none",
        proposal: trimmedOrNull(input.proposal),
        lineageRootFindingId: id,
        commandId: input.commandId,
      })
      .returning();
    if (!finding) throw new Error("finding insert returned no row");
    if (input.needsDecision === true) {
      await insertDecision(tx, {
        findingId: finding.id,
        projectId: validation.projectId,
        decision: "needs_decision",
        actor: { kind: "validator", agentId: input.callerAgentId },
        comment: input.proposal,
      });
    }
    return finding;
  });
}

interface OwnerAnswerScope {
  taskId: string;
  projectId: string;
}

function ownerAnswerScopePredicate(scope: OwnerAnswerScope) {
  return and(
    eq(validations.projectId, scope.projectId),
    or(eq(validations.taskId, scope.taskId), eq(validationFindings.carriedToTaskId, scope.taskId)),
  );
}

async function lockFindingContext(tx: Tx, findingId: string, ownerAnswerScope?: OwnerAnswerScope) {
  const [row] = await tx
    .select({ finding: validationFindings, validation: validations, task: tasks })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(tasks, eq(tasks.id, validations.taskId))
    .where(
      and(
        eq(validationFindings.id, findingId),
        ownerAnswerScope && ownerAnswerScopePredicate(ownerAnswerScope),
      ),
    )
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!row) throw new McpToolError("finding not found");
  return row;
}

async function optionalLiveCarryForLineage(
  tx: Tx,
  lineageRootFindingId: string,
): Promise<{ carriedToTaskId: string } | null> {
  const [carry] = await tx
    .select({ carriedToTaskId: validationFindings.carriedToTaskId })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.lineageRootFindingId, lineageRootFindingId),
        eq(validationFindings.status, "open"),
        isNotNull(validationFindings.carriedToTaskId),
      ),
    )
    .orderBy(asc(validationFindings.id))
    .limit(1);
  return carry?.carriedToTaskId ? { carriedToTaskId: carry.carriedToTaskId } : null;
}

export async function updateFinding(
  db: AppDb | Tx,
  input: UpdateFindingInput,
): Promise<{ finding: FindingRow; successor: FindingRow | null }> {
  return withFindingTransaction(db, async (tx) => {
    if (input.binding) await assertValidatorPassBinding(tx, input.binding);
    const context = await lockFindingContext(tx, input.findingId);
    if (input.binding && context.finding.reverifyValidationId !== input.binding.validationId)
      throw new McpToolError("finding is not assigned to this validation pass");
    const reverify = context.finding.reverifyValidationId
      ? (
          await tx
            .select({
              validatorAgentId: validations.validatorAgentId,
              attemptId: validations.attemptId,
              projectId: validations.projectId,
              taskId: validations.taskId,
              status: validations.status,
            })
            .from(validations)
            .where(eq(validations.id, context.finding.reverifyValidationId))
            .limit(1)
        )[0]
      : null;
    if (
      context.validation.validatorAgentId !== input.callerAgentId &&
      reverify?.validatorAgentId !== input.callerAgentId
    ) {
      throw new McpToolError(
        "only the reporting validator or assigned re-verifier may update a finding",
      );
    }
    await associateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      taskId: reverify?.taskId ?? context.validation.taskId,
      actor: { kind: "agent" },
      markdown: input.detail ?? "",
    });
    const liveCarry = await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId);
    if (liveCarry) {
      const [caller] = await tx
        .select({ taskId: agents.taskId })
        .from(agents)
        .where(eq(agents.id, input.callerAgentId))
        .limit(1);
      if (caller?.taskId === context.validation.taskId) {
        throw new McpToolError("finding_lineage_has_live_carry");
      }
    }
    if (context.finding.status !== "open" || context.finding.decision === "reject") {
      throw new McpToolError("finding is closed or rejected");
    }
    // Invariant guard, same root lock as `decideFinding`: escalation is refused
    // while a lineage pass is live and `openRound` refuses to review a pending
    // lineage, so a reviewer never reaches a finding the owner is deciding.
    const [root] = await tx
      .select({ decisionStatus: validationFindings.decisionStatus })
      .from(validationFindings)
      .where(eq(validationFindings.id, context.finding.lineageRootFindingId))
      .for("update")
      .limit(1);
    if (root?.decisionStatus === "pending") {
      throw new McpToolError("finding awaits the owner's decision and is not under review");
    }
    let successor: FindingRow | null = null;
    if (input.outcome === "resolved") {
      const [updated] = await tx
        .update(validationFindings)
        .set({
          status: "closed",
          closedReason: "resolved",
          closedAt: new Date(),
          updatedAt: new Date(),
          detail: trimmedOrNull(input.detail) ?? context.finding.detail,
        })
        .where(eq(validationFindings.id, context.finding.id))
        .returning();
      if (!updated) throw new Error("finding update returned no row");
      context.finding = updated;
    } else {
      const successorValidationId = context.finding.reverifyValidationId;
      if (!successorValidationId || !reverify) {
        throw new McpToolError("finding has no assigned re-verification");
      }
      if (
        (reverify.taskId !== context.validation.taskId &&
          context.finding.carriedToTaskId !== reverify.taskId) ||
        reverify.projectId !== context.validation.projectId ||
        reverify.status !== "running"
      ) {
        throw new McpToolError("assigned re-verification is not active for this finding");
      }
      const [positionRow] = await tx
        .select({ position: max(validationFindings.position) })
        .from(validationFindings)
        .where(eq(validationFindings.validationId, successorValidationId));
      const successorId = ulid();
      const [inserted] = await tx
        .insert(validationFindings)
        .values({
          id: successorId,
          projectId: context.finding.projectId,
          validationId: successorValidationId,
          attemptId: reverify.attemptId,
          submittedHeadSha: context.finding.submittedHeadSha,
          position: (positionRow?.position ?? -1) + 1,
          severity: context.finding.severity,
          title: context.finding.title,
          detail: trimmedOrNull(input.detail) ?? context.finding.detail,
          path: context.finding.path,
          artifactIds: context.finding.artifactIds,
          refs: context.finding.refs,
          status: "open",
          decisionStatus: "none",
          supersedesFindingId: context.finding.id,
          lineageRootFindingId: context.finding.lineageRootFindingId,
          commandId: input.commandId,
        })
        .returning();
      if (!inserted) throw new Error("successor finding insert returned no row");
      successor = inserted;
      const [updated] = await tx
        .update(validationFindings)
        .set({
          // The successor belongs to the replacement task through its validation.
          // Clear the handoff pointer; replacement task links record later handoffs.
          carriedToTaskId: null,
          status: "closed",
          closedReason: "superseded",
          closedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(validationFindings.id, context.finding.id))
        .returning();
      if (!updated) throw new Error("finding supersession returned no row");
      context.finding = updated;
    }
    await resolveStaleMergeNotificationsForTask(tx, context.validation.taskId);
    return { finding: context.finding, successor };
  });
}

async function assertDecisionAuthority(
  tx: Tx,
  context: Awaited<ReturnType<typeof lockFindingContext>>,
  actor: FindingDecisionActor,
): Promise<void> {
  if (actor.kind === "user") {
    const [member] = await tx
      .select({ id: members.id })
      .from(projects)
      .innerJoin(
        members,
        and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
      )
      .where(eq(projects.id, context.validation.projectId))
      .limit(1);
    if (!member) throw new McpToolError("user cannot decide this finding");
    return;
  }
  const [agent] = await tx
    .select({ agent: agents, workflow: workflows })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
    .where(eq(agents.id, actor.agentId))
    .limit(1);
  if (
    !agent ||
    (agent.agent.roleId !== agent.workflow.coordinatorRoleId && actor.kind !== "validator")
  ) {
    throw new McpToolError("agent has no finding decision authority");
  }
  if (actor.kind === "validator") {
    if (context.validation.validatorAgentId !== actor.agentId) {
      throw new McpToolError("validator does not own this finding");
    }
    if (
      agent.agent.taskId === context.task.id &&
      (await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId))
    ) {
      throw new McpToolError("finding_lineage_has_live_carry");
    }
    return;
  }
  if (actor.kind === "coordinator") {
    const liveCarry = await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId);
    if (
      agent.agent.taskId !== context.task.id &&
      agent.agent.taskId !== liveCarry?.carriedToTaskId
    ) {
      throw new McpToolError("coordinator does not own this finding");
    }
    if (agent.agent.taskId === context.task.id && liveCarry) {
      throw new McpToolError("finding_lineage_has_live_carry");
    }
  }
  if (actor.kind === "goalie" || actor.kind === "collab_parent") {
    const carry = await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId);
    if (
      (await loadChildRouting(tx, carry?.carriedToTaskId ?? context.task.id)).contentRecipient !==
      "parent"
    )
      throw new McpToolError("user-managed child: finding decisions belong to members");
  }
  if (actor.kind === "collab_parent") {
    const carry = await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId);
    const [recipient] = await tx
      .select({ parentTaskId: tasks.parentTaskId })
      .from(tasks)
      .where(eq(tasks.id, carry?.carriedToTaskId ?? context.task.id));
    if (recipient?.parentTaskId !== agent.agent.taskId)
      throw new McpToolError("collab parent does not own this child finding");
  }
  if (actor.kind === "goalie" && context.task.goalTaskId !== agent.agent.taskId) {
    throw new McpToolError("goalie does not own this child finding");
  }
}

/**
 * A queued or running pass that reviews this lineage: the pass that reported
 * any member, or the re-verification stamped on one. While one exists the
 * lineage may not become an owner decision, and `openRound` refuses to start
 * one for a pending lineage, so a pending finding is never superseded.
 */
async function liveLineagePass(
  tx: AppDb | Tx,
  lineageRootFindingId: string,
): Promise<string | null> {
  const lineage = await tx
    .select({
      validationId: validationFindings.validationId,
      reverifyValidationId: validationFindings.reverifyValidationId,
    })
    .from(validationFindings)
    .where(eq(validationFindings.lineageRootFindingId, lineageRootFindingId));
  const passIds = [
    ...new Set(
      lineage.flatMap((row) =>
        row.reverifyValidationId === null
          ? [row.validationId]
          : [row.validationId, row.reverifyValidationId],
      ),
    ),
  ];
  if (passIds.length === 0) return null;
  const [live] = await tx
    .select({ id: validations.id })
    .from(validations)
    .where(
      and(inArray(validations.id, passIds), inArray(validations.status, ["queued", "running"])),
    )
    .limit(1);
  return live?.id ?? null;
}

async function findingRefOf(tx: Tx, findingId: string): Promise<string> {
  const refs = await formatValidationFindingIds(tx, [findingId]);
  return refs.get(findingId) ?? findingId;
}

/** The decisions each actor kind may record. */
function decisionPermitted(
  actor: FindingDecisionActor["kind"],
  decision: DecideFindingInput["decision"],
): boolean {
  switch (actor) {
    case "validator":
      return decision === "needs_decision";
    case "coordinator":
      return decision === "fixed" || decision === "wont_fix" || decision === "needs_decision";
    case "collab_parent":
    case "goalie":
      return decision === "answer" || decision === "reject";
    case "user":
      return decision === "answer" || decision === "reject" || decision === "comment";
  }
}

export async function decideFinding(
  db: AppDb | Tx,
  input: DecideFindingInput,
  ownerAnswer?: { scope: OwnerAnswerScope; mode: "fresh" | "replay" },
  parentTaskRefs?: ParentAgentTaskRefAdmission,
): Promise<FindingRow> {
  const payloadHash = commandPayloadHash("finding_decision", input);
  return withFindingTransaction(db, async (tx) => {
    const context = await lockFindingContext(tx, input.findingId, ownerAnswer?.scope);
    const replayed = await readDecisionCommand(tx, {
      taskId: context.validation.taskId,
      commandId: input.commandId,
      payloadHash,
    });
    if (ownerAnswer && replayed !== (ownerAnswer.mode === "replay")) {
      throw new McpToolError("finding command changed while the answer was prepared; retry");
    }
    if (replayed) return context.finding;
    await assertDecisionAuthority(tx, context, input.actor);
    // The validator suggests a question, the coordinator answers for the work
    // or puts the question to the owner, the owner answers for the scope.
    // There is no system actor: budget exhaustion closes findings without
    // recording a decision.
    if (!decisionPermitted(input.actor.kind, input.decision)) {
      throw new McpToolError(`${input.actor.kind} cannot record that decision`);
    }
    if (context.finding.status !== "open" || context.finding.decision === "reject") {
      throw new McpToolError("finding is closed or rejected");
    }
    const comment = trimmedOrNull(input.comment);
    if (
      (input.decision === "reject" ||
        input.decision === "wont_fix" ||
        input.decision === "comment") &&
      !comment
    ) {
      throw new McpToolError(`${input.decision} requires text`);
    }
    const options = (input.options ?? []).map((option) => option.trim());
    const escalation = input.actor.kind === "coordinator" && input.decision === "needs_decision";
    if (escalation) {
      if (!comment) throw new McpToolError("needs_decision requires the question in comment");
      if (
        options.length < FINDING_DECISION_OPTIONS_MIN ||
        options.length > FINDING_DECISION_OPTIONS_MAX ||
        options.some((option) => option.length === 0)
      ) {
        throw new McpToolError(
          `needs_decision requires ${String(FINDING_DECISION_OPTIONS_MIN)}-${String(FINDING_DECISION_OPTIONS_MAX)} non-empty options, each a complete instruction the owner can pick`,
        );
      }
    } else if (options.length > 0) {
      throw new McpToolError("options belong to a coordinator needs_decision");
    }
    const rootId = context.finding.lineageRootFindingId;
    const [root] = await tx
      .select()
      .from(validationFindings)
      .where(eq(validationFindings.id, rootId))
      .for("update")
      .limit(1);
    if (!root) throw new McpToolError("finding lineage root not found");
    // An escalated finding belongs to the owner until they answer it. No agent
    // may take the question back, so the card the owner is reading stays put.
    if (
      root.decisionStatus === "pending" &&
      (input.actor.kind === "coordinator" || input.actor.kind === "validator")
    ) {
      throw new McpToolError(
        `finding ${await findingRefOf(tx, context.finding.id)} awaits the owner's decision`,
      );
    }
    // A pending lineage is never under review: a reviewer could otherwise
    // close or supersede it while the owner is answering.
    if (escalation && (await liveLineagePass(tx, rootId)) !== null) {
      throw new McpToolError(
        `finding ${await findingRefOf(tx, context.finding.id)} is under re-verification; escalate after the pass settles`,
      );
    }
    // The owner's verdict on this lineage outlives every agent answer to it. A
    // coordinator recording `fixed` against an answer must not quietly retire
    // it, `wont_fix` must not rewrite a decision a person made, and no agent
    // may put an answered question back to the owner. Comments are input, not
    // verdicts. The decision row is what the submission gate reads; the root
    // keeps the owner's word.
    const [ownerVerdict] = await tx
      .select({ decision: findingDecisions.decision, actorKind: findingDecisions.actorKind })
      .from(findingDecisions)
      .where(
        and(
          eq(findingDecisions.findingId, root.id),
          inArray(findingDecisions.actorKind, ["user", "goalie", "collab_parent"]),
          inArray(findingDecisions.decision, ["answer", "reject"]),
        ),
      )
      .orderBy(desc(findingDecisions.seq))
      .limit(1);
    if (
      input.decision === "needs_decision" &&
      ownerVerdict !== undefined &&
      (input.actor.kind === "coordinator" || input.actor.kind === "validator")
    ) {
      throw new McpToolError(
        `this finding already has an owner decision (${ownerVerdict.decision} by ${ownerVerdict.actorKind}); needs_decision cannot reopen it. Record fixed or wont_fix.`,
      );
    }
    if (input.decision === "answer" && root.decisionStatus !== "pending") {
      throw new McpToolError("answer requires a pending decision");
    }
    const authorizedChange =
      input.decision === "answer" ? trimmedOrNull(input.authorizedChange) : null;
    if (input.decision === "answer" && !authorizedChange) {
      throw new McpToolError("answer requires the chosen option or the owner's own answer");
    }
    const liveCarry = await optionalLiveCarryForLineage(tx, context.finding.lineageRootFindingId);
    await associateWireframeReferencesInTransaction(tx, {
      kind: "author_controlled_wireframe_text",
      taskId: liveCarry?.carriedToTaskId ?? context.validation.taskId,
      actor:
        input.actor.kind === "user"
          ? { kind: "human", userId: input.actor.userId }
          : { kind: "agent" },
      preparedWireframeCitations: parentTaskRefs?.preparedWireframeCitations,
      preparedWireframeCitationsOnly: parentTaskRefs !== undefined,
      markdown: [comment, authorizedChange, ...options].filter(Boolean).join("\n\n"),
    });
    const preserveOwnerDecision = input.actor.kind === "coordinator" && ownerVerdict !== undefined;
    const decisionId = await insertDecision(tx, {
      findingId: root.id,
      projectId: context.validation.projectId,
      decision: input.decision,
      actor: input.actor,
      comment: comment ?? undefined,
      authorizedChange: authorizedChange ?? undefined,
      command: {
        scopeTaskId: context.validation.taskId,
        id: input.commandId,
        requestHash: payloadHash,
      },
    });
    // A comment is history only: the owner's input to the agents, no state.
    if (input.decision !== "comment") {
      await tx
        .update(validationFindings)
        .set({
          decision:
            input.decision === "needs_decision" || preserveOwnerDecision
              ? root.decision
              : input.decision,
          decisionStatus:
            input.decision === "needs_decision"
              ? input.actor.kind === "validator"
                ? "suggested"
                : "pending"
              : "resolved",
          authorizedChange: preserveOwnerDecision ? root.authorizedChange : authorizedChange,
          proposal:
            input.decision === "needs_decision" ? (comment ?? root.proposal) : root.proposal,
          decisionOptions: escalation ? options : root.decisionOptions,
          updatedAt: new Date(),
        })
        .where(eq(validationFindings.id, root.id));
    }
    let finding = context.finding;
    if (input.decision === "reject") {
      const [closed] = await tx
        .update(validationFindings)
        .set({
          status: "closed",
          closedReason: "rejected",
          closedAt: new Date(),
          updatedAt: new Date(),
          decision: "reject",
        })
        .where(eq(validationFindings.id, context.finding.id))
        .returning();
      if (!closed) throw new Error("finding rejection returned no row");
      finding = closed;
    }
    await resolveStaleMergeNotificationsForTask(tx, context.validation.taskId);
    // `needs_decision` only. A coordinator `wont_fix` is its case to the
    // validator that re-verifies the finding, not something the owner answers,
    // so it raises no owner notification.
    if (
      escalation &&
      input.actor.kind === "coordinator" &&
      context.task.parentTaskId !== null &&
      (await loadChildRouting(tx, liveCarry?.carriedToTaskId ?? context.task.id))
        .contentRecipient === "parent"
    ) {
      const payload = {
        projectId: context.validation.projectId,
        taskId: context.validation.taskId,
        findingId: context.finding.id,
        decisionId,
        decision: "needs_decision",
        actorAgentId: input.actor.agentId,
      } as const;
      await tx.insert(ownerNotificationIntents).values({
        id: ulid(),
        ...payload,
        payload,
      });
    }
    const [current] = await tx
      .select()
      .from(validationFindings)
      .where(eq(validationFindings.id, finding.id))
      .limit(1);
    if (!current) throw new Error("finding decision returned no row");
    return current;
  });
}

/**
 * The open member of a finding's lineage: the row itself while it is open,
 * else the open successor re-verification inserted. An owner action names
 * the row they were looking at; it lands on whichever member is live now.
 */
export async function openLineageMember(db: AppDb | Tx, findingId: string): Promise<string | null> {
  const [row] = await db
    .select({
      id: validationFindings.id,
      status: validationFindings.status,
      rootId: validationFindings.lineageRootFindingId,
    })
    .from(validationFindings)
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  if (!row) return null;
  if (row.status !== "closed") return row.id;
  const [open] = await db
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .where(
      and(
        eq(validationFindings.lineageRootFindingId, row.rootId),
        or(isNull(validationFindings.status), eq(validationFindings.status, "open")),
      ),
    )
    .orderBy(desc(validationFindings.createdAt), desc(validationFindings.id))
    .limit(1);
  return open?.id ?? null;
}

const lineageRoot = alias(validationFindings, "validation_finding_lineage_root");
/** `finding_decisions` as the bulk closure asks it: did a person speak here? */
const ownerDecision = alias(findingDecisions, "owner_finding_decision");
const lineageRootValidation = alias(validations, "validation_finding_lineage_root_validation");

interface OwnerAnswerInput {
  option?: number;
  answer?: string;
}

function ownerAnswerChoice(input: OwnerAnswerInput): { text: string } | { option: number } {
  const own = trimmedOrNull(input.answer);
  if (own !== null && input.option === undefined) return { text: own };
  if (own === null && input.option !== undefined) return { option: input.option };
  throw new McpToolError("answer takes exactly one of option or answer text");
}

function ownerAnswerOption(option: number, options: readonly string[] | null | undefined): string {
  const answer = options?.[option - 1];
  if (!answer) {
    throw new McpToolError(
      `option ${String(option)} does not exist on this finding; it offers ${String(options?.length ?? 0)}`,
    );
  }
  return answer;
}

/** Resolve browser answer text only from a finding in the authorized task's scope. */
export async function readScopedOwnerAnswer(
  db: AppDb | Tx,
  findingId: string,
  scope: OwnerAnswerScope,
  input: OwnerAnswerInput,
): Promise<{ taskId: string; answer: string } | null> {
  const [row] = await db
    .select({ taskId: validations.taskId, options: lineageRoot.decisionOptions })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .where(and(eq(validationFindings.id, findingId), ownerAnswerScopePredicate(scope)))
    .limit(1);
  if (!row) return null;
  const choice = ownerAnswerChoice(input);
  return {
    taskId: row.taskId,
    answer: "text" in choice ? choice.text : ownerAnswerOption(choice.option, row.options),
  };
}

/** Select an option from the lineage root, or take the owner's own words. */
export async function ownerAnswerText(
  db: AppDb | Tx,
  findingId: string,
  input: OwnerAnswerInput,
): Promise<string> {
  const choice = ownerAnswerChoice(input);
  if ("text" in choice) return choice.text;
  const [root] = await db
    .select({ options: lineageRoot.decisionOptions })
    .from(validationFindings)
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .where(eq(validationFindings.id, findingId))
    .limit(1);
  return ownerAnswerOption(choice.option, root?.options);
}

function decisionActorIdentity(input: {
  actorKind: FindingDecisionRow["actorKind"];
  actorUserId: string | null;
  actorAgentId: number | null;
  actorUserName: string | null;
  actorUserEmail: string | null;
  actorAgentWire: string | null;
}): string {
  if (input.actorKind === "system") return "system";
  if (input.actorKind === "user") {
    return (
      input.actorUserName ??
      input.actorUserEmail ??
      (input.actorUserId ? `user:${input.actorUserId}` : "deleted user")
    );
  }
  return input.actorAgentWire
    ? `@${input.actorAgentWire}`
    : input.actorAgentId
      ? `agent:${String(input.actorAgentId)}`
      : "deleted agent";
}

/** Read lineage-owned disposition and append-only decision history for exact findings. */
export async function loadFindingDecisionAudits(
  db: AppDb | Tx,
  findingIds: readonly string[],
): Promise<Map<string, FindingDecisionAudit>> {
  if (findingIds.length === 0) return new Map();
  const rows = await db
    .select({
      findingId: validationFindings.id,
      lineageRootFindingId: lineageRoot.id,
      lineageRootPosition: lineageRoot.position,
      lineageRootValidationNumber: lineageRootValidation.number,
      disposition: lineageRoot.decision,
      decisionStatus: lineageRoot.decisionStatus,
      proposal: lineageRoot.proposal,
      decisionOptions: lineageRoot.decisionOptions,
      authorizedChange: lineageRoot.authorizedChange,
    })
    .from(validationFindings)
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .innerJoin(lineageRootValidation, eq(lineageRootValidation.id, lineageRoot.validationId))
    .where(inArray(validationFindings.id, [...new Set(findingIds)]));
  const rootIds = [...new Set(rows.map((row) => row.lineageRootFindingId))];
  const decisions =
    rootIds.length === 0
      ? []
      : await db
          .select({
            id: findingDecisions.id,
            findingId: findingDecisions.findingId,
            seq: findingDecisions.seq,
            decision: findingDecisions.decision,
            actorKind: findingDecisions.actorKind,
            actorUserId: findingDecisions.actorUserId,
            actorAgentId: findingDecisions.actorAgentId,
            actorUserName: users.name,
            actorUserEmail: users.email,
            actorAgentWire: agents.wireName,
            comment: findingDecisions.comment,
            authorizedChange: findingDecisions.authorizedChange,
            createdAt: findingDecisions.createdAt,
          })
          .from(findingDecisions)
          .leftJoin(users, eq(users.id, findingDecisions.actorUserId))
          .leftJoin(agents, eq(agents.id, findingDecisions.actorAgentId))
          .where(inArray(findingDecisions.findingId, rootIds))
          .orderBy(asc(findingDecisions.findingId), asc(findingDecisions.seq));
  return new Map(
    rows.map((row) => [
      row.findingId,
      {
        ...row,
        decisionHistory: decisions
          .filter((decision) => decision.findingId === row.lineageRootFindingId)
          .map((decision) => ({
            id: decision.id,
            seq: decision.seq,
            decision: decision.decision,
            comment: decision.comment,
            authorizedChange: decision.authorizedChange,
            actor: {
              kind: decision.actorKind,
              userId: decision.actorUserId,
              agentId: decision.actorAgentId,
              identity: decisionActorIdentity(decision),
            },
            createdAt: decision.createdAt,
          })),
      },
    ]),
  );
}

/**
 * Open MINOR findings the task's earlier Result attempts left behind. An
 * accepted attempt closes them as it closes its own: a MINOR fixed on an older
 * attempt is never re-verified, so nothing else would close it.
 */
function earlierAttemptMinorFindings(
  taskId: string,
  target: Extract<ValidationFindingTarget, { targetKind: "result" }>,
) {
  return and(
    eq(validations.taskId, taskId),
    eq(validations.kind, "result"),
    ne(validations.attemptId, target.attemptId),
    eq(validationFindings.severity, "MINOR"),
    isNull(validationFindings.carriedToTaskId),
  );
}

function targetPredicate(target: ValidationFindingTarget | undefined) {
  if (!target) return undefined;
  return target.targetKind === "plan"
    ? and(eq(validations.kind, "plan"), eq(validations.planId, target.planId))
    : and(eq(validations.kind, "result"), eq(validations.attemptId, target.attemptId));
}

async function findingsForTask(
  db: AppDb | Tx,
  input: {
    taskId: string;
    target?: ValidationFindingTarget;
    kind?: ValidationKind;
    openOnly?: boolean;
    pendingOnly?: boolean;
    undecidedOnly?: boolean;
    includeCarried?: boolean;
  },
): Promise<FindingWithDecision[]> {
  const rows = await db
    .select({
      finding: validationFindings,
      lineageDecision: lineageRoot.decision,
      lineageDecisionStatus: lineageRoot.decisionStatus,
      lineageProposal: lineageRoot.proposal,
      lineageAuthorizedChange: lineageRoot.authorizedChange,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .where(
      and(
        input.includeCarried
          ? or(
              eq(validations.taskId, input.taskId),
              eq(validationFindings.carriedToTaskId, input.taskId),
            )
          : eq(validations.taskId, input.taskId),
        targetPredicate(input.target),
        input.kind ? eq(validations.kind, input.kind) : undefined,
        input.openOnly ? eq(validationFindings.status, "open") : undefined,
        input.pendingOnly ? eq(lineageRoot.decisionStatus, "pending") : undefined,
        input.undecidedOnly
          ? or(isNull(lineageRoot.decision), eq(lineageRoot.decisionStatus, "pending"))
          : undefined,
      ),
    )
    .orderBy(asc(validationFindings.createdAt), asc(validationFindings.id));
  return rows.map((row) => ({
    ...row.finding,
    lineageDecision: row.lineageDecision,
    lineageDecisionStatus: row.lineageDecisionStatus,
    lineageProposal: row.lineageProposal,
    lineageAuthorizedChange: row.lineageAuthorizedChange,
  }));
}

export function openFindingsForTask(
  db: AppDb | Tx,
  taskId: string,
): Promise<FindingWithDecision[]> {
  return findingsForTask(db, { taskId, openOnly: true, includeCarried: true });
}

/**
 * Open findings of one kind this task still owes the coordinator's answer on.
 *
 * "Answered" means a `finding_decisions` row on the lineage root, authored by
 * a coordinator agent of THIS task, created at or after this finding row was
 * reported. Both halves matter. The agent join stops a replacement child
 * coasting on the source coordinator's acknowledgement of a carried finding,
 * and the timestamp stops a re-reported successor coasting on the answer its
 * predecessor got: the validator raised it again, so it is owed again. An
 * owner comment newer than the answer makes the finding owed again too.
 */
export async function findingsAwaitingCoordinatorDecision(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<FindingWithDecision[]> {
  const coordinatorDecision = alias(findingDecisions, "coordinator_finding_decision");
  const ownerComment = alias(findingDecisions, "owner_finding_comment");
  const decidingAgent = alias(agents, "deciding_agent");
  const rows = await db
    .select({
      finding: validationFindings,
      lineageDecision: lineageRoot.decision,
      lineageDecisionStatus: lineageRoot.decisionStatus,
      lineageProposal: lineageRoot.proposal,
      lineageAuthorizedChange: lineageRoot.authorizedChange,
    })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .where(
      and(
        or(
          eq(validations.taskId, input.taskId),
          eq(validationFindings.carriedToTaskId, input.taskId),
        ),
        eq(validations.kind, input.kind),
        eq(validationFindings.status, "open"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(coordinatorDecision)
            .innerJoin(decidingAgent, eq(decidingAgent.id, coordinatorDecision.actorAgentId))
            .where(
              and(
                eq(coordinatorDecision.findingId, lineageRoot.id),
                eq(coordinatorDecision.actorKind, "coordinator"),
                eq(decidingAgent.taskId, input.taskId),
                gte(coordinatorDecision.createdAt, validationFindings.createdAt),
                // An owner comment after the answer asks for a fresh one.
                notExists(
                  db
                    .select({ one: sql`1` })
                    .from(ownerComment)
                    .where(
                      and(
                        eq(ownerComment.findingId, lineageRoot.id),
                        eq(ownerComment.decision, "comment"),
                        gt(ownerComment.seq, coordinatorDecision.seq),
                      ),
                    ),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(validationFindings.createdAt), asc(validationFindings.id));
  return rows.map((row) => ({
    ...row.finding,
    lineageDecision: row.lineageDecision,
    lineageDecisionStatus: row.lineageDecisionStatus,
    lineageProposal: row.lineageProposal,
    lineageAuthorizedChange: row.lineageAuthorizedChange,
  }));
}

/**
 * Open BLOCKER/MAJOR findings of one kind anywhere in the planner's
 * task-and-kind membership, dropping only what the owner retired.
 *
 * Membership, not the exact-target gate list. A clean fourth pass on a fresh
 * attempt would otherwise hide a severe finding still open on the one before
 * it, which is exactly the case `full` exists to catch.
 */
export async function openSevereFindingsForKind(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<FindingWithDecision[]> {
  const open = await findingsForTask(db, {
    taskId: input.taskId,
    kind: input.kind,
    openOnly: true,
    includeCarried: true,
  });
  return open.filter(
    (finding) =>
      (finding.severity === "BLOCKER" || finding.severity === "MAJOR") &&
      finding.lineageDecision !== "reject",
  );
}

/**
 * The submission gate. A coordinator may not hand over a Plan or a Result
 * while the owner still owes an answer on that kind of work, or while it has
 * not answered a finding itself. Every open finding gets one
 * `finding_decision` before the next submission, and the refusal names the
 * refs so the coordinator can go straight to them.
 *
 * Both halves are scoped to the submitted kind. A revived task plans again
 * with its old Result findings still open, and those are the next Result's
 * business, not this Plan's.
 */
export async function assertFindingDecisionsSettled(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<void> {
  const prefix = input.kind === "plan" ? "submit_plan" : "submit_result";
  const pending = await pendingDecisionsForKind(db, input);
  if (pending.length > 0) {
    const refs = await formatValidationFindingIds(
      db,
      pending.map((finding) => finding.id),
    );
    throw new McpToolError(
      `${prefix}_pending_finding_decisions:${pending.map((finding) => refs.get(finding.id) ?? finding.id).join(",")}`,
    );
  }
  const undecided = await findingsAwaitingCoordinatorDecision(db, input);
  if (undecided.length > 0) {
    const refs = await formatValidationFindingIds(
      db,
      undecided.map((finding) => finding.id),
    );
    throw new McpToolError(
      `${prefix}_undecided_findings:${undecided.map((finding) => refs.get(finding.id) ?? finding.id).join(",")}`,
    );
  }
}

/** Pending owner decisions on one kind of work, for the submission gate. */
export function pendingDecisionsForKind(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<FindingWithDecision[]> {
  return findingsForTask(db, {
    taskId: input.taskId,
    kind: input.kind,
    openOnly: true,
    pendingOnly: true,
    includeCarried: true,
  });
}

export function pendingDecisionsForTask(
  db: AppDb | Tx,
  taskId: string,
): Promise<FindingWithDecision[]> {
  return findingsForTask(db, {
    taskId,
    openOnly: true,
    pendingOnly: true,
    includeCarried: true,
  });
}

/** Lineage roots among `rootIds` whose reporting pass the goalie requested. */
async function goalieRequestedRootIds(
  db: AppDb | Tx,
  rootIds: readonly string[],
): Promise<Set<string>> {
  if (rootIds.length === 0) return new Set();
  const rows = await db
    .select({ id: lineageRoot.id })
    .from(lineageRoot)
    .innerJoin(lineageRootValidation, eq(lineageRootValidation.id, lineageRoot.validationId))
    .where(
      and(
        inArray(lineageRoot.id, [...new Set(rootIds)]),
        eq(lineageRootValidation.requesterKind, "goalie"),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/**
 * Open findings of one kind the coordinator still owes a decision on, the
 * submission gate's `findingsAwaitingCoordinatorDecision`, minus goalie-requested
 * lineages: the goalie triages those itself and forwards what it authorizes
 * through `request_changes`. Any severity, any target, carried ones included.
 */
export async function owedOrdinaryFindings(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind },
): Promise<FindingWithDecision[]> {
  const owed = await findingsAwaitingCoordinatorDecision(db, input);
  if (owed.length === 0) return [];
  const goalieRoots = await goalieRequestedRootIds(
    db,
    owed.map((finding) => finding.lineageRootFindingId),
  );
  return owed.filter((finding) => !goalieRoots.has(finding.lineageRootFindingId));
}

/**
 * Open findings that round settlement must not release a target past,
 * whatever their severity:
 * - a validator suggested an owner decision and the coordinator has not
 *   triaged it, so a MINOR suggestion reaches the coordinator;
 * - the owner answered the lineage and re-verification still found it, so the
 *   chosen answer is not closed as accepted advice;
 * - an ordinary MINOR on the target the coordinator has not disputed: advice
 *   is the coordinator's to fix and resubmit, or to dispute with `wont_fix`,
 *   before the owner hears of the target;
 * - any ordinary finding of the target's kind the coordinator still owes a
 *   decision on, on this target or an earlier one (an owner comment reopens a
 *   decided finding), so nothing releases, auto-approves or auto-accepts the
 *   target ahead of that answer.
 * Goalie-requested lineages stay with the goalie. The owner's own approval
 * does not wait on any of them.
 */
export async function settlementHeldFindingsForTarget(
  db: AppDb | Tx,
  input: { taskId: string; target: ValidationFindingTarget },
): Promise<FindingWithDecision[]> {
  const open = await findingsForTask(db, {
    taskId: input.taskId,
    target: input.target,
    openOnly: true,
  });
  const goalieRoots = await goalieRequestedRootIds(
    db,
    open
      .filter((finding) => finding.severity === "MINOR")
      .map((finding) => finding.lineageRootFindingId),
  );
  const held = new Map<string, FindingWithDecision>();
  for (const finding of open) {
    if (
      finding.lineageDecisionStatus === "suggested" ||
      finding.lineageDecision === "answer" ||
      (finding.severity === "MINOR" &&
        finding.lineageDecision !== "wont_fix" &&
        !goalieRoots.has(finding.lineageRootFindingId))
    )
      held.set(finding.id, finding);
  }
  for (const finding of await owedOrdinaryFindings(db, {
    taskId: input.taskId,
    kind: input.target.targetKind,
  }))
    if (!held.has(finding.id)) held.set(finding.id, finding);
  return [...held.values()];
}

export function undecidedFindingsForTarget(
  db: AppDb | Tx,
  input: { taskId: string; target: ValidationFindingTarget },
): Promise<FindingWithDecision[]> {
  return findingsForTask(db, {
    taskId: input.taskId,
    target: input.target,
    openOnly: true,
    undecidedOnly: true,
  });
}

export interface OwnerWaitPartition {
  /**
   * Open findings whose next move is somebody else's. A pending root is the
   * owner's to answer. A `wont_fix` root waits only while a pass of its lineage
   * is queued or running: re-verification starts on resubmission, so before
   * that the coordinator owes the next move.
   */
  awaitingOthers: { id: string; createdAt: Date }[];
  /**
   * Open findings the coordinator can still act on. `disputed` marks a
   * `wont_fix` lineage: its only move left is resubmitting the target.
   */
  actionable: { id: string; createdAt: Date; disputed: boolean }[];
}
/** Both lists keep report order, so `actionable[0]` is the earliest one. */

/**
 * Split open findings by whose move it is.
 *
 * `status` lives on the CURRENT finding row and the decision lives on the
 * lineage root, and re-verification routinely separates the two: it closes the
 * root `superseded` and inserts an open successor, while `decideFinding` keeps
 * recording every later decision against that closed root. Reading `status`
 * off the root would therefore drop a disputed lineage from the wait set and
 * let a reminder fire at a coordinator with nothing left to do on it.
 *
 * Takes a transaction handle so a caller can partition under its own lock.
 */
export async function partitionFindingsByOwnerWait(
  db: AppDb | Tx,
  findingIds: readonly string[],
): Promise<OwnerWaitPartition> {
  const partition: OwnerWaitPartition = { awaitingOthers: [], actionable: [] };
  const ids = [...new Set(findingIds)];
  if (ids.length === 0) return partition;
  const rows = await db
    .select({
      id: validationFindings.id,
      createdAt: validationFindings.createdAt,
      rootId: lineageRoot.id,
      rootDecision: lineageRoot.decision,
      rootDecisionStatus: lineageRoot.decisionStatus,
    })
    .from(validationFindings)
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .where(and(inArray(validationFindings.id, ids), eq(validationFindings.status, "open")))
    .orderBy(asc(validationFindings.createdAt), asc(validationFindings.id));
  for (const row of rows) {
    const disputed = row.rootDecision === "wont_fix";
    const waiting =
      row.rootDecisionStatus === "pending" ||
      (disputed && (await liveLineagePass(db, row.rootId)) !== null);
    if (waiting) partition.awaitingOthers.push({ id: row.id, createdAt: row.createdAt });
    else partition.actionable.push({ id: row.id, createdAt: row.createdAt, disputed });
  }
  return partition;
}

/**
 * Open BLOCKER/MAJOR work owed on one Plan revision or Result attempt: the
 * target's own severe findings plus the goal obligations the goalie raised on
 * this kind and a decision made binding.
 *
 * Split out of `validationTargetGateState` because the provider merge webhook
 * needs the same answer without a round to ask it about. Feeding that path a
 * round id would refuse `round_not_settled` on every task running with
 * validation off, which merges nothing and blocks everyone.
 */
export async function blockingFindingsForTarget(
  db: AppDb | Tx,
  input: { taskId: string; target: ValidationFindingTarget },
): Promise<FindingWithDecision[]> {
  const targetFindings = await findingsForTask(db, {
    taskId: input.taskId,
    target: input.target,
    openOnly: true,
  });
  const goalRoots = await db
    .select({ id: lineageRoot.id })
    .from(lineageRoot)
    .innerJoin(lineageRootValidation, eq(lineageRootValidation.id, lineageRoot.validationId))
    .where(
      and(
        eq(lineageRootValidation.taskId, input.taskId),
        eq(lineageRootValidation.kind, input.target.targetKind),
        eq(lineageRootValidation.requesterKind, "goalie"),
      ),
    );
  const goalRootIds = new Set(goalRoots.map((root) => root.id));
  const openOnTask = await openFindingsForTask(db, input.taskId);
  const severe = (finding: FindingWithDecision) =>
    finding.severity === "BLOCKER" || finding.severity === "MAJOR";
  const goalObligations = openOnTask.filter(
    (finding) =>
      goalRootIds.has(finding.lineageRootFindingId) &&
      (finding.lineageDecision === "fix" ||
        finding.lineageDecision === "fixed" ||
        finding.lineageDecision === "answer" ||
        finding.lineageDecision === "wont_fix") &&
      severe(finding),
  );
  // A carried finding's validation belongs to the source task and its target is
  // the source attempt, so neither of the two filters above reaches it. It is
  // still severe Result work this task owes. Plan approval cannot discharge it;
  // only resolution or a decision that retires the work lets it go.
  const carriedObligations = openOnTask.filter(
    (finding) =>
      input.target.targetKind === "result" &&
      finding.carriedToTaskId === input.taskId &&
      finding.lineageDecision !== "reject" &&
      severe(finding),
  );
  return [
    ...new Map(
      [
        ...targetFindings.filter(
          (finding) =>
            finding.decision !== "answer" &&
            (finding.severity === "BLOCKER" || finding.severity === "MAJOR"),
        ),
        ...goalObligations,
        ...carriedObligations,
      ].map((finding) => [finding.id, finding]),
    ).values(),
  ];
}

export type ValidationTargetGateRefusalCode =
  | "round_not_settled"
  | "pending_decisions"
  | "blocking_findings";

export interface ValidationTargetGateState {
  open: boolean;
  refusalCode: ValidationTargetGateRefusalCode | null;
  pendingDecisions: readonly FindingWithDecision[];
  blockingFindings: readonly FindingWithDecision[];
}

/**
 * Evaluate a target as it will stand after one exact round is cancelled. The
 * witnessed round alone is ignored; pending decisions and blocking findings
 * outside the cancellation set continue to hold the target closed.
 */
export async function validationTargetPostCancellationGateState(
  db: AppDb | Tx,
  input: {
    taskId: string;
    roundId: string;
    target: ValidationFindingTarget;
    cancelledFindingIds?: readonly string[];
  },
): Promise<ValidationTargetGateState> {
  const cancelledFindingIds = new Set(input.cancelledFindingIds ?? []);
  if (input.cancelledFindingIds === undefined) {
    const passIds = (
      await db
        .select({ id: validations.id })
        .from(validations)
        .where(eq(validations.roundId, input.roundId))
    ).map((pass) => pass.id);
    if (passIds.length > 0) {
      const findings = await db
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .where(
          and(
            eq(validationFindings.status, "open"),
            or(
              inArray(validationFindings.validationId, passIds),
              inArray(validationFindings.reverifyValidationId, passIds),
            ),
          ),
        );
      for (const finding of findings) cancelledFindingIds.add(finding.id);
    }
  }
  const pendingDecisions = (await pendingDecisionsForTask(db, input.taskId)).filter(
    (finding) => !cancelledFindingIds.has(finding.id),
  );
  const blockingFindings = (await blockingFindingsForTarget(db, input)).filter(
    (finding) => !cancelledFindingIds.has(finding.id),
  );
  const targetWhere =
    input.target.targetKind === "plan"
      ? and(
          eq(validationRounds.targetKind, "plan"),
          eq(validationRounds.planId, input.target.planId),
        )
      : and(
          eq(validationRounds.targetKind, "result"),
          eq(validationRounds.attemptId, input.target.attemptId),
        );
  const [otherRunningRound] = await db
    .select({ id: validationRounds.id })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.taskId, input.taskId),
        targetWhere,
        ne(validationRounds.id, input.roundId),
        eq(validationRounds.status, "running"),
      ),
    )
    .limit(1);
  const refusalCode: ValidationTargetGateRefusalCode | null =
    otherRunningRound !== undefined
      ? "round_not_settled"
      : pendingDecisions.length > 0
        ? "pending_decisions"
        : blockingFindings.length > 0
          ? "blocking_findings"
          : null;
  return {
    open: refusalCode === null,
    refusalCode,
    pendingDecisions,
    blockingFindings,
  };
}

/** The one positive-transition predicate for a Plan revision or Result attempt. */
export async function validationTargetGateState(
  db: AppDb | Tx,
  input: { taskId: string; roundId: string; target: ValidationFindingTarget },
): Promise<ValidationTargetGateState> {
  const roundTarget =
    input.target.targetKind === "plan"
      ? and(
          eq(validationRounds.targetKind, "plan"),
          eq(validationRounds.planId, input.target.planId),
        )
      : and(
          eq(validationRounds.targetKind, "result"),
          eq(validationRounds.attemptId, input.target.attemptId),
        );
  const [round] = await db
    .select({ status: validationRounds.status })
    .from(validationRounds)
    .where(
      and(
        eq(validationRounds.id, input.roundId),
        eq(validationRounds.taskId, input.taskId),
        roundTarget,
      ),
    )
    .limit(1);
  const pendingDecisions = await pendingDecisionsForTask(db, input.taskId);
  const blockingFindings = await blockingFindingsForTarget(db, input);
  const refusalCode: ValidationTargetGateRefusalCode | null =
    round === undefined || round.status === "running"
      ? "round_not_settled"
      : pendingDecisions.length > 0
        ? "pending_decisions"
        : blockingFindings.length > 0
          ? "blocking_findings"
          : null;
  return {
    open: refusalCode === null,
    refusalCode,
    pendingDecisions,
    blockingFindings,
  };
}

type BulkClosureMode = "budget_exhausted" | "accepted" | "user_lineage_capped";

async function closeOrdinaryFindings(
  db: AppDb | Tx,
  input: BulkFindingClosureInput,
  mode: BulkClosureMode,
): Promise<FindingRow[]> {
  const closedReason = mode === "accepted" ? "accepted" : "budget_exhausted";
  return withFindingTransaction(db, async (tx) => {
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, input.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!task) throw new McpToolError("task not found");
    // The cap closure only reaches rows this task owns, so a row carried out of
    // it is not its to close and refuses nothing.
    if (mode !== "user_lineage_capped") {
      const [sourceCarry] = await tx
        .select({ id: validationFindings.id })
        .from(validationFindings)
        .innerJoin(validations, eq(validations.id, validationFindings.validationId))
        .where(
          and(
            eq(validations.taskId, input.taskId),
            targetPredicate(input.target),
            eq(validationFindings.status, "open"),
            isNotNull(validationFindings.carriedToTaskId),
          ),
        )
        .for("update", { of: validationFindings })
        .limit(1);
      if (sourceCarry) throw new McpToolError("finding_lineage_has_live_carry");
    }
    const rootValidation = alias(validations, "lineage_root_validation");
    const exactTaskTarget = and(
      eq(validations.taskId, input.taskId),
      targetPredicate(input.target),
    );
    const ordinaryRequester = or(
      isNull(rootValidation.requesterKind),
      ne(rootValidation.requesterKind, "goalie"),
    );
    const scopeKind = input.target?.targetKind ?? input.kind;
    const kindPredicate = scopeKind ? eq(validations.kind, scopeKind) : undefined;
    const userLineage = (state: "protected" | "capped") =>
      userLineageSql(state, {
        severity: validationFindings.severity,
        rootId: lineageRoot.id,
        rootDecision: lineageRoot.decision,
        rootRequesterKind: rootValidation.requesterKind,
      });
    const candidateScope =
      mode === "user_lineage_capped"
        ? // Every capped lineage the task owns: its own rows not carried out,
          // plus rows carried in from a replaced task.
          and(
            kindPredicate,
            or(
              and(eq(validations.taskId, input.taskId), isNull(validationFindings.carriedToTaskId)),
              eq(validationFindings.carriedToTaskId, input.taskId),
            ),
            ordinaryRequester,
            userLineage("capped"),
          )
        : mode === "budget_exhausted"
          ? // Every ordinary open finding of the kind the task owns, across
            // revisions and attempts; a user lineage still owed
            // re-verifications stays for them.
            and(
              eq(validations.taskId, input.taskId),
              kindPredicate,
              or(targetPredicate(input.target), isNull(validationFindings.carriedToTaskId)),
              ordinaryRequester,
              not(userLineage("protected")),
            )
          : input.target?.targetKind !== "plan"
            ? or(
                and(exactTaskTarget, ordinaryRequester),
                eq(validationFindings.carriedToTaskId, input.taskId),
                input.target
                  ? and(earlierAttemptMinorFindings(input.taskId, input.target), ordinaryRequester)
                  : undefined,
              )
            : and(exactTaskTarget, ordinaryRequester);
    const candidates = await tx
      .select({
        finding: validationFindings,
        rootDecisionStatus: lineageRoot.decisionStatus,
        rootRequesterKind: rootValidation.requesterKind,
      })
      .from(validationFindings)
      .innerJoin(validations, eq(validations.id, validationFindings.validationId))
      .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
      .innerJoin(rootValidation, eq(rootValidation.id, lineageRoot.validationId))
      .where(
        and(
          candidateScope,
          eq(validationFindings.status, "open"),
          ne(lineageRoot.decisionStatus, "pending"),
          // A spent budget does not get to retire a repair a person asked for.
          // The pending exclusion above is the same rule one step earlier: an
          // escalation still waiting on its owner is nobody's to close. A spent
          // lineage cap is different: an owner answer is outside a capped
          // lineage by definition, and a comment is no verdict.
          mode === "budget_exhausted"
            ? notExists(
                tx
                  .select({ one: sql`1` })
                  .from(ownerDecision)
                  .where(
                    and(
                      eq(ownerDecision.findingId, lineageRoot.id),
                      inArray(ownerDecision.actorKind, ["user", "goalie", "collab_parent"]),
                    ),
                  ),
              )
            : undefined,
        ),
      )
      .for("update");
    const ids = candidates.map((candidate) => candidate.finding.id);
    const closed =
      ids.length === 0
        ? []
        : await tx
            .update(validationFindings)
            .set({ status: "closed", closedReason, closedAt: new Date(), updatedAt: new Date() })
            .where(inArray(validationFindings.id, ids))
            .returning();
    await resolveStaleMergeNotificationsForTask(tx, input.taskId);
    return closed;
  });
}

export function closeOrdinaryFindingsForBudgetExhaustion(
  db: AppDb | Tx,
  input: BulkFindingClosureInput,
): Promise<FindingRow[]> {
  return closeOrdinaryFindings(db, input, "budget_exhausted");
}

/**
 * A user lineage that used its `USER_LINEAGE_REVERIFICATION_CAP`
 * re-verifications is never assigned again: the submission after its last one
 * closes it `budget_exhausted`, whatever the effort or the task's budget.
 */
export function closeCappedUserLineages(
  db: AppDb | Tx,
  input: { taskId: string; kind: ValidationKind; commandId: string },
): Promise<FindingRow[]> {
  return closeOrdinaryFindings(
    db,
    {
      taskId: input.taskId,
      commandId: input.commandId,
      kind: input.kind,
    },
    "user_lineage_capped",
  );
}

export function closeOrdinaryFindingsOnAcceptance(
  db: AppDb | Tx,
  input: BulkFindingClosureInput,
): Promise<FindingRow[]> {
  return closeOrdinaryFindings(db, input, "accepted");
}

/**
 * A member or goalie accepted the Result: every question validation asked is
 * answered. Resolves each pending lineage root on the task (Plan or Result,
 * any round), withdraws the owner prompts and intents those decisions raised,
 * and closes every finding still open on the attempt, plus findings carried to
 * this task and MINOR findings earlier attempts left open, as `accepted`.
 * Goalie-requested findings close too.
 *
 * A finding on the attempt carried to another task belongs to that task. By
 * default it refuses the accept, as ordinary acceptance does. `keep_open`
 * leaves it open instead, for a provider merge that already happened.
 *
 * Locks follow the cancellation kernel: pending inputs, finding rows, then
 * owner intents. Runs after the accept's validation cancellation, in the same
 * transaction.
 */
export function settleFindingsOnOwnerAcceptance(
  tx: Tx,
  input: { taskId: string; attemptId: string; liveCarry?: "refuse" | "keep_open" },
): Promise<FindingRow[]> {
  return settleFindingsOnOwnerVerdict(tx, {
    taskId: input.taskId,
    scope: {
      kind: "result",
      attemptId: input.attemptId,
      liveCarry: input.liveCarry ?? "refuse",
    },
  });
}

/**
 * The Plan was approved: every plan finding on the task is settled. Closes
 * each open plan-kind finding on the task, from any revision and any
 * requester, as `accepted`, resolves pending plan-kind lineage roots and
 * withdraws the owner prompts and intents they raised. Result findings and
 * findings carried to this task (always Result findings) stay as they are.
 *
 * Runs inside the approval transaction, after any validation cancellation it
 * applies, with the same lock order as Result acceptance.
 */
export function settleFindingsOnPlanApproval(
  tx: Tx,
  input: { taskId: string },
): Promise<FindingRow[]> {
  return settleFindingsOnOwnerVerdict(tx, { taskId: input.taskId, scope: { kind: "plan" } });
}

type OwnerVerdictScope =
  | { kind: "result"; attemptId: string; liveCarry: "refuse" | "keep_open" }
  | { kind: "plan" };

async function settleFindingsOnOwnerVerdict(
  tx: Tx,
  input: { taskId: string; scope: OwnerVerdictScope },
): Promise<FindingRow[]> {
  const { scope } = input;
  const keepCarried = scope.kind === "result" && scope.liveCarry === "keep_open";
  // The live-carry check and the close hints share one statement.
  const sourceCarry =
    scope.kind === "result"
      ? sql<boolean>`exists (${tx
          .select({ id: validationFindings.id })
          .from(validationFindings)
          .innerJoin(validations, eq(validations.id, validationFindings.validationId))
          .where(
            and(
              eq(validations.taskId, input.taskId),
              eq(validations.kind, "result"),
              eq(validations.attemptId, scope.attemptId),
              eq(validationFindings.status, "open"),
              isNotNull(validationFindings.carriedToTaskId),
            ),
          )})`
      : sql<boolean>`false`;
  const closeHintRows = tx
    .select({ id: validationFindings.id })
    .from(validationFindings)
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .where(
      and(
        eq(validationFindings.status, "open"),
        scope.kind === "plan"
          ? and(eq(validations.taskId, input.taskId), eq(validations.kind, "plan"))
          : or(
              and(
                eq(validations.taskId, input.taskId),
                eq(validations.kind, "result"),
                eq(validations.attemptId, scope.attemptId),
                keepCarried ? isNull(validationFindings.carriedToTaskId) : undefined,
              ),
              eq(validationFindings.carriedToTaskId, input.taskId),
              earlierAttemptMinorFindings(input.taskId, {
                targetKind: "result",
                attemptId: scope.attemptId,
              }),
            ),
      ),
    );
  const [hints] = await tx
    .select({
      sourceCarry,
      closeIds: sql<
        string[]
      >`(select coalesce(array_agg(close_hints.id), '{}'::text[]) from (${closeHintRows}) as close_hints)`,
    })
    .from(sql`(SELECT 1) AS owner_verdict_hints`);
  if (hints?.sourceCarry && !keepCarried) throw new McpToolError("finding_lineage_has_live_carry");
  const closeHints = (hints?.closeIds ?? []).map((id) => ({ id }));
  const pendingFindings =
    scope.kind === "plan"
      ? await findingsForTask(tx, {
          taskId: input.taskId,
          kind: "plan",
          openOnly: true,
          pendingOnly: true,
        })
      : await pendingDecisionsForTask(tx, input.taskId);
  const pendingRootIds = [
    ...new Set(
      pendingFindings
        .filter(
          (finding) =>
            !keepCarried ||
            finding.carriedToTaskId === null ||
            finding.carriedToTaskId === input.taskId,
        )
        .map((finding) => finding.lineageRootFindingId),
    ),
  ];
  const closeIds = closeHints.map((row) => row.id);
  const decisionIds =
    pendingRootIds.length === 0
      ? []
      : (
          await tx
            .select({ id: findingDecisions.id })
            .from(findingDecisions)
            .where(inArray(findingDecisions.findingId, pendingRootIds))
        ).map((row) => row.id);
  const intentHints =
    closeIds.length === 0 && decisionIds.length === 0
      ? []
      : await tx
          .select({
            id: ownerNotificationIntents.id,
            decisionId: ownerNotificationIntents.decisionId,
          })
          .from(ownerNotificationIntents)
          .where(
            or(
              closeIds.length === 0
                ? undefined
                : inArray(ownerNotificationIntents.findingId, closeIds),
              decisionIds.length === 0
                ? undefined
                : inArray(ownerNotificationIntents.decisionId, decisionIds),
            ),
          );
  const notificationIds = [
    ...new Set(intentHints.map((intent) => `finding-decision:${intent.decisionId}`)),
  ];
  const pendingInputs =
    notificationIds.length === 0
      ? []
      : await tx
          .select({
            id: pendingAgentInputs.id,
            deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
            sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
          })
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.notificationId, notificationIds))
          .orderBy(pendingAgentInputs.id)
          .for("update");
  const findingOwnerIds = [...new Set([...closeIds, ...pendingRootIds])].sort();
  const findingOwners =
    findingOwnerIds.length === 0
      ? []
      : await tx
          .select({ finding: validationFindings })
          .from(validationFindings)
          .where(inArray(validationFindings.id, findingOwnerIds))
          .orderBy(validationFindings.id)
          .for("update");
  const intentIds = intentHints.map((intent) => intent.id).sort();
  const intents =
    intentIds.length === 0
      ? []
      : await tx
          .select()
          .from(ownerNotificationIntents)
          .where(inArray(ownerNotificationIntents.id, intentIds))
          .orderBy(ownerNotificationIntents.id)
          .for("update");

  await terminallyRemovePendingInputs(tx, {
    identities: pendingInputs.map(pendingInputTerminalRemovalIdentity),
    reason: "dropped",
    cause: "refused",
  });
  const now = new Date();
  const pendingRootIdSet = new Set(pendingRootIds);
  const resolvableRootIds = findingOwners
    .filter(
      (row) => pendingRootIdSet.has(row.finding.id) && row.finding.decisionStatus === "pending",
    )
    .map((row) => row.finding.id);
  if (resolvableRootIds.length > 0) {
    await tx
      .update(validationFindings)
      .set({ decisionStatus: "resolved", updatedAt: now })
      .where(
        and(
          inArray(validationFindings.id, resolvableRootIds),
          eq(validationFindings.decisionStatus, "pending"),
        ),
      );
  }
  const closeIdSet = new Set(closeIds);
  const toClose = findingOwners.filter(
    (row) => closeIdSet.has(row.finding.id) && row.finding.status === "open",
  );
  const closed =
    toClose.length === 0
      ? []
      : await tx
          .update(validationFindings)
          .set({ status: "closed", closedReason: "accepted", closedAt: now, updatedAt: now })
          .where(
            and(
              inArray(
                validationFindings.id,
                toClose.map((row) => row.finding.id),
              ),
              eq(validationFindings.status, "open"),
            ),
          )
          .returning();
  const openIntentIds = intents.filter((intent) => intent.consumedAt === null).map((i) => i.id);
  if (openIntentIds.length > 0) {
    await tx
      .update(ownerNotificationIntents)
      .set({ consumedAt: now })
      .where(
        and(
          inArray(ownerNotificationIntents.id, openIntentIds),
          isNull(ownerNotificationIntents.consumedAt),
        ),
      );
  }
  if (closed.length > 0 || resolvableRootIds.length > 0) {
    await resolveStaleMergeNotificationsForTask(tx, input.taskId);
  }
  return closed;
}

/** The last word on a finding's lineage, and who had it. */
export interface FindingNote {
  author: FindingDecisionRow["actorKind"];
  text: string;
}

/**
 * The latest note per lineage root: the comment on the newest decision of any
 * kind that carried one. While a finding waits on the owner that is the
 * agent's case for the decision or the dispute; once the owner has answered
 * it is their word — a rejection, an answer's note, a comment — and
 * a budget closure's system note reads the same way. Distinct from the
 * finding's own detail, which the validator wrote.
 */
export async function findingNotesForRoots(
  db: AppDb | Tx,
  rootIds: readonly string[],
): Promise<Map<string, FindingNote>> {
  const notes = new Map<string, FindingNote>();
  if (rootIds.length === 0) return notes;
  const rows = await db
    .select({
      findingId: findingDecisions.findingId,
      author: findingDecisions.actorKind,
      text: findingDecisions.comment,
    })
    .from(findingDecisions)
    .where(
      and(inArray(findingDecisions.findingId, [...rootIds]), isNotNull(findingDecisions.comment)),
    )
    .orderBy(desc(findingDecisions.seq));
  for (const row of rows) {
    if (row.text && !notes.has(row.findingId)) {
      notes.set(row.findingId, { author: row.author, text: row.text });
    }
  }
  return notes;
}

/**
 * One finding as every reading surface shows it: the row's own text and
 * status, its canonical entity ref, the lineage root's decision with repair-claim
 * freshness applied to decisionStatus, and the lineage's latest note. Raw
 * lineage decisions remain authoritative for gates and audit history. The
 * findings drawer, the composer's decision cards and the task snapshot's live
 * rows all read this projection; they differ in which findings they ask for
 * and which fields they keep, never in how a field is derived.
 */
export interface FindingView {
  id: string;
  validationId: string;
  lineageRootFindingId: string;
  ref: string;
  severity: ValidationItem["severity"];
  title: string;
  detail: string | null;
  path: string | null;
  status: "open" | "closed";
  closedReason: FindingRow["closedReason"];
  decision: FindingRow["decision"];
  decisionStatus: FindingRow["decisionStatus"];
  proposal: string | null;
  /** The owner's choices on a coordinator escalation, from the lineage root. */
  options: string[];
  note: FindingNote | null;
}

export type FindingViewSelector =
  | { validationIds: readonly string[] }
  | { findingIds: readonly string[] };

/** Ordered by pass number, then position: reading order across a target. */
export async function findingViews(
  db: AppDb | Tx,
  selector: FindingViewSelector,
): Promise<FindingView[]> {
  const predicate =
    "validationIds" in selector
      ? selector.validationIds.length === 0
        ? null
        : inArray(validationFindings.validationId, [...selector.validationIds])
      : selector.findingIds.length === 0
        ? null
        : inArray(validationFindings.id, [...selector.findingIds]);
  if (!predicate) return [];
  const lineageRoot = alias(validationFindings, "lineage_root_finding");
  const rows = await db
    .select({
      id: validationFindings.id,
      validationId: validationFindings.validationId,
      lineageRootFindingId: validationFindings.lineageRootFindingId,
      position: validationFindings.position,
      validationNumber: validations.number,
      projectSlug: projects.slug,
      severity: validationFindings.severity,
      title: validationFindings.title,
      detail: validationFindings.detail,
      path: validationFindings.path,
      status: validationFindings.status,
      closedReason: validationFindings.closedReason,
      decision: lineageRoot.decision,
      decisionStatus: lineageRoot.decisionStatus,
      hasCurrentRepairClaim: sql<boolean>`${exists(
        db
          .select({ one: sql`1` })
          .from(findingDecisions)
          .where(
            and(
              eq(findingDecisions.findingId, lineageRoot.id),
              eq(findingDecisions.actorKind, "coordinator"),
              eq(findingDecisions.decision, "fixed"),
              gte(findingDecisions.createdAt, validationFindings.createdAt),
            ),
          ),
      )}`,
      proposal: lineageRoot.proposal,
      options: lineageRoot.decisionOptions,
    })
    .from(validationFindings)
    .innerJoin(lineageRoot, eq(lineageRoot.id, validationFindings.lineageRootFindingId))
    .innerJoin(validations, eq(validations.id, validationFindings.validationId))
    .innerJoin(projects, eq(projects.id, validations.projectId))
    .where(predicate)
    .orderBy(asc(validations.number), asc(validationFindings.position));
  const notes = await findingNotesForRoots(
    db,
    rows.map((row) => row.lineageRootFindingId),
  );
  return rows.map((row) => ({
    id: row.id,
    validationId: row.validationId,
    lineageRootFindingId: row.lineageRootFindingId,
    ref: formatValidationFindingRef(row.projectSlug, row.validationNumber, row.position + 1),
    severity: row.severity,
    title: row.title,
    detail: row.detail,
    path: row.path,
    // A pre-lineage row carries no status; it was never closed.
    status: row.status ?? "open",
    closedReason: row.closedReason,
    decision: row.decision,
    // A successor needs its own repair claim; the root keeps the lineage audit.
    decisionStatus:
      row.status === "open" &&
      row.decision === "fixed" &&
      row.decisionStatus === "resolved" &&
      !row.hasCurrentRepairClaim
        ? "none"
        : row.decisionStatus,
    proposal: row.proposal,
    options: row.options ?? [],
    note: notes.get(row.lineageRootFindingId) ?? null,
  }));
}
