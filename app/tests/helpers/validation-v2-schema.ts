import { eq, max } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { decideFinding, findingsAwaitingCoordinatorDecision } from "@/server/engine/findings";
import {
  agents,
  findingDecisions,
  tasks,
  validationFindings,
  validationPurposeEnum,
  validationRounds,
  validations,
  validationTargetKindEnum,
  type FindingDecision,
  type FindingDecisionActorKind,
  type ValidationFindingClosedReason,
  type ValidationFindingDecision,
  type ValidationFindingDecisionStatus,
  type ValidationFindingStatus,
  type ValidationItem,
  type ValidationKind,
  type ValidationPurpose,
  type ValidationRequesterKind,
  type ValidationRoundStatus,
  type ValidationStatus,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { formatValidationFindingRef } from "@/lib/unc-ref";
import { createValidatorTopology, scaffoldTask, type ScaffoldResult } from "./fixtures";
import { connectTestRuntime, createTestRuntime } from "./runtime-fixtures";
import { seedSubmittedResultV2 } from "./result-fixtures";
import { TEST_EXECUTION_IDENTITY } from "./runtime-signal";

export type SeedValidationRoundTarget =
  | {
      targetKind: (typeof validationTargetKindEnum)[0];
      planId: string;
      resultId?: never;
      attemptId?: never;
    }
  | {
      targetKind: (typeof validationTargetKindEnum)[1];
      planId?: never;
      resultId: string;
      attemptId: string;
    };

export interface SeedValidationPassInput {
  kind: ValidationKind;
  status?: ValidationStatus;
  requestedRoleId: string;
  requestedRoleSlug: string;
  purpose: ValidationPurpose;
  isReverification: boolean;
  requesterKind: ValidationRequesterKind;
  requestedByAgentId?: number | null;
  requesterUserId?: string | null;
  requesterTaskId?: string | null;
  validatorAgentId?: number | null;
  validatorExecutionGeneration?: number;
  automatic?: boolean;
  result?: string | null;
  unavailableCode?: string | null;
  unavailableReason?: string | null;
  commandId?: string | null;
  deliveredAt?: Date | null;
  completedAt?: Date | null;
}

export interface SeedValidationRoundInput {
  target: SeedValidationRoundTarget;
  passes: readonly SeedValidationPassInput[];
  status?: ValidationRoundStatus;
  settlementReason?: string | null;
  noticeSentAt?: Date | null;
  openedAt?: Date;
  settledAt?: Date | null;
}

export interface SeededValidationPass {
  id: string;
  number: number;
}

export interface SeededValidationRound {
  roundId: string;
  passes: SeededValidationPass[];
}

/** Seed one lifecycle round and all of its validator passes in one transaction. */
export function seedValidationRound(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedValidationRoundInput,
): Promise<SeededValidationRound> {
  return db.transaction(async (tx) => {
    const roundId = ulid();
    const roundStatus = input.status ?? "running";
    await tx.insert(validationRounds).values({
      id: roundId,
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      targetKind: input.target.targetKind,
      planId: input.target.planId ?? null,
      resultId: input.target.resultId ?? null,
      attemptId: input.target.attemptId ?? null,
      status: roundStatus,
      settlementReason: input.settlementReason ?? null,
      noticeSentAt: input.noticeSentAt ?? null,
      openedAt: input.openedAt,
      settledAt: input.settledAt ?? (roundStatus === "settled" ? new Date() : null),
    });

    const seededPasses: SeededValidationPass[] = [];
    for (const pass of input.passes) {
      const id = ulid();
      const serial = await allocateTaskOwnedProjectSerial(tx, scaffold.taskId, "validation");
      const status = pass.status ?? "running";
      const completedAt =
        pass.completedAt ?? (status === "queued" || status === "running" ? null : new Date());
      await tx.insert(validations).values({
        id,
        projectId: scaffold.projectId,
        number: serial.number,
        taskId: scaffold.taskId,
        planId: input.target.planId ?? null,
        roundId,
        attemptId: input.target.attemptId ?? null,
        kind: pass.kind,
        status,
        result: pass.result ?? null,
        automatic: pass.automatic ?? false,
        validatorAgentId: pass.validatorAgentId ?? null,
        validatorExecutionGeneration: pass.validatorExecutionGeneration ?? 0,
        requestedRoleId: pass.requestedRoleId,
        requestedRoleSlug: pass.requestedRoleSlug,
        isReverification: pass.isReverification,
        purpose: pass.purpose,
        unavailableCode: pass.unavailableCode ?? null,
        unavailableReason: pass.unavailableReason ?? null,
        commandId: pass.commandId ?? `fixture-validation-pass:${id}`,
        deliveredAt: pass.deliveredAt ?? null,
        requesterKind: pass.requesterKind,
        requestedByAgentId: pass.requestedByAgentId ?? null,
        requesterUserId: pass.requesterUserId ?? null,
        requesterTaskId: pass.requesterTaskId ?? null,
        completedAt,
      });
      seededPasses.push({ id, number: serial.number });
    }
    return { roundId, passes: seededPasses };
  });
}

export interface SeedFindingDecisionInput {
  seq?: number;
  decision: FindingDecision;
  actorKind: FindingDecisionActorKind;
  actorUserId?: string | null;
  actorAgentId?: number | null;
  comment?: string | null;
  authorizedChange?: string | null;
}

export interface SeedValidationFindingInput {
  validationId: string;
  id?: string;
  position?: number;
  attemptId?: string | null;
  submittedHeadSha?: string | null;
  severity?: ValidationItem["severity"];
  title?: string;
  detail?: string | null;
  path?: string | null;
  status?: ValidationFindingStatus | null;
  closedReason?: ValidationFindingClosedReason | null;
  decision?: ValidationFindingDecision | null;
  decisionStatus?: ValidationFindingDecisionStatus | null;
  proposal?: string | null;
  /** The coordinator's choices on an escalation. */
  decisionOptions?: string[] | null;
  authorizedChange?: string | null;
  supersedesFindingId?: string | null;
  lineageRootFindingId?: string | null;
  reverifyValidationId?: string | null;
  commandId?: string | null;
  decisions?: readonly SeedFindingDecisionInput[];
}

export interface SeededValidationFinding {
  findingId: string;
  decisionIds: string[];
}

/** Seed one finding projection plus its append-only decision history. */
export function seedValidationFinding(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedValidationFindingInput,
): Promise<SeededValidationFinding> {
  return db.transaction(async (tx) => {
    const [validation] = await tx
      .select({ projectId: validations.projectId, taskId: validations.taskId })
      .from(validations)
      .where(eq(validations.id, input.validationId))
      .limit(1);
    if (
      !validation ||
      validation.projectId !== scaffold.projectId ||
      validation.taskId !== scaffold.taskId
    ) {
      throw new Error("finding validation does not belong to the scaffold task");
    }
    const [positionRow] = await tx
      .select({ position: max(validationFindings.position) })
      .from(validationFindings)
      .where(eq(validationFindings.validationId, input.validationId));
    const findingId = input.id ?? ulid();
    const status = input.status === undefined ? "open" : input.status;
    await tx.insert(validationFindings).values({
      id: findingId,
      projectId: scaffold.projectId,
      validationId: input.validationId,
      attemptId: input.attemptId ?? null,
      submittedHeadSha: input.submittedHeadSha ?? null,
      position: input.position ?? (positionRow?.position ?? -1) + 1,
      severity: input.severity ?? "MAJOR",
      title: input.title ?? "Validation fixture finding",
      detail: input.detail ?? null,
      path: input.path ?? null,
      status,
      closedReason: input.closedReason ?? null,
      decision: input.decision ?? null,
      decisionStatus: input.decisionStatus === undefined ? "none" : input.decisionStatus,
      proposal: input.proposal ?? null,
      decisionOptions: input.decisionOptions ?? null,
      authorizedChange: input.authorizedChange ?? null,
      supersedesFindingId: input.supersedesFindingId ?? null,
      lineageRootFindingId: input.lineageRootFindingId ?? findingId,
      reverifyValidationId: input.reverifyValidationId ?? null,
      closedAt: status === "closed" ? new Date() : null,
      updatedAt: new Date(),
      commandId: input.commandId ?? `fixture-finding:${findingId}`,
    });

    const decisionIds: string[] = [];
    for (const [index, decision] of (input.decisions ?? []).entries()) {
      const decisionId = ulid();
      await tx.insert(findingDecisions).values({
        id: decisionId,
        findingId,
        projectId: scaffold.projectId,
        seq: decision.seq ?? index + 1,
        decision: decision.decision,
        actorKind: decision.actorKind,
        actorUserId: decision.actorUserId ?? null,
        actorAgentId: decision.actorAgentId ?? null,
        comment: decision.comment ?? null,
        authorizedChange: decision.authorizedChange ?? null,
      });
      decisionIds.push(decisionId);
    }
    return { findingId, decisionIds };
  });
}

export interface SeedPendingDecisionFindingInput {
  validationId: string;
  validatorAgentId: number;
  severity?: ValidationItem["severity"];
  title?: string;
  proposal?: string;
  /** Defaults to the proposal as option 1 and keeping the scope as option 2. */
  options?: string[];
}

/** The coordinator's choices a seeded escalation offers. */
function seededOptions(input: { proposal?: string; options?: string[] }): string[] {
  return (
    input.options ?? [input.proposal ?? "Make the proposed change.", "Keep the current scope."]
  );
}

/** Seed an open finding waiting for its owner: the coordinator's escalation with its options. */
export function seedPendingDecisionFinding(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedPendingDecisionFindingInput,
): Promise<SeededValidationFinding> {
  return seedValidationFinding(db, scaffold, {
    validationId: input.validationId,
    severity: input.severity,
    title: input.title,
    proposal: input.proposal,
    decisionStatus: "pending",
    decisionOptions: seededOptions(input),
    decisions: [
      {
        decision: "needs_decision",
        actorKind: "coordinator",
        actorAgentId: scaffold.coordinator.id,
        comment: input.proposal,
      },
    ],
  });
}

export interface SeedSupersededPendingDecisionFindingInput {
  originalValidationId: string;
  successorValidationId: string;
  validatorAgentId: number;
  severity?: ValidationItem["severity"];
  title?: string;
  proposal?: string;
  options?: string[];
}

export interface SeededSupersededPendingDecisionFinding {
  lineageRootFindingId: string;
  successorFindingId: string;
  decisionId: string;
}

/** Seed a live successor whose closed lineage root still owns a pending decision. */
export async function seedSupersededPendingDecisionFinding(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedSupersededPendingDecisionFindingInput,
): Promise<SeededSupersededPendingDecisionFinding> {
  const root = await seedValidationFinding(db, scaffold, {
    validationId: input.originalValidationId,
    severity: input.severity,
    title: input.title,
    proposal: input.proposal,
    status: "closed",
    closedReason: "superseded",
    decisionStatus: "pending",
    reverifyValidationId: input.successorValidationId,
    decisionOptions: seededOptions(input),
    decisions: [
      {
        decision: "needs_decision",
        actorKind: "coordinator",
        actorAgentId: scaffold.coordinator.id,
        comment: input.proposal,
      },
    ],
  });
  const successor = await seedValidationFinding(db, scaffold, {
    validationId: input.successorValidationId,
    severity: input.severity,
    title: input.title,
    supersedesFindingId: root.findingId,
    lineageRootFindingId: root.findingId,
  });
  const decisionId = root.decisionIds[0];
  if (!decisionId) throw new Error("pending decision fixture did not create its history row");
  return {
    lineageRootFindingId: root.findingId,
    successorFindingId: successor.findingId,
    decisionId,
  };
}

export interface SeedFindingReverificationPassInput {
  findingId: string;
  target: SeedValidationRoundTarget;
  pass: Omit<SeedValidationPassInput, "purpose" | "isReverification">;
  roundStatus?: ValidationRoundStatus;
}

/** Seed a re-verification pass and bind the finding to that exact pass. */
export async function seedFindingReverificationPass(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedFindingReverificationPassInput,
): Promise<SeededValidationRound & { validationId: string }> {
  const round = await seedValidationRound(db, scaffold, {
    target: input.target,
    status: input.roundStatus,
    passes: [
      {
        ...input.pass,
        purpose: validationPurposeEnum[1],
        isReverification: true,
      },
    ],
  });
  const validationId = round.passes[0]?.id;
  if (!validationId) throw new Error("re-verification fixture did not create a pass");
  const [finding] = await db
    .update(validationFindings)
    .set({ reverifyValidationId: validationId, updatedAt: new Date() })
    .where(eq(validationFindings.id, input.findingId))
    .returning({ id: validationFindings.id });
  if (!finding) throw new Error("re-verification fixture finding is missing");
  return { ...round, validationId };
}

export interface ValidationPassOffsets {
  plan?: number;
  result?: number;
}

/** Put a task at an exact plan and/or Result validation budget offset. */
export async function setValidationPassOffsets(
  db: AppDb,
  taskId: string,
  offsets: ValidationPassOffsets,
): Promise<void> {
  for (const value of [offsets.plan, offsets.result]) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new Error("validation pass offsets must be non-negative integers");
    }
  }
  const [task] = await db
    .update(tasks)
    .set({
      planValidationPassOffset: offsets.plan,
      resultValidationPassOffset: offsets.result,
    })
    .where(eq(tasks.id, taskId))
    .returning({ id: tasks.id });
  if (!task) throw new Error("validation pass offset task is missing");
}

export interface DeliveredValidationRoundFixture {
  scaffold: ScaffoldResult;
  roundId: string;
  coordinator: typeof agents.$inferSelect;
  validatorAgentId: number;
  passIds: string[];
  /** When the round settled — one minute after its findings were reported. */
  settledAt: Date;
  /** When a finding seeded through `seedReportedFinding` is dated. */
  reportedAt: Date;
}

/**
 * A task whose settled Result validation round has already been delivered to an
 * idle coordinator on a connected runtime: everything the unaddressed-findings
 * reminder needs except the findings themselves.
 *
 * `passes` seeds that many validator passes, so a test can report a finding on
 * one pass while another is notionally still running — the shape that makes a
 * repair delegated BEFORE settlement possible.
 */
export async function seedDeliveredResultValidationRound(
  db: AppDb,
  opts: { taskSlug?: string; passes?: number } = {},
): Promise<DeliveredValidationRoundFixture> {
  const scaffold = await scaffoldTask(db, {
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "idle",
    ...(opts.taskSlug === undefined ? {} : { taskSlug: opts.taskSlug }),
  });
  const topology = await createValidatorTopology(db, scaffold, { count: 1 });
  const validator = topology.validators[0];
  if (!validator) throw new Error("validator fixture missing");
  const result = await seedSubmittedResultV2(db, scaffold.taskId);

  const reportedAt = new Date(Date.now() - 10 * 60_000);
  const settledAt = new Date(reportedAt.getTime() + 60_000);
  const round = await seedValidationRound(db, scaffold, {
    target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
    status: "settled",
    settledAt,
    noticeSentAt: settledAt,
    passes: Array.from({ length: opts.passes ?? 1 }, () => ({
      kind: "result" as const,
      status: "completed" as const,
      validatorAgentId: validator.agent.id,
      requestedRoleId: validator.roleId,
      requestedRoleSlug: validator.roleName,
      purpose: "fresh" as const,
      isReverification: false,
      requesterKind: "system" as const,
    })),
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: scaffold.accountId,
  });
  await connectTestRuntime(db, runtimeId);
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.id, scaffold.coordinator.id));
  const [coordinator] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, scaffold.coordinator.id))
    .limit(1);
  if (!coordinator) throw new Error("coordinator missing");

  return {
    scaffold,
    roundId: round.roundId,
    coordinator,
    validatorAgentId: validator.agent.id,
    passIds: round.passes.map((pass) => pass.id),
    settledAt,
    reportedAt,
  };
}

/** One open finding on the fixture's first pass, dated at `reportedAt`. */
export async function seedReportedFinding(
  db: AppDb,
  fixture: DeliveredValidationRoundFixture,
  over: Partial<SeedValidationFindingInput> = {},
): Promise<string> {
  const validationId = over.validationId ?? fixture.passIds[0];
  if (!validationId) throw new Error("pass fixture missing");
  const seeded = await seedValidationFinding(db, fixture.scaffold, {
    title: "Bound the retry loop",
    ...over,
    validationId,
  });
  await db
    .update(validationFindings)
    .set({ createdAt: fixture.reportedAt })
    .where(eq(validationFindings.id, seeded.findingId));
  return seeded.findingId;
}

/**
 * Answer every open finding of one kind the way a coordinator does before it
 * resubmits. Submission refuses otherwise, so a fixture that walks a task
 * through a revise-and-resubmit loop has to record these.
 */
export async function decideOpenFindingsAsCoordinator(
  db: AppDb,
  input: { taskId: string; kind: "plan" | "result"; coordinatorAgentId: number },
): Promise<void> {
  const open = await findingsAwaitingCoordinatorDecision(db, {
    taskId: input.taskId,
    kind: input.kind,
  });
  for (const finding of open) {
    await decideFinding(db, {
      findingId: finding.id,
      decision: "fixed",
      actor: { kind: "coordinator", agentId: input.coordinatorAgentId },
      commandId: `test:coordinator-fixed:${finding.id}`,
    });
  }
}

export interface SeedSettledRoundFindingInput {
  target: SeedValidationRoundTarget;
  severity: "MAJOR" | "MINOR";
  requesterKind?: "system" | "goalie";
}

/**
 * A settled round on an earlier target holding one open finding, reported by
 * a fresh validator whose role the caller can request for the next round.
 */
export async function seedSettledRoundFinding(
  db: AppDb,
  scaffold: ScaffoldResult,
  input: SeedSettledRoundFindingInput,
) {
  const validator = (await createValidatorTopology(db, scaffold, { count: 1 })).validators[0];
  if (!validator) throw new Error("validator missing");
  const round = await seedValidationRound(db, scaffold, {
    target: input.target,
    status: "settled",
    passes: [
      {
        kind: input.target.targetKind,
        status: "completed",
        requestedRoleId: validator.roleId,
        requestedRoleSlug: validator.roleName,
        requesterKind: input.requesterKind ?? "system",
        purpose: "fresh",
        isReverification: false,
      },
    ],
  });
  const pass = round.passes[0];
  if (!pass) throw new Error("earlier pass missing");
  const finding = await seedValidationFinding(db, scaffold, {
    validationId: pass.id,
    severity: input.severity,
    decision: "fix",
    title: "Earlier finding",
    decisionStatus: "none",
    ...(input.target.targetKind === "result" ? { attemptId: input.target.attemptId } : {}),
  });
  return {
    validator,
    findingId: finding.findingId,
    ref: formatValidationFindingRef(scaffold.projectSlug, pass.number, 1),
  };
}

/** The coordinator decides the finding, then an owner comment asks it to decide again. */
export async function reopenFindingWithOwnerComment(
  db: AppDb,
  scaffold: ScaffoldResult,
  findingId: string,
  decision: "fixed" | "wont_fix",
): Promise<void> {
  await decideFinding(db, {
    findingId,
    commandId: `test:coordinator-${decision}:${findingId}`,
    actor: { kind: "coordinator", agentId: scaffold.coordinator.id },
    decision,
    comment: "Handled in the replacement.",
  });
  await decideFinding(db, {
    findingId,
    commandId: `test:owner-comment:${findingId}`,
    actor: { kind: "user", userId: scaffold.userId },
    decision: "comment",
    comment: "Please look at this again.",
  });
}
