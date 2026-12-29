import { fixtureExecution } from "../helpers/fixtures";
import { fixtureCodePin } from "../helpers/fixtures";
import * as dbTime from "@/server/task-state/time";
import { formatTaskRef } from "@/lib/unc-ref";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { childStatusInputIsCurrent } from "@/server/engine/child-status-inputs";
import { deliverChildStatusNotice } from "@/server/engine/child-status-notice";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import { resultAcceptOutcomeInFlight } from "@/server/engine/result-accept-outcome-notice";
import { findCommittedCommand } from "@/server/task-state/command-outcome";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { killEffect } from "@/server/task-state/effects/lease";
import { flushBackgroundWork } from "@/server/engine/background";
import { seedManagerWorkflow, setProjectManagerRole } from "@/server/engine/manager-workflow";
import { must } from "../helpers/assert";
/* eslint-disable @typescript-eslint/no-restricted-types -- MCP capture server callback erasure */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  taskStates,
  artifacts,
  diffSnapshots,
  fileBlobs,
  events,
  memories,
  memoryKinds,
  memoryStages,
  pendingAgentInputs,
  projects,
  projectGitRemotes,
  runtimes,
  resultAttempts,
  resultItems,
  resultReviews,
  taskEffects,
  tasks,
  todos,
  validationFindings,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  closeOrdinaryFindingsOnAcceptance,
  reportFinding,
  updateFinding,
  validationTargetGateState,
} from "@/server/engine/findings";
import { externalAcceptanceFindingGuard } from "@/server/engine/results/provider-merge-reconciliation";
import {
  acceptResultAttempt,
  assertGoalChildResultReviewAuthority,
  requestGoalChildResultChanges,
} from "@/server/engine/results/review";
import { submitResult } from "@/server/engine/results/service";
import { addedLineRefs } from "@/server/engine/results/diff-entity-refs";
import { formatDiffEntityRefRefusal } from "@/server/engine/messages";
import { indexArchive } from "@/server/engine/diff-snapshots/archive";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { setFileStorageForTests } from "@/server/storage";
import type { SnapshotManifest } from "@/lib/diff-snapshot";
import JSZip from "jszip";
import { createHash, randomUUID } from "node:crypto";
import { completeValidationPass } from "@/server/engine/validation";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import { GOALIE_LIVE_AGENT_CAP, liveGoalAgentIds } from "@/server/engine/goal-validator-instances";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
import { errText, okJson, type RunTool } from "@/server/mcp/register-tools";
import { recordGoalChildBranchHead } from "@/server/engine/results/goal-branch-head";
import { isRuntimeConnected, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  childStatusEffects,
  makeWorkerValidator,
  scaffoldTask,
  spendCoordinatorReviewDream,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  seedReplacementCarryScenario,
  seedReplacementResultValidation,
} from "../helpers/replacement-goal-child";
import {
  drainAllResultInputInvalidationIntents,
  seedGoalChildResultAtAttemptFive,
  seedSubmittedResult,
  seedSubmittedGoalChildResultV2,
} from "../helpers/result-fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  prepareProviderResultDocumentApplicationInTransaction,
  handleResultDocumentApplyEffect,
} from "@/server/engine/results/provider-document-application";
import { claimEffects } from "@/server/task-state/effects/claim";
import { analyzeTaskMemoryHeads } from "@/server/engine/memory/stage-apply";
import {
  repairResultMemoryConflicts,
  resultMemoryLease,
} from "@/server/engine/results/memory-application";
import * as memoryMaterialization from "@/server/engine/memory/conflict-materialization";
import { decideOpenFindingsAsCoordinator } from "../helpers/validation-v2-schema";
import {
  answerResultProbe,
  connectResultProbeRuntime,
  resultProbeConnected,
} from "../helpers/result-probe-runtime";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

beforeAll(async () => {
  const connection = await vi.importActual<typeof runtimeConnection>("@/server/runtime/connection");
  const commands = await vi.importActual<typeof runtimeCommands>("@/server/runtime/commands");
  vi.mocked(isRuntimeConnected).mockImplementation(
    resultProbeConnected(connection.isRuntimeConnected),
  );
  checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
    answerResultProbe(commands.sendRuntimeCommand),
  );
});

/** Record a coordinator commit; the coordinator's runtime is connected to submit it. */
async function commitArtifact(db: TestDb, fixture: ScaffoldResult, sha: string) {
  await connectResultProbeRuntime(db, fixture.coordinator.id);
  const [coordinator] = await db
    .select({ branch: agents.branchName })
    .from(agents)
    .where(eq(agents.id, fixture.coordinator.id));
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, fixture.taskId)),
    id: ulid(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "Result v2 head",
    refData: { branch: coordinator?.branch ?? "main", sha, message: "Result v2 head" },
  });
  await spendCoordinatorReviewDream(db, fixture);
}

async function completePass(db: TestDb, fixture: ScaffoldResult, passId: string) {
  const [pass] = await db.select().from(validations).where(eq(validations.id, passId));
  if (!pass?.assignmentTodoId || !fixture.worker) throw new Error("validation pass incomplete");
  return completeValidationPass(db, {
    validationId: pass.id,
    todoId: pass.assignmentTodoId,
    summary: "Validation complete.",
    senderAgentId: fixture.worker.id,
    senderWire: fixture.worker.wireName,
    commandId: `complete:${pass.id}`,
  });
}

interface ValidatorToolResponse {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

type ValidatorToolHandler = (
  input: Record<string, string | boolean | string[]>,
  extra?: { requestId: string },
) => Promise<ValidatorToolResponse>;

function validatorHandlersFor(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof seedReplacementCarryScenario>>,
  validator: { id: number; wireName: string } = {
    id: fixture.replacementValidatorAgentId,
    wireName: fixture.replacement.worker?.wireName ?? "worker",
  },
) {
  const handlers = new Map<string, ValidatorToolHandler>();
  const server = {
    registerTool: (name: string, _meta: object, handler: ValidatorToolHandler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const runTool: RunTool = async (_name, _input, fn) => {
    try {
      return okJson((await fn()) as never);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
  registerValidatorTools(
    server,
    db,
    buildMcpSession(fixture.replacement, "worker", {
      agent: {
        id: validator.id,
        wireName: validator.wireName,
        roleId: fixture.replacement.workerRoleId,
        isValidator: true,
        state: "working",
        runtimeId: fixture.runtimeId,
      },
    }),
    runTool,
  );
  return handlers;
}

function validatorToolError(response: ValidatorToolResponse | undefined): string | undefined {
  if (!response?.content[0]) return undefined;
  return (JSON.parse(response.content[0].text) as { error?: string }).error;
}

/**
 * The replacement's first Result re-verification is a goalie pass on the
 * child-owned validator. That pass raises a new MAJOR
 * finding, so the finding's requester is the goal while its reviewer lives on
 * the child. The goalie then requests changes and the coordinator marks it fixed.
 */
async function seedChildOwnedGoalieFinding(db: TestDb) {
  const fixture = await seedReplacementCarryScenario(db);
  const identity = {
    taskId: fixture.replacement.taskId,
    projectId: fixture.replacement.projectId,
    coordinatorAgentId: fixture.replacement.coordinator.id,
    executionGeneration: 0,
  };
  await commitArtifact(db, fixture.replacement, "c".repeat(40));
  await decideOpenFindingsAsCoordinator(db, {
    taskId: fixture.replacement.taskId,
    kind: "result",
    coordinatorAgentId: fixture.replacement.coordinator.id,
  });
  const first = await submitResult(db, identity, {
    commandId: "child-owned-goalie:first",
    summary: "First replacement attempt",
    include: [],
  });
  const [firstPass] = await db
    .select()
    .from(validations)
    .where(eq(validations.attemptId, first.attemptId));
  if (!firstPass) throw new Error("first replacement re-verification is missing");
  expect(firstPass).toMatchObject({
    taskId: fixture.replacement.taskId,
    purpose: "reverify",
    requesterKind: "goalie",
    requesterTaskId: fixture.goal.taskId,
    validatorAgentId: fixture.replacementValidatorAgentId,
  });
  const raised = await reportFinding(db, {
    validationId: firstPass.id,
    callerAgentId: fixture.replacementValidatorAgentId,
    commandId: "child-owned-goalie:raise",
    severity: "MAJOR",
    title: "The repair drops the migration index",
  });
  for (const [name, finding] of [
    ["fix", fixture.findings.fix],
    ["approve", fixture.findings.approveChange],
  ] as const) {
    await updateFinding(db, {
      findingId: finding.findingId,
      callerAgentId: fixture.replacementValidatorAgentId,
      commandId: `child-owned-goalie:resolve-${name}`,
      outcome: "resolved",
    });
  }
  await completePass(db, fixture.replacement, firstPass.id);
  await requestGoalChildResultChanges(db, {
    taskId: fixture.replacement.taskId,
    resultId: first.resultId,
    attemptId: first.attemptId,
    goalTaskId: fixture.goal.taskId,
    goalieAgentId: fixture.goal.coordinator.id,
    targetCoordinatorAgentId: fixture.replacement.coordinator.id,
    feedback: "Repair the migration index finding.",
    commandId: "child-owned-goalie:request-changes",
    goalieProcess: {
      executionGeneration: fixture.goalieSession.executionGeneration,
      spawnIncarnationId: null,
    },
  });
  await commitArtifact(db, fixture.replacement, "e".repeat(40));
  await decideOpenFindingsAsCoordinator(db, {
    taskId: fixture.replacement.taskId,
    kind: "result",
    coordinatorAgentId: fixture.replacement.coordinator.id,
  });
  const resubmit = () =>
    submitResult(db, identity, {
      commandId: "child-owned-goalie:second",
      summary: "Second replacement attempt",
      include: [],
    });
  return { fixture, firstPass, raised, resubmit };
}

describe("Result validation v2 flow", () => {
  it("re-verifies a repaired attempt, settles before publication, and admits user acceptance", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!fixture.worker) throw new Error("validator fixture missing");
      await makeWorkerValidator(db, fixture.workerRoleId);
      await db
        .update(tasks)
        .set({ validationEffort: "medium" })
        .where(eq(tasks.id, fixture.taskId));
      await db
        .update(projects)
        .set({ memoryEnabled: false })
        .where(eq(projects.id, fixture.projectId));
      await commitArtifact(db, fixture, "a".repeat(40));

      const identity = {
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        coordinatorAgentId: fixture.coordinator.id,
        executionGeneration: 0,
      };
      const first = await submitResult(db, identity, {
        commandId: "result-v2:first",
        summary: "First attempt",
        include: [],
      });
      const [firstPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, first.attemptId));
      if (!firstPass) throw new Error("first validation pass missing");
      const finding = await reportFinding(db, {
        validationId: firstPass.id,
        callerAgentId: fixture.worker.id,
        commandId: "result-v2:finding",
        severity: "MAJOR",
        title: "Repair the Result",
      });
      expect(
        await validationTargetGateState(db, {
          taskId: fixture.taskId,
          roundId: firstPass.roundId ?? "",
          target: { targetKind: "result", attemptId: first.attemptId },
        }),
      ).toMatchObject({ open: false, refusalCode: "round_not_settled" });
      await completePass(db, fixture, firstPass.id);
      expect(
        (
          await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, first.attemptId))
        )[0]?.state,
      ).toBe("changes_requested");

      await commitArtifact(db, fixture, "b".repeat(40));
      await decideOpenFindingsAsCoordinator(db, {
        taskId: fixture.taskId,
        kind: "result",
        coordinatorAgentId: fixture.coordinator.id,
      });
      const second = await submitResult(db, identity, {
        commandId: "result-v2:second",
        summary: "Repaired attempt",
        include: [],
      });
      const secondPasses = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, second.attemptId));
      // A repair round is re-verification ALONE. That pass already asks for the
      // broader review, so a fresh pass beside it would be the same request
      // twice, against the same attempt, to the same validator.
      expect(secondPasses.map((pass) => pass.purpose).sort()).toEqual(["reverify"]);
      const reverify = secondPasses.find((pass) => pass.purpose === "reverify");
      if (!reverify) throw new Error("repair round is incomplete");
      await updateFinding(db, {
        findingId: finding.id,
        callerAgentId: fixture.worker.id,
        commandId: "result-v2:resolved",
        outcome: "resolved",
      });
      expect(
        (
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, fixture.taskId), eq(events.eventType, "ResultReadyForReview")),
            )
        ).filter(
          (event) => (event.payload as { attemptId?: string }).attemptId === second.attemptId,
        ),
      ).toHaveLength(0);

      expect((await completePass(db, fixture, reverify.id)).settled).toBe(true);
      const [round] = await db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, reverify.roundId ?? ""));
      expect(round?.status).toBe("settled");
      const [secondAttempt] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, second.attemptId));
      expect(secondAttempt).toMatchObject({ state: "submitted", validationStanding: null });
      expect(
        await db.select().from(validationFindings).where(eq(validationFindings.id, finding.id)),
      ).toMatchObject([{ status: "closed", closedReason: "resolved" }]);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, fixture.taskId),
              eq(taskEffects.effectKind, "result_publish"),
              eq(taskEffects.target, second.attemptId),
            ),
          ),
      ).toHaveLength(1);

      expect(await resolveTaskState(db, fixture.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "deliverable",
      });
      expect(
        await externalAcceptanceFindingGuard(db, {
          taskId: fixture.taskId,
          attemptId: second.attemptId,
        }),
      ).toEqual({
        allowed: true,
        pendingDecisionRefs: [],
        blockingFindingRefs: [],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds a settled round for a MINOR finding the validator suggests an owner decide", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await scaffoldTask(db, {
        freezeGitExecution: true,
        taskStatus: "running",
        coordinatorState: "idle",
        workerState: "idle",
      });
      if (!fixture.worker) throw new Error("validator fixture missing");
      await makeWorkerValidator(db, fixture.workerRoleId);
      await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, fixture.taskId));
      await commitArtifact(db, fixture, "c".repeat(40));
      const result = await submitResult(
        db,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
          coordinatorAgentId: fixture.coordinator.id,
          executionGeneration: 0,
        },
        { commandId: "result-v2:minor", summary: "Decision scope", include: [] },
      );
      const [pass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, result.attemptId));
      if (!pass) throw new Error("validation pass missing");
      await reportFinding(db, {
        validationId: pass.id,
        callerAgentId: fixture.worker.id,
        commandId: "result-v2:minor-finding",
        severity: "MINOR",
        title: "Choose compatibility scope",
        needsDecision: true,
        proposal: "Keep the compatibility alias?",
      });
      const completion = await completePass(db, fixture, pass.id);
      expect(completion.settled).toBe(true);
      const gate = await validationTargetGateState(db, {
        taskId: fixture.taskId,
        roundId: completion.roundId,
        target: { targetKind: "result", attemptId: result.attemptId },
      });
      // A suggestion is no owner card: the gate has nothing pending, and the
      // settlement still holds the attempt for the coordinator to triage it.
      expect(gate).toMatchObject({ open: true, refusalCode: null, blockingFindings: [] });
      expect(gate.pendingDecisions).toEqual([]);
      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, result.attemptId));
      expect(attempt?.state).toBe("changes_requested");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-verifies carried fix and approved-change lineages on the replacement task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      await commitArtifact(db, fixture.replacement, "c".repeat(40));
      // The carried lineages keep the goalie's `fix` and `answer`: a
      // coordinator answering them records that it acted, nothing more.
      await decideOpenFindingsAsCoordinator(db, {
        taskId: fixture.replacement.taskId,
        kind: "result",
        coordinatorAgentId: fixture.replacement.coordinator.id,
      });
      const result = await submitResult(
        db,
        {
          taskId: fixture.replacement.taskId,
          projectId: fixture.replacement.projectId,
          coordinatorAgentId: fixture.replacement.coordinator.id,
          executionGeneration: 0,
        },
        { commandId: "replacement:first-result", summary: "Replacement repair", include: [] },
      );
      const passes = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, result.attemptId));
      expect(passes).toHaveLength(1);
      expect(passes[0]).toMatchObject({
        taskId: fixture.replacement.taskId,
        purpose: "reverify",
        validatorAgentId: fixture.replacementValidatorAgentId,
      });
      expect(passes[0]?.validatorAgentId).not.toBe(fixture.sourceValidatorAgentId);
      const [assignment] = await db
        .select({ content: todos.content })
        .from(todos)
        .where(eq(todos.id, passes[0]?.assignmentTodoId ?? ""));
      const refs = await formatValidationFindingIds(db, [
        fixture.findings.fix.findingId,
        fixture.findings.approveChange.findingId,
      ]);
      expect(assignment?.content).toContain(refs.get(fixture.findings.fix.findingId));
      expect(assignment?.content).toContain(refs.get(fixture.findings.approveChange.findingId));

      await updateFinding(db, {
        findingId: fixture.findings.fix.findingId,
        callerAgentId: fixture.replacementValidatorAgentId,
        commandId: "replacement:resolve-carried",
        outcome: "resolved",
      });
      expect(
        (
          await db
            .select({ status: validationFindings.status, reason: validationFindings.closedReason })
            .from(validationFindings)
            .where(eq(validationFindings.id, fixture.findings.fix.findingId))
        )[0],
      ).toEqual({ status: "closed", reason: "resolved" });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the current successor addressable on a replacement's second submission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      await commitArtifact(db, fixture.replacement, "d".repeat(40));
      const identity = {
        taskId: fixture.replacement.taskId,
        projectId: fixture.replacement.projectId,
        coordinatorAgentId: fixture.replacement.coordinator.id,
        executionGeneration: 0,
      };
      await decideOpenFindingsAsCoordinator(db, {
        taskId: fixture.replacement.taskId,
        kind: "result",
        coordinatorAgentId: fixture.replacement.coordinator.id,
      });
      const first = await submitResult(db, identity, {
        commandId: "replacement:still-present:first",
        summary: "First replacement attempt",
        include: [],
      });
      const [firstPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, first.attemptId));
      if (!firstPass) throw new Error("first replacement re-verification is missing");
      const update = await updateFinding(db, {
        findingId: fixture.findings.fix.findingId,
        callerAgentId: fixture.replacementValidatorAgentId,
        commandId: "replacement:still-present",
        outcome: "still_present",
        detail: "The parser boundary still accepts truncated input.",
      });
      if (!update.successor) throw new Error("carried finding successor is missing");
      expect(update.successor).toMatchObject({
        validationId: firstPass.id,
        attemptId: first.attemptId,
        lineageRootFindingId: fixture.findings.fix.findingId,
        supersedesFindingId: fixture.findings.fix.findingId,
      });
      expect(update.finding.carriedToTaskId).toBeNull();
      expect(update.successor.commandId).toBe("replacement:still-present");
      await updateFinding(db, {
        findingId: fixture.findings.approveChange.findingId,
        callerAgentId: fixture.replacementValidatorAgentId,
        commandId: "replacement:approved-change-fixed",
        outcome: "resolved",
      });
      await completePass(db, fixture.replacement, firstPass.id);
      await requestGoalChildResultChanges(db, {
        taskId: fixture.replacement.taskId,
        resultId: first.resultId,
        attemptId: first.attemptId,
        goalTaskId: fixture.goal.taskId,
        goalieAgentId: fixture.goal.coordinator.id,
        targetCoordinatorAgentId: fixture.replacement.coordinator.id,
        feedback: "Repair the finding that remains present.",
        commandId: "replacement:still-present:request-changes",
        goalieProcess: {
          executionGeneration: fixture.goalieSession.executionGeneration,
          spawnIncarnationId: null,
        },
      });
      expect(
        (
          await db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, first.attemptId))
        )[0]?.state,
      ).toBe("changes_requested");

      await commitArtifact(db, fixture.replacement, "e".repeat(40));
      await decideOpenFindingsAsCoordinator(db, {
        taskId: fixture.replacement.taskId,
        kind: "result",
        coordinatorAgentId: fixture.replacement.coordinator.id,
      });
      const second = await submitResult(db, identity, {
        commandId: "replacement:still-present:second",
        summary: "Second replacement attempt",
        include: [],
      });
      const [secondPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, second.attemptId));
      if (!secondPass) throw new Error("second replacement re-verification is missing");
      expect(secondPass.purpose).toBe("reverify");
      // A carried lineage has no exact reviewer on the replacement, so a fresh
      // instance of the replacement validator's role re-verifies it.
      const [replacementValidator, secondValidator] = await Promise.all(
        [fixture.replacementValidatorAgentId, secondPass.validatorAgentId ?? -1].map(
          async (id) => (await db.select().from(agents).where(eq(agents.id, id)))[0],
        ),
      );
      expect(secondValidator?.id).not.toBe(fixture.replacementValidatorAgentId);
      expect(secondValidator).toMatchObject({
        taskId: fixture.replacement.taskId,
        roleId: replacementValidator?.roleId,
      });
      const refs = await formatValidationFindingIds(db, [
        fixture.findings.fix.findingId,
        update.successor.id,
      ]);
      const successorRef = refs.get(update.successor.id);
      const predecessorRef = refs.get(fixture.findings.fix.findingId);
      const [secondAssignment] = await db
        .select({ content: todos.content })
        .from(todos)
        .where(eq(todos.id, secondPass.assignmentTodoId ?? ""));
      expect(secondAssignment?.content).toContain(`finding: ${successorRef ?? "missing"}`);
      expect(secondAssignment?.content).not.toContain(`finding: ${predecessorRef ?? "missing"}`);

      if (!secondValidator) throw new Error("second validator is missing");
      const response = await validatorHandlersFor(db, fixture, secondValidator).get(
        "update_finding",
      )?.(
        {
          ref: successorRef ?? "",
          outcome: "resolved",
          detail: "The second replacement attempt fixes the boundary.",
        },
        { requestId: "resolve-current-successor" },
      );
      expect(validatorToolError(response)).toBeUndefined();
      expect(
        (
          await db
            .select({ status: validationFindings.status })
            .from(validationFindings)
            .where(eq(validationFindings.id, update.successor.id))
        )[0]?.status,
      ).toBe("closed");
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("re-verifies a goalie finding on the child-owned validator that raised it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { fixture, raised, resubmit } = await seedChildOwnedGoalieFinding(db);
      // The reviewer stopped between attempts, and the goal's live-agent cap is
      // full: the goalie plus three goal-owned agents. A child-owned reviewer
      // takes no goal slot, so the repair still starts instead of queueing.
      await db
        .update(agents)
        .set({ state: "unknown" })
        .where(eq(agents.id, fixture.replacementValidatorAgentId));
      await db.insert(agents).values(
        [1, 2, 3].map((index) => ({
          taskId: fixture.goal.taskId,
          roleId: fixture.goal.workerRoleId,
          state: "working" as const,
          agentConfig: { type: "claude" as const, model: "opus" },
          worktreePath: `/tmp/goal-cap-${String(index)}`,
          branchName: `goal-cap-${String(index)}`,
          wireName: `worker_${String(index + 1)}`,
          instanceIndex: index + 1,
        })),
      );
      expect(await liveGoalAgentIds(db, fixture.goal.taskId)).toHaveLength(GOALIE_LIVE_AGENT_CAP);
      const second = await resubmit();
      const [secondPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, second.attemptId));
      if (!secondPass) throw new Error("goalie repair pass is missing");
      expect(secondPass).toMatchObject({
        purpose: "reverify",
        requesterKind: "goalie",
        requesterTaskId: fixture.goal.taskId,
        validatorAgentId: fixture.replacementValidatorAgentId,
        unavailableCode: null,
      });
      expect(secondPass.status).toBe("running");
      expect(
        await db
          .select({ targetAgentId: pendingAgentInputs.targetAgentId })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, `validation:${secondPass.id}:assignment`)),
      ).toEqual([{ targetAgentId: fixture.replacementValidatorAgentId }]);
      const refs = await formatValidationFindingIds(db, [raised.id]);
      const [assignment] = await db
        .select({ content: todos.content })
        .from(todos)
        .where(eq(todos.id, secondPass.assignmentTodoId ?? ""));
      expect(assignment?.content).toContain(refs.get(raised.id));

      await updateFinding(db, {
        findingId: raised.id,
        callerAgentId: fixture.replacementValidatorAgentId,
        commandId: "child-owned-goalie:resolve-raised",
        outcome: "resolved",
      });
      expect(
        (
          await db
            .select({ status: validationFindings.status, reason: validationFindings.closedReason })
            .from(validationFindings)
            .where(eq(validationFindings.id, raised.id))
        )[0],
      ).toEqual({ status: "closed", reason: "resolved" });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("names a goalie repair whose original reviewer row is gone", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { firstPass, resubmit } = await seedChildOwnedGoalieFinding(db);
      // `validations.validator_agent_id` is set null when the agent row goes.
      await db
        .update(validations)
        .set({ validatorAgentId: null })
        .where(eq(validations.id, firstPass.id));
      const second = await resubmit();
      const [secondPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.attemptId, second.attemptId));
      expect(secondPass).toMatchObject({
        purpose: "reverify",
        status: "unavailable",
        unavailableCode: "original_reviewer_unavailable",
        unavailableReason: "original reviewer no longer exists",
      });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses source review after handoff and names carried replacement guards", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      const goalieProcess = {
        executionGeneration: fixture.goalieSession.executionGeneration,
        spawnIncarnationId: null,
      };
      const sourceReview = {
        taskId: fixture.source.taskId,
        resultId: fixture.result.result_id,
        attemptId: fixture.result.attempt_id,
        goalTaskId: fixture.goal.taskId,
        goalieAgentId: fixture.goal.coordinator.id,
        goalieProcess,
      };
      await expect(assertGoalChildResultReviewAuthority(db, sourceReview)).rejects.toThrow(
        "result_attempt_has_live_replacement",
      );
      await expect(
        requestGoalChildResultChanges(db, {
          ...sourceReview,
          targetCoordinatorAgentId: fixture.source.coordinator.id,
          feedback: "Late source feedback",
          commandId: "replacement:source-request-changes",
        }),
      ).rejects.toThrow("result_attempt_has_live_replacement");

      const replacementResult = await seedSubmittedGoalChildResultV2(
        db,
        fixture.replacement.taskId,
      );
      await seedReplacementResultValidation(
        db,
        fixture.goal,
        fixture.replacement.taskId,
        replacementResult,
      );
      await db
        .update(validationFindings)
        .set({ decisionStatus: "pending" })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));
      const carriedRefs = await formatValidationFindingIds(db, [
        fixture.findings.fix.findingId,
        fixture.findings.approveChange.findingId,
      ]);
      const carriedRef = carriedRefs.get(fixture.findings.fix.findingId);
      // The authorized change is carried severe work too, so it joins every
      // blocking answer the guard gives on this task.
      const carriedChangeRef = carriedRefs.get(fixture.findings.approveChange.findingId);
      if (!carriedRef || !carriedChangeRef) throw new Error("carried finding ref is missing");
      expect(
        await externalAcceptanceFindingGuard(db, {
          taskId: fixture.replacement.taskId,
          attemptId: replacementResult.attempt_id,
        }),
      ).toEqual({
        allowed: false,
        code: "pending_decisions",
        pendingDecisionRefs: [carriedRef],
        blockingFindingRefs: [carriedRef, carriedChangeRef],
      });
      const replacementReview = {
        taskId: fixture.replacement.taskId,
        resultId: replacementResult.result_id,
        attemptId: replacementResult.attempt_id,
        goalTaskId: fixture.goal.taskId,
        goalieAgentId: fixture.goal.coordinator.id,
        goalieProcess,
      };
      await expect(
        requestGoalChildResultChanges(db, {
          ...replacementReview,
          targetCoordinatorAgentId: fixture.replacement.coordinator.id,
          feedback: "Repair the pending decision",
          commandId: "replacement:pending-request-changes",
        }),
      ).rejects.toThrow(`request_changes_pending_finding_decisions:${carriedRef}`);

      await db
        .update(validationFindings)
        .set({ decision: "wont_fix", decisionStatus: "resolved" })
        .where(eq(validationFindings.id, fixture.findings.fix.findingId));
      // A dispute is the coordinator's case to the validator, so it stops
      // raising an owner refusal. It still owes repair until a validator rules,
      // which is why the merge guard keeps refusing on the same finding.
      expect(
        await externalAcceptanceFindingGuard(db, {
          taskId: fixture.replacement.taskId,
          attemptId: replacementResult.attempt_id,
        }),
      ).toEqual({
        allowed: false,
        code: "blocking_findings",
        pendingDecisionRefs: [],
        blockingFindingRefs: [carriedRef, carriedChangeRef],
      });
      await expect(
        requestGoalChildResultChanges(db, {
          ...replacementReview,
          targetCoordinatorAgentId: fixture.replacement.coordinator.id,
          feedback: "Resolve the dispute",
          commandId: "replacement:dispute-request-changes",
        }),
      ).resolves.toMatchObject({ decision: "changes_requested" });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it("closes an open carried finding when the replacement Result is accepted", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedReplacementCarryScenario(db);
      const replacementResult = await seedSubmittedGoalChildResultV2(
        db,
        fixture.replacement.taskId,
      );
      await closeOrdinaryFindingsOnAcceptance(db, {
        taskId: fixture.replacement.taskId,
        commandId: "replacement:accept-carried",
        target: { targetKind: "result", attemptId: replacementResult.attempt_id },
      });
      expect(
        (
          await db
            .select({ status: validationFindings.status, reason: validationFindings.closedReason })
            .from(validationFindings)
            .where(eq(validationFindings.id, fixture.findings.fix.findingId))
        )[0],
      ).toEqual({ status: "closed", reason: "accepted" });
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });
});

it("releases a frozen goal child for lease-owned memory repair despite parked goalie and attempt cap", async () => {
  const { db, pglite } = await createTestDatabase();
  const materialize = vi
    .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
    .mockResolvedValue(undefined);
  try {
    const goal = await scaffoldTask(db, { withWorker: false });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const { runtimeId } = await createTestRuntime(db, {
      accountId: goal.accountId,
    });
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskNumber: 2,
      withWorker: false,
      withRuntime: { coordinatorRuntimeId: runtimeId },
    });
    await db
      .update(tasks)
      .set({
        ...(await fixtureCodePin(db, goal.projectId)),
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        parentTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        runtimeId,
      })
      .where(eq(tasks.id, child.taskId));
    await db
      .update(agents)
      .set(await fixtureExecution(db, child.taskId))
      .where(eq(agents.id, child.coordinator.id));
    const result = await seedGoalChildResultAtAttemptFive(db, child.taskId);
    const stoppedAt = new Date();
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        goalAcceptanceFreezeToken: "memory-repair-freeze",
        goalAcceptanceFreezeStopConfirmedAt: stoppedAt,
        intentionalStopAt: stoppedAt,
        stopReason: "goal acceptance",
      })
      .where(eq(agents.id, child.coordinator.id));
    await db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, goal.coordinator.id));
    const kindId = ulid(),
      memoryId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: goal.projectId, name: "entity", description: "Entities" });
    await db.insert(memories).values({
      id: memoryId,
      projectId: goal.projectId,
      seq: 906,
      description: "Child memory",
      content: "current",
      kindId,
      version: 2,
    });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: goal.projectId,
      ownerTaskId: child.taskId,
      cycle: 1,
      seq: 906,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: "Child memory",
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 7,
      description: "Child memory",
      content: "proposal",
      kindId,
    });
    await db.transaction((tx) =>
      prepareProviderResultDocumentApplicationInTransaction(tx, {
        projectId: goal.projectId,
        taskId: child.taskId,
        resultId: result.result_id,
        attemptId: result.attempt_id,
        eventSource: "system",
        eventAgentId: null,
      }),
    );
    const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("memory application missing");
    const analysis = await analyzeTaskMemoryHeads(db, {
      ownerTaskId: child.taskId,
      destination: { goalTaskId: goal.taskId },
      lease: resultMemoryLease(db, effect),
    });
    expect(analysis.conflicts).toHaveLength(1);
    await expect(
      repairResultMemoryConflicts(
        db,
        effect,
        {
          projectId: goal.projectId,
          taskId: child.taskId,
          resultId: result.result_id,
          attemptId: result.attempt_id,
        },
        analysis.conflicts,
      ),
    ).resolves.toEqual({ outcome: "settled" });
    expect(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)))[0]
        ?.state,
    ).toBe("changes_requested");
    expect(
      (await db.select().from(agents).where(eq(agents.id, child.coordinator.id)))[0],
    ).toMatchObject({
      goalAcceptanceFreezeToken: null,
      goalAcceptanceFreezeStopConfirmedAt: null,
      intentionalStopAt: null,
      stopReason: null,
    });
    expect(
      (await db.select().from(agents).where(eq(agents.id, child.coordinator.id)))[0]
        ?.turnIncarnationId,
    ).not.toBeNull();
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, child.taskId), eq(taskEffects.effectKind, "runtime_wake")),
        ),
    ).toHaveLength(1);
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, child.taskId)),
    ).toHaveLength(1);
    expect(materialize).toHaveBeenCalledTimes(1);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
    ).toBe("succeeded");
  } finally {
    materialize.mockRestore();
    resetRuntimeConnectionsForTests();
    await destroyTestDatabase(pglite);
  }
}, 60000);

async function stageAcceptanceMemory(
  db: TestDb,
  taskId: string,
  projectId: string,
  conflict = false,
) {
  const kindId = ulid();
  const stageId = ulid();
  const seq = 906;
  const description = "Acceptance memory";
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId, name: "entity", description: "Entities" });
  const values = {
    id: stageId,
    projectId,
    ownerTaskId: taskId,
    cycle: 1,
    seq,
    kindId,
    description,
    content: "Use bounded retries.",
  };
  if (conflict) {
    const memoryId = ulid();
    await db.insert(memories).values({
      id: memoryId,
      projectId,
      kindId,
      seq,
      description,
      content: "current",
      version: 2,
    });
    await db.insert(memoryStages).values({
      ...values,
      memoryId,
      op: "update",
      baseKind: "shared",
      baseVersion: 1,
      baseDescription: description,
      baseContent: "base",
      baseKindId: kindId,
      baseVisibility: 7,
    });
  } else await db.insert(memoryStages).values({ ...values, op: "create", baseKind: "none" });
  return { stageId, seq };
}

async function frozenAcceptanceDocument(
  db: TestDb,
  projectId: string,
  task: ScaffoldResult,
  attemptId: string,
  position: number,
) {
  const human = { projectId, userId: task.userId };
  const document = await createDocumentAsHuman(db, human, {
    placement: "task",
    taskId: task.taskId,
    kind: "general",
    title: "Acceptance evidence",
    body: "Frozen version",
    rationale: "Evidence for the Result",
  });
  await db.insert(resultItems).values({
    id: ulid(),
    projectId,
    attemptId,
    position,
    registeredType: "document_revision",
    role: "supporting",
    title: document.title,
    displayMetadata: { document: document.resultRef },
    documentId: document.id,
    documentRevisionId: document.revision.id,
  });
  return async () => {
    await saveDocumentAsHuman(db, human, {
      documentId: document.id,
      version: document.version,
      kind: "general",
      title: document.title,
      body: "Version advanced",
      rationale: "Supersede the frozen evidence",
    });
    await drainAllResultInputInvalidationIntents(db);
  };
}

async function pendingGoalAcceptance(
  db: TestDb,
  options: { conflict?: boolean; userManaged?: boolean; withDocument?: boolean } = {},
) {
  const goal = await scaffoldTask(db, { withWorker: false });
  await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
  const repairRuntime = options.conflict
    ? await createTestRuntime(db, { accountId: goal.accountId })
    : undefined;
  const child = await scaffoldTask(db, {
    accountId: goal.accountId,
    userId: goal.userId,
    taskNumber: 2,
    taskTitle: "Goal child acceptance title",
    withWorker: false,
    ...(repairRuntime ? { withRuntime: { coordinatorRuntimeId: repairRuntime.runtimeId } } : {}),
  });
  await db
    .update(tasks)
    .set({
      ...(await fixtureCodePin(db, goal.projectId)),
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      parentTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      userManaged: options.userManaged ?? false,
      runtimeId: repairRuntime?.runtimeId ?? null,
    })
    .where(eq(tasks.id, child.taskId));
  await db
    .update(agents)
    .set(await fixtureExecution(db, child.taskId))
    .where(eq(agents.id, child.coordinator.id));
  const result = await seedSubmittedGoalChildResultV2(db, child.taskId);
  const advanceDocument = options.withDocument
    ? await frozenAcceptanceDocument(db, goal.projectId, child, result.attempt_id, 1)
    : undefined;
  const freezeToken = crypto.randomUUID();
  await db
    .update(agents)
    .set({
      state: "unknown",
      pid: null,
      worktreePath: "",
      goalAcceptanceFreezeToken: freezeToken,
      goalAcceptanceFreezeStopConfirmedAt: new Date(),
    })
    .where(eq(agents.id, child.coordinator.id));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, child.coordinator.id));
  const [goalie] = await db.select().from(agents).where(eq(agents.id, goal.coordinator.id));
  if (!coordinator || !goalie) throw new Error("coordinators missing");
  const branchFence = await recordGoalChildBranchHead(db, {
    taskId: child.taskId,
    projectId: goal.projectId,
    coordinatorAgentId: coordinator.id,
    executionGeneration: coordinator.executionGeneration,
    branch: coordinator.branchName,
    headSha: "a".repeat(40),
    freezeToken,
    goalReviewAuthority: {
      goalTaskId: goal.taskId,
      goalieAgentId: goalie.id,
      executionGeneration: goalie.executionGeneration,
      spawnIncarnationId: goalie.turnIncarnationId,
      resultId: result.result_id,
      attemptId: result.attempt_id,
    },
  });
  const memory = await stageAcceptanceMemory(db, child.taskId, goal.projectId, options.conflict);
  if (options.userManaged) {
    await expect(
      acceptResultAsMember(db, {
        taskId: child.taskId,
        resultId: result.result_id,
        attemptId: result.attempt_id,
        actorUserId: child.userId,
        commandId: "approve-acceptance-attempt",
        action: { kind: "approve_deliverable", ownerKind: "result", ownerId: result.attempt_id },
      }),
    ).resolves.toMatchObject({ approved: true });
  }
  const commandId = "goal-memory-accept";
  const pending = await acceptResultAttempt(db, {
    taskId: child.taskId,
    resultId: result.result_id,
    attemptId: result.attempt_id,
    actor: { kind: "agent", id: goalie.id },
    decision: "accept",
    commandId,
    goalAcceptance: {
      goalTaskId: goal.taskId,
      goalieProcess: {
        executionGeneration: goalie.executionGeneration,
        spawnIncarnationId: goalie.turnIncarnationId,
      },
      acceptedHeadSha: branchFence.headSha,
      mergeSha: "b".repeat(40),
      branchFence: { ...branchFence, freezeToken },
    },
  });
  if (!("kind" in pending)) throw new Error("the goalie acceptance must defer");
  const applyId = pending.effectId;
  return {
    goal,
    child,
    result,
    applyId,
    memory,
    advanceDocument,
    taskRef: formatTaskRef(goal.projectSlug, child.taskNumber),
    readAttempt: async () =>
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, result.attempt_id)))[0],
    readReview: async () =>
      (await db.select().from(resultReviews).where(eq(resultReviews.commandId, commandId)))[0],
    readState: async () =>
      must(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, child.taskId)))[0],
        "child task state",
      ),
  };
}

async function reopenAcceptanceChild(
  db: TestDb,
  f: Awaited<ReturnType<typeof pendingGoalAcceptance>>,
) {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: f.child.accountId,
  });
  await connectTestRuntime(db, runtimeId);
  const agent = must(
    (await db.select().from(agents).where(eq(agents.id, f.child.coordinator.id)))[0],
    "child coordinator",
  );
  await expect(
    reopenCompletedTaskForAgent(db, f.child.taskId, agent, {
      userId: f.child.userId,
      source: "user",
    }),
  ).resolves.toMatchObject({ reopened: true });
  expect((await f.readState()).cycle).toBe(2);
}

async function oneAcceptanceNotice(
  db: TestDb,
  f: Awaited<ReturnType<typeof pendingGoalAcceptance>>,
  status:
    | "acceptance_confirmed"
    | "acceptance_returned"
    | "acceptance_not_applied"
    | "acceptance_ended",
) {
  const loadEffects = async () =>
    (await childStatusEffects(db, f.child.taskId)).filter((row) => row.discriminator === f.applyId);
  const effects = await loadEffects();
  expect(effects).toHaveLength(1);
  const notice = must(effects[0], "acceptance outcome effect missing");
  expect(notice).toMatchObject({ status, parentTaskId: f.goal.taskId });
  const inputs = () =>
    db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, f.goal.taskId),
          eq(pendingAgentInputs.kind, "child_status_notice"),
        ),
      );
  expect(await runEffectSweep(db, { effectIds: [notice.effect.id] })).toMatchObject({
    claimed: 1,
    completed: 1,
  });
  const rows = await inputs();
  expect(rows).toHaveLength(1);
  const input = must(rows[0], "outcome input missing");
  expect(input).toMatchObject({
    refId: notice.refId,
    sourceChildTaskId: f.child.taskId,
    targetAgentId: f.goal.coordinator.id,
  });
  expect(input.payload).toContain(f.result.attempt_ref);

  expect(await runEffectSweep(db, { effectIds: [notice.effect.id] })).toMatchObject({ claimed: 0 });
  await expect(
    deliverChildStatusNotice(db, notice.effect, `${status}:${f.applyId}`),
  ).resolves.toMatchObject({ outcome: "succeeded" });
  expect(await inputs()).toEqual(rows);
  expect(await loadEffects()).toHaveLength(1);
  return input;
}

describe("deferred goal-child acceptance outcomes", () => {
  it.each(["content", "member-routed", "later cycle"] as const)(
    "confirms a committed acceptance after child closure (%s)",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await pendingGoalAcceptance(db, { userManaged: mode === "member-routed" });
        expect((await f.readReview())?.state).toBe("pending");
        expect(await resultAcceptOutcomeInFlight(db, f.goal.taskId)).toBe(true);
        await runEffectSweep(db, { effectIds: [f.applyId] });
        expect(await f.readState()).toMatchObject({ phase: "closed", outcome: "success" });
        expect((await f.readReview())?.state).toBe("committed");
        expect(
          (await db.select().from(memoryStages).where(eq(memoryStages.id, f.memory.stageId)))[0]
            ?.status,
        ).toBe("applied");
        expect(
          (
            await db.select().from(memoryStages).where(eq(memoryStages.ownerTaskId, f.goal.taskId))
          )[0],
        ).toMatchObject({ status: "pending", content: "Use bounded retries." });
        if (mode === "later cycle") await reopenAcceptanceChild(db, f);

        const input = await oneAcceptanceNotice(db, f, "acceptance_confirmed");
        expect(await childStatusInputIsCurrent(db, input)).toBe(true);
        if (mode === "member-routed") {
          expect(input.payload).toBe(
            `Your acceptance of ${f.result.attempt_ref} (child ${f.taskRef}) is confirmed. No action needed.`,
          );
        } else {
          expect(input.payload).toContain("is confirmed. No action needed.");
          expect(input.payload).toContain(f.child.taskTitle);
        }
      } finally {
        await flushBackgroundWork();
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([false, true])(
    "returns a memory-conflicted acceptance (member-routed=%s)",
    async (userManaged) => {
      const { db, pglite } = await createTestDatabase();
      const materialize = vi
        .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
        .mockResolvedValue(undefined);
      try {
        const f = await pendingGoalAcceptance(db, { conflict: true, userManaged });
        await runEffectSweep(db, { effectIds: [f.applyId] });
        expect((await f.readAttempt())?.state).toBe("changes_requested");
        expect(await f.readReview()).toMatchObject({
          state: "abandoned",
          abandonmentCode: "converted_to_changes_requested",
        });
        const input = await oneAcceptanceNotice(db, f, "acceptance_returned");
        if (userManaged) {
          expect(input.payload).toBe(
            `Your acceptance of ${f.result.attempt_ref} (child ${f.taskRef}) was returned for changes: a memory conflict. The child will repair and resubmit; review its next Result.`,
          );
        } else {
          expect(input.payload).toContain(f.child.taskTitle);
          expect(input.payload).toContain(String(f.memory.seq));
          expect(input.payload).toContain(
            "The child will repair and resubmit; review its next Result.",
          );
        }
      } finally {
        materialize.mockRestore();
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("reports an unstarted acceptance as not applied without inviting a retry of the frozen ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await pendingGoalAcceptance(db);
      const [effect] = await claimEffects(db, { effectIds: [f.applyId], limit: 1 });
      if (!effect?.leaseToken) throw new Error("application not claimed");
      await killEffect(
        db,
        { id: effect.id, leaseToken: effect.leaseToken },
        "unstarted owner died",
      );
      expect((await f.readAttempt())?.state).toBe("submitted");
      expect(await f.readReview()).toMatchObject({ state: "abandoned" });
      const input = await oneAcceptanceNotice(db, f, "acceptance_not_applied");
      expect(input.payload).toContain("was not applied");
      expect(input.payload).toContain("Result attempt currently awaiting review, if any");
      expect(input.payload).not.toMatch(/retry|accept unc:\/\//i);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["direct", "on follow-up"] as const)(
    "ends a pending acceptance when cancelled %s",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await pendingGoalAcceptance(db);
        const before = await f.readState();
        if (kind === "direct") {
          await claimTaskCloseTransition(db, f.child.taskId, {
            status: "cancelled",
            cause: "user",
            commandId: "cancel-pending-goal-accept",
            ingress: "browser",
            expectedRevision: before.lifecycleVersion,
            expectedCycle: before.cycle,
            eagerDevNotification: false,
          });
        } else {
          // A successful terminal fact can coexist with a prior-cycle open Result.
          await db.transaction((tx) =>
            appendAndProjectTaskLifecycle(tx, {
              taskId: f.child.taskId,
              dedupeKey: "success-before-reopen",
              previousLifecycleEventId: before.lastLifecycleEventId,
              source: "user",
              payload: { type: "TaskCompleted", cycle: before.cycle, cause: "user" },
            }),
          );
          expect((await f.readAttempt())?.state).toBe("submitted");
          await reopenAcceptanceChild(db, f);
        }
        expect((await f.readAttempt())?.state).toBe("cancelled");
        expect(await f.readReview()).toMatchObject({
          state: "abandoned",
          abandonmentCode: "result_cancelled",
        });
        await runEffectSweep(db, { effectIds: [f.applyId] });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, f.applyId)))[0],
        ).toMatchObject({ state: "dead", resultDocumentExecutionStartedAt: null });
        const input = await oneAcceptanceNotice(db, f, "acceptance_ended");
        expect(input.payload).toBe(
          `Your acceptance of ${f.result.attempt_ref} (child ${f.taskRef}) ended: the attempt was cancelled. Do not retry this ref.`,
        );
      } finally {
        await flushBackgroundWork();
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drops an invalidated apply from the goalie nudge gate once its outcome is delivered", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await pendingGoalAcceptance(db, { withDocument: true });
      expect(await resultAcceptOutcomeInFlight(db, f.goal.taskId)).toBe(true);
      await must(f.advanceDocument, "document advance missing")();
      expect(await f.readReview()).toMatchObject({
        state: "abandoned",
        abandonmentCode: "result_invalidated",
      });
      // The notice blocks while owed; leave the old apply pending to test the predicate separately.
      expect(await resultAcceptOutcomeInFlight(db, f.goal.taskId)).toBe(true);
      const input = await oneAcceptanceNotice(db, f, "acceptance_ended");
      expect(input.payload).toBe(
        `Your acceptance of ${f.result.attempt_ref} (child ${f.taskRef}) ended: the attempt was invalidated. Do not retry this ref.`,
      );
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.applyId)))[0]?.state,
      ).toBe("pending");
      expect(await resultAcceptOutcomeInFlight(db, f.goal.taskId)).toBe(false);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["memory returned", "document invalidated"] as const)(
  "settles a deferred member acceptance as refused (%s)",
  async (caseName) => {
    const { db, pglite } = await createTestDatabase();
    const materialize = vi
      .spyOn(memoryMaterialization, "armMemoryConflictMaterialize")
      .mockResolvedValue(undefined);
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, task.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const submitted = await seedSubmittedResult(db, task.taskId, "Member-deferred acceptance");
      const conflict = caseName === "memory returned";
      const memory = await stageAcceptanceMemory(db, task.taskId, task.projectId, conflict);
      const advance = conflict
        ? undefined
        : await frozenAcceptanceDocument(db, task.projectId, task, submitted.attemptId, 0);
      const accept = {
        taskId: task.taskId,
        ...submitted,
        actor: { kind: "user" as const, id: task.userId },
        decision: "accept" as const,
        commandId: "member-accept-outcome",
      };
      const pending = await acceptResultAttempt(db, accept);
      if (!("kind" in pending)) throw new Error("member acceptance must defer");
      if (advance) await advance();
      await runEffectSweep(db, { effectIds: [pending.effectId] });

      const [review] = await db
        .select()
        .from(resultReviews)
        .where(eq(resultReviews.commandId, accept.commandId));
      const saved = must(review, "member acceptance review missing");
      const refusal = conflict
        ? "Acceptance returned for changes; see the Result timeline."
        : "Acceptance ended: the attempt was invalidated; review the child's current Result.";
      expect(saved).toMatchObject({
        state: "abandoned",
        abandonmentCode: conflict ? "converted_to_changes_requested" : "result_invalidated",
      });
      expect(saved.abandonedAt).toBeInstanceOf(Date);
      await expect(
        findCommittedCommand(db, {
          taskId: task.taskId,
          commandId: accept.commandId,
          kind: "reviewResult",
          actorId: task.userId,
          requestHash: saved.requestHash,
        }),
      ).resolves.toMatchObject({ state: "refused", refusal });
      await expect(acceptResultAttempt(db, accept)).rejects.toThrow(refusal);

      if (conflict) {
        const returned = (
          await db.select().from(events).where(eq(events.taskId, task.taskId))
        ).flatMap(({ payload }) =>
          payload.type === "UserResultDecision" && payload.decision === "acceptance_returned"
            ? [payload]
            : [],
        );
        expect(returned).toHaveLength(1);
        expect(returned[0]).toMatchObject({
          commandId: accept.commandId,
          userId: task.userId,
          ...submitted,
        });
        expect(returned[0]?.reason).toContain(String(memory.seq));
      }
    } finally {
      materialize.mockRestore();
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  },
);

it("accepts a memory-only repository Result without a document merge handoff, finishing an admitted Accept past the publication gate", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const task = await scaffoldTask(db, { withWorker: false });
    // Admitted while the task owes no pull request, so the publication gate
    // does not hold the Accept.
    await updateTaskPolicy(db, task.taskId, { deliveryCode: "not_required" });
    const result = await seedSubmittedResult(db, task.taskId, "Reviewed repository result");
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, task.coordinator.id));
    if (!coordinator) throw new Error("coordinator missing");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: task.projectId,
      attemptId: result.attemptId,
      position: 0,
      registeredType: "repository_snapshot",
      role: "primary",
      title: "Repository changes",
      snapshotSourceTaskId: task.taskId,
      snapshotBranch: coordinator.branchName,
      snapshotHeadSha: "a".repeat(40),
      snapshotProvider: "github",
      displayMetadata: {},
    });
    const kindId = ulid(),
      stageId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: task.projectId, name: "entity", description: "Entities" });
    await db.insert(memoryStages).values({
      id: stageId,
      projectId: task.projectId,
      ownerTaskId: task.taskId,
      cycle: 1,
      seq: 908,
      op: "create",
      baseKind: "none",
      kindId,
      description: "Accepted repository knowledge",
      content: "Use bounded retries.",
    });
    await expect(
      acceptResultAttempt(db, {
        taskId: task.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        actor: { kind: "user", id: task.userId },
        decision: "accept",
        commandId: "member-memory-accept",
      }),
    ).resolves.toMatchObject({ kind: "document_application_pending" });
    // The gate binds fresh admissions only: the admitted Accept still finalizes
    // once the task owes a pull request.
    await updateTaskPolicy(db, task.taskId, { deliveryCode: "required" });
    const [effect] = await claimEffects(db, { kinds: ["result_document_apply"], limit: 1 });
    if (!effect) throw new Error("memory application missing");
    expect(await handleResultDocumentApplyEffect(db, effect)).toEqual({ outcome: "settled" });
    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "success" });
    expect(
      (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0]?.status,
    ).toBe("applied");
    expect(
      (await db.select().from(memories).where(eq(memories.projectId, task.projectId)))[0],
    ).toMatchObject({ content: "Use bounded retries." });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("durable conversation branch rollover", () => {
  it.each([
    { live: false, revoke: null, manager: true, budget: null },
    { live: false, revoke: null, manager: false, budget: null },
    { live: false, revoke: null, manager: false, budget: null, customBranch: true },
    { live: true, revoke: null, manager: false, budget: null },
    { live: true, revoke: null, manager: false, budget: null, lateExit: true },
    { live: true, revoke: "repository", manager: false, budget: null },
    { live: true, revoke: "pin", manager: false, budget: null },
    { live: false, revoke: null, manager: false, budget: "finished" },
    { live: false, revoke: null, manager: false, budget: "finished-before-wake" },
    { live: false, revoke: null, manager: false, budget: "lost-terminal" },
    { live: false, revoke: null, manager: false, budget: null, fence: "before arm" },
    { live: false, revoke: null, manager: false, budget: null, fence: "after arm" },
  ] as const)(
    "stops exact writers before replacement, retaining sessions and names on replay (live=$live, revoke=$revoke, manager=$manager, budget=$budget, fence=$fence, lateExit=$lateExit)",
    async (scenario) => {
      const { live, revoke, manager, budget } = scenario;
      const fence = "fence" in scenario ? scenario.fence : undefined;
      const customBranch = "customBranch" in scenario;
      const { armConversationBranchRollover, handleConversationBranchRollover } =
        await import("@/server/engine/results/conversation-branch-rollover");
      const { appendAndProjectTaskLifecycle, appendAndProjectAgentLifecycle } =
        await import("@/server/lifecycle/projector");
      const { conversationBranchRolloverPayloadSchema } =
        await import("@/server/engine/results/conversation-branch-rollover-contract");
      const { updateTaskPolicy } = await import("../helpers/fixtures");
      const { createTestRuntime, connectTestRuntime } = await import("../helpers/runtime-fixtures");
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running", withWorker: true });
        await db
          .update(projects)
          .set({ branchNameTemplate: customBranch ? "work/{number}-{slug}" : null })
          .where(eq(projects.id, s.projectId));
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await connectTestRuntime(db, runtimeId);
        const workflowId = manager
          ? await db.transaction(async (tx) => {
              await setProjectManagerRole(tx, s.projectId, s.coordinatorRoleId);
              return seedManagerWorkflow(tx, s.projectId);
            })
          : s.workflowId;
        await updateTaskPolicy(db, s.taskId, {
          kind: manager ? "manager" : "collab",
          workflowId,
          deliveryCode: "required",
          resultRequirement: "optional",
          runtimeId,
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const repo = await (
          await import("@/server/git/task-repository")
        ).readTaskExecutionRepository(db, must(task, "fixture missing"));
        if (repo.kind !== "pinned") throw new Error("Missing task attachment");
        const snapshot = {
          kind: "git" as const,
          projectId: s.projectId,
          repoUrl: repo.savedUrl,
          effectiveRepoUrl: repo.repoUrl,
          defaultBranch: repo.baseBranch,
          gitProvider: repo.verifiedOwner.provider,
          verifiedOwner: repo.verifiedOwner,
          readOnly: false,
        };
        await db
          .update(agents)
          .set({
            executionRepo: snapshot,
            executionProjectId: s.projectId,
            sessionId: "retained-session",
          })
          .where(eq(agents.taskId, s.taskId));
        if (!live && budget !== "finished")
          await db
            .update(agents)
            .set({ executionRepo: null, executionProjectId: null })
            .where(eq(agents.id, must(s.worker, "worker missing").id));
        if (live) {
          for (const agent of await db.select().from(agents).where(eq(agents.taskId, s.taskId))) {
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: s.taskId,
                agentId: agent.id,
                previousLifecycleEventId: agent.lastLifecycleEventId,
                dedupeKey: `rollover-live:${agent.id}`,
                source: "system",
                payload: {
                  type: "AgentLifecycleSpawnRequested",
                  agentId: agent.id,
                  runtimeId,
                  executionGeneration: agent.executionGeneration,
                  spawnIncarnationId: crypto.randomUUID(),
                },
              }),
            );
          }
        }
        const workerId = must(s.worker, "worker missing").id;
        const fenceWorker = async () => {
          await db
            .update(agents)
            .set({ state: "errored", pid: null, errorType: "restart_loop", autoStartCount: 30 })
            .where(eq(agents.id, workerId));
        };
        const fencedInputId = ulid();
        if (fence) {
          await db.insert(pendingAgentInputs).values({
            id: fencedInputId,
            taskId: s.taskId,
            targetAgentId: workerId,
            kind: "user_chat",
            payload: "Keep this while fenced",
          });
        }
        if (fence === "before arm") await fenceWorker();
        const resultId = ulid(),
          attemptId = ulid(),
          reviewId = ulid();
        let acceptanceEventId = "";
        await db.transaction(async (tx) => {
          const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
          const submitted = await appendAndProjectTaskLifecycle(tx, {
            taskId: s.taskId,
            dedupeKey: `rollover-submit:${attemptId}`,
            previousLifecycleEventId: must(state, "fixture missing").lastLifecycleEventId,
            source: "system",
            payload: {
              type: "ResultSubmitted",
              cycle: must(state, "fixture missing").cycle,
              resultId,
              attemptId,
            },
          });
          const accepted = await appendAndProjectTaskLifecycle(tx, {
            taskId: s.taskId,
            dedupeKey: `rollover-accept:${attemptId}`,
            previousLifecycleEventId: submitted.event.id,
            source: "system",
            payload: {
              type: "ResultAccepted",
              cycle: must(state, "fixture missing").cycle,
              resultId,
              attemptId,
              reviewId,
            },
          });
          acceptanceEventId = accepted.event.id;
          const [task] = await tx.select().from(tasks).where(eq(tasks.id, s.taskId));
          await armConversationBranchRollover(tx, {
            task: must(task, "fixture missing"),
            cycle: must(state, "fixture missing").cycle,
            resultId,
            attemptId,
            reviewId,
            acceptanceEventId,
            mergeSha: "a".repeat(40),
            acceptedHeadSha: "b".repeat(40),
          });
          await armConversationBranchRollover(tx, {
            task: must(task, "fixture missing"),
            cycle: must(state, "fixture missing").cycle,
            resultId,
            attemptId,
            reviewId,
            acceptanceEventId,
            mergeSha: "a".repeat(40),
            acceptedHeadSha: "b".repeat(40),
          });
        });
        const parents = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
        ).filter((row) => row.effectKind === "conversation_branch_rollover");
        expect(parents).toHaveLength(1);
        const parent = must(parents[0], "fixture missing");
        const payload = conversationBranchRolloverPayloadSchema.parse(parent.payload);
        expect(payload.participants).toHaveLength(fence === "before arm" ? 1 : 2);
        expect(new Set(payload.participants.map((p) => p.branch)).size).toBe(
          payload.participants.length,
        );
        for (const participant of payload.participants) {
          const wire = participant.agentId === s.coordinator.id ? "coordinator" : "worker";
          const expected = customBranch
            ? wire === "coordinator"
              ? "work/1-task-1-checkpoint-"
              : "work/1-task-1-worker-checkpoint-"
            : `unc/task-1-1/${wire}-checkpoint-`;
          expect(participant.branch.startsWith(expected)).toBe(true);
          expect(participant.branch.slice(expected.length)).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
        }
        if (fence === "before arm")
          expect(payload.participants.map((p) => p.agentId)).not.toContain(workerId);
        if (fence === "after arm") await fenceWorker();
        const leaseToken = crypto.randomUUID();
        await db
          .update(taskEffects)
          .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) })
          .where(eq(taskEffects.id, parent.id));
        const leased = { ...parent, state: "leased" as const, leaseToken };
        if (revoke) {
          if (revoke === "repository")
            await db
              .update(projectGitRemotes)
              .set({ state: "retiring", isDefault: false })
              .where(eq(projectGitRemotes.id, repo.ref.remoteId));
          else await db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, s.taskId));
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("settled");
          const { activeConversationBranchRollover, ROLLOVER_REPOSITORY_ERROR } =
            await import("@/server/engine/results/conversation-branch-rollover-query");
          const rollover = await activeConversationBranchRollover(db, s.taskId);
          if (revoke === "repository")
            expect(rollover).toMatchObject({
              state: "dead",
              lastError: ROLLOVER_REPOSITORY_ERROR,
            });
          else expect(rollover).toBeNull();
          expect(
            (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).every(
              (row) => row.executionGeneration === 0,
            ),
          ).toBe(true);
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).filter(
              (row) => row.originKey.startsWith("conversation_rollover_"),
            ),
          ).toHaveLength(0);
          return;
        }
        // Unstarted rows have no runtime process to stop; replacements still get exact generations.
        expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
        if (fence) {
          const [fenced] = await db.select().from(agents).where(eq(agents.id, workerId));
          expect(fenced).toMatchObject({
            state: "errored",
            errorType: "restart_loop",
            autoStartCount: 30,
            executionGeneration: 0,
          });
          const wakes = await db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")),
            );
          expect(wakes).toMatchObject([{ agentId: String(s.coordinator.id) }]);
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.id, fencedInputId)),
          ).toMatchObject([
            { targetAgentId: workerId, dispatchClaimedAt: null, payload: "Keep this while fenced" },
          ]);
          return;
        }
        if (live) {
          for (const participant of payload.participants)
            await db
              .update(taskEffects)
              .set({ state: "succeeded" })
              .where(eq(taskEffects.id, participant.stopEffectId));
          // ACK without an exit cannot authorize replacement.
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
          expect(
            (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).every(
              (row) => row.executionGeneration === 0,
            ),
          ).toBe(true);
        }
        if (live && "lateExit" in scenario) {
          // The socket close and the snapshot skip agents that are already
          // unknown without a pid, so only their stored exits prove the stop.
          const { closeRuntimeSession, handleRuntimeSignal } =
            await import("@/server/runtime/signals");
          const { authorityForRuntime, registerStubRuntimeSocket } =
            await import("@/server/runtime/connection");
          const {
            activeAgentsSignal,
            identifiedRuntimeSignal,
            testSignalContext,
            TEST_STREAM_EPOCH,
          } = await import("../helpers/runtime-signal");
          const closing = must(authorityForRuntime(runtimeId), "runtime authority missing");
          expect(await closeRuntimeSession(db, runtimeId, closing)).toBe("released");
          const authority = registerStubRuntimeSocket(runtimeId);
          await connectTestRuntime(db, runtimeId, { session: authority });
          const send = (signal: Parameters<typeof handleRuntimeSignal>[0]) =>
            handleRuntimeSignal(
              signal,
              testSignalContext({
                runtimeId,
                connectionId: authority.connectionId,
                sessionAuthority: authority,
                signalId: crypto.randomUUID(),
              }),
            );
          await send(
            activeAgentsSignal([], authority.connectionId, {
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequenceHighWater: 100,
            }),
          );
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
          let stateSequence = 90;
          const sendExit = (
            participant: (typeof payload.participants)[number],
            spawnIncarnationId: string | null,
          ) =>
            send(
              identifiedRuntimeSignal({
                type: "AgentExited",
                agentId: String(participant.agentId),
                executionGeneration: participant.generation,
                spawnIncarnationId,
                streamEpoch: TEST_STREAM_EPOCH,
                stateSequence: ++stateSequence,
                exitCode: 0,
                signal: null,
                exitReason: "stopped",
              }),
            );
          for (const participant of payload.participants) {
            await sendExit(participant, crypto.randomUUID());
            const [agent] = await db
              .select()
              .from(agents)
              .where(eq(agents.id, participant.agentId));
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: s.taskId,
                agentId: participant.agentId,
                previousLifecycleEventId: must(agent, "fixture missing").lastLifecycleEventId,
                dedupeKey: `rollover-stale-exit:${participant.agentId}`,
                source: "runtime",
                preclassifiedObsoleteReason: "stale_incarnation",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: participant.agentId,
                  runtimeId,
                  executionGeneration: participant.generation,
                  spawnIncarnationId: participant.incarnation,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
          }
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
          expect(
            (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).every(
              (row) => row.executionGeneration === 0,
            ),
          ).toBe(true);
          for (const participant of payload.participants)
            await sendExit(participant, participant.incarnation);
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
        } else if (live) {
          for (const participant of payload.participants)
            await db
              .update(taskEffects)
              .set({ state: "ambiguous" })
              .where(eq(taskEffects.id, participant.stopEffectId));
          for (const participant of payload.participants) {
            const [agent] = await db
              .select()
              .from(agents)
              .where(eq(agents.id, participant.agentId));
            await db.transaction((tx) =>
              appendAndProjectAgentLifecycle(tx, {
                taskId: s.taskId,
                agentId: participant.agentId,
                previousLifecycleEventId: must(agent, "fixture missing").lastLifecycleEventId,
                dedupeKey: `rollover-exit:${participant.agentId}`,
                source: "runtime",
                payload: {
                  type: "AgentLifecycleExited",
                  agentId: participant.agentId,
                  runtimeId,
                  executionGeneration: participant.generation,
                  spawnIncarnationId: participant.incarnation,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped",
                },
              }),
            );
          }
          expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
        }
        const fresh = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
        for (const participant of payload.participants) {
          const agent = must(
            fresh.find((row) => row.id === participant.agentId),
            "replacement missing",
          );
          expect(agent.branchName).toBe(participant.branch);
          expect(agent.executionGeneration).toBe(participant.generation + 1);
          expect(agent.sessionId).toBe("retained-session");
          expect(agent.worktreePath).toBe("");
          const [wake] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, participant.wakeEffectId));
          expect(must(wake, "fixture missing").payload).toMatchObject({
            freshBranch: true,
            firstStartParentBranch: repo.baseBranch,
          });
        }
        if (budget) {
          const minute = 60_000;
          const base = Date.now();
          let logicalNow = base;
          const startedAt = base - 7 * minute;
          const wakeCreatedAt = base - (budget === "finished-before-wake" ? 4 : 6) * minute;
          const deadlineFromPrepare = startedAt + 16 * minute;
          const instanceId = crypto.randomUUID();
          const runId = ulid();
          const readWakes = async () =>
            Promise.all(
              payload.participants.map(async (participant) => {
                const [wake] = await db
                  .select()
                  .from(taskEffects)
                  .where(eq(taskEffects.id, participant.wakeEffectId));
                return must(wake, "replacement wake missing");
              }),
            );
          const clock = vi
            .spyOn(dbTime, "taskStateDbNow")
            .mockImplementation(() => Promise.resolve(new Date(logicalNow)));
          try {
            await db
              .update(runtimes)
              .set({
                activeInstanceId: instanceId,
                toolchainsInstanceId: instanceId,
                toolchainsInstallRunId: runId,
                toolchainsStartedAt: new Date(startedAt),
                toolchainsStatus: "preparing",
              })
              .where(eq(runtimes.id, runtimeId));
            for (const wake of await readWakes()) {
              await db
                .update(taskEffects)
                .set({
                  createdAt: new Date(wakeCreatedAt),
                  ...(budget === "finished"
                    ? { dispatchedAt: new Date(wakeCreatedAt), state: "ambiguous" as const }
                    : {}),
                })
                .where(eq(taskEffects.id, wake.id));
            }
            expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
            const initialPin = {
              runId,
              instanceId,
              preparingUntil: deadlineFromPrepare - 5 * minute,
              finishedAt: null,
            };
            for (const wake of await readWakes())
              expect(wake.rolloverToolchainsBudget).toEqual(initialPin);
            let deadline = deadlineFromPrepare;
            let pin:
              | typeof initialPin
              | (Omit<typeof initialPin, "finishedAt"> & { finishedAt: number }) = initialPin;
            if (budget === "lost-terminal") {
              // A same-instance reconnect preserves the initial pin. A new
              // instance and its later Started cannot grant more time.
              await connectTestRuntime(db, runtimeId);
              expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
              const replacementInstance = crypto.randomUUID();
              await db
                .update(runtimes)
                .set({
                  activeInstanceId: replacementInstance,
                  toolchainsInstanceId: replacementInstance,
                  toolchainsInstallRunId: ulid(),
                  toolchainsStartedAt: new Date(base - 2 * minute),
                })
                .where(eq(runtimes.id, runtimeId));
            } else {
              const finishedAt = budget === "finished" ? base - 2 * minute : wakeCreatedAt - minute;
              await db
                .update(runtimes)
                .set({
                  toolchainsFinishedAt: new Date(finishedAt),
                  toolchainsStatus: "ready",
                })
                .where(eq(runtimes.id, runtimeId));
              deadline = Math.max(finishedAt, wakeCreatedAt) + 5 * minute;
              pin = { ...initialPin, finishedAt };
            }
            logicalNow = deadline - 1;
            expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("waiting");
            for (const wake of await readWakes()) {
              expect(wake.state).not.toBe("dead");
              expect(wake.rolloverToolchainsBudget).toEqual(pin);
            }
            logicalNow = deadline;
            expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("settled");
            for (const wake of await readWakes()) {
              expect(wake).toMatchObject({
                state: "dead",
                lastError: "rollover replacement startup deadline expired",
                rolloverToolchainsBudget: pin,
              });
            }
            if (budget === "finished") {
              const allStops = await db
                .select()
                .from(taskEffects)
                .where(
                  and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_stop")),
                );
              const replacements = allStops.filter(
                (stop) =>
                  typeof stop.payload === "object" &&
                  stop.payload !== null &&
                  "manualReplacement" in stop.payload,
              );
              expect(replacements).toHaveLength(payload.participants.length);
              for (const stop of replacements)
                expect(stop.payload).toMatchObject({
                  manualReplacement: { restartBudget: "charge" },
                });
              clock.mockRestore();
              const { sendRuntimeCommand } = await import("@/server/runtime/commands");
              const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
              await vi
                .mocked(sendRuntimeCommand)
                .withImplementation(acceptRuntimeCommand, async () => {
                  await runEffectSweep(db, { effectIds: replacements.map((stop) => stop.id) });
                  await runEffectSweep(db, { kinds: ["db_repair", "runtime_spawn"] });
                  await flushBackgroundWork();
                });
              for (const participant of payload.participants) {
                const [owner] = await db
                  .select()
                  .from(agents)
                  .where(eq(agents.id, participant.agentId));
                expect(owner).toMatchObject({ autoStartCount: 1 });
                const [replacement] = await db
                  .select()
                  .from(taskEffects)
                  .where(
                    and(
                      eq(taskEffects.agentId, String(participant.agentId)),
                      eq(taskEffects.effectKind, "runtime_spawn"),
                    ),
                  );
                expect(replacement).toMatchObject({
                  state: "ambiguous",
                  payload: { restartBudget: "charge" },
                });
                expect(replacement?.autoStartChargedAt).toBeInstanceOf(Date);
              }
            }
          } finally {
            clock.mockRestore();
          }
          return;
        }
        await handleConversationBranchRollover(db, leased);
        expect(
          (await db.select().from(agents).where(eq(agents.taskId, s.taskId))).map(
            (row) => row.executionGeneration,
          ),
        ).toEqual(fresh.map((row) => row.executionGeneration));
        for (const participant of payload.participants)
          await db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.id, participant.wakeEffectId));
        expect((await handleConversationBranchRollover(db, leased)).outcome).toBe("settled");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

const entityRefStorage = new MemoryFileStorage();

/** The coordinator's current task-scope snapshot, one file `a.ts` carrying `diff`. */
async function seedTaskScopeSnapshot(
  db: TestDb,
  fixture: ScaffoldResult,
  diff: string,
  options: { objectMissing?: boolean } = {},
) {
  const manifest: SnapshotManifest = {
    version: 1,
    scope: "task",
    commitSha: null,
    base: "b".repeat(40),
    head: null,
    baseRef: "main",
    uncommittedIncluded: true,
    capturedAt: new Date().toISOString(),
    contentHash: createHash("sha256").update(diff).digest("hex"),
    filesOmitted: 0,
    files: [
      {
        path: "a.ts",
        oldPath: null,
        kind: "modified",
        binary: false,
        additions: 1,
        deletions: 1,
        size: diff.length,
        mimeType: "text/plain",
        diff: "f/0.diff",
        old: null,
        new: null,
        omitted: [],
      },
    ],
  };
  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify(manifest));
  zip.file("f/0.diff", diff, { createFolders: false });
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const storedKey = `diff-snapshots/${ulid()}`;
  const stored = await entityRefStorage.put(storedKey, bytes, { contentLength: bytes.length });
  const archive = await indexArchive(entityRefStorage, storedKey, stored.size, bytes.length);
  const blobId = randomUUID();
  await db.insert(fileBlobs).values({
    id: blobId,
    backend: "local",
    kind: "diff-snapshot",
    state: "live",
    objectKey: options.objectMissing ? `diff-snapshots/${ulid()}` : storedKey,
    sizeBytes: stored.size,
    sha256: stored.sha256,
  });
  await db.insert(diffSnapshots).values({
    id: ulid(),
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    scope: "task",
    commitSha: null,
    base: manifest.base,
    head: null,
    baseRef: manifest.baseRef,
    uncommittedIncluded: true,
    spawnIncarnationId: randomUUID(),
    seq: 1,
    blobId,
    contentHash: manifest.contentHash,
    manifest: archive,
    capturedAt: new Date(manifest.capturedAt),
  });
}

async function entityRefFixture(db: TestDb) {
  const fixture = await scaffoldTask(db, {
    freezeGitExecution: true,
    taskStatus: "running",
    coordinatorState: "idle",
    workerState: "idle",
  });
  await db.update(projects).set({ memoryEnabled: false }).where(eq(projects.id, fixture.projectId));
  const identity = {
    taskId: fixture.taskId,
    projectId: fixture.projectId,
    coordinatorAgentId: fixture.coordinator.id,
    executionGeneration: 0,
  };
  const submit = (commandId: string) =>
    submitResult(db, identity, { commandId, summary: "Entity refs", include: [] });
  const warnedAt = async () =>
    (
      await db
        .select({ at: tasks.entityRefWarnedAt })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId))
    )[0]?.at;
  const attempts = async () =>
    db.select().from(resultAttempts).where(eq(resultAttempts.taskId, fixture.taskId));
  return { fixture, submit, warnedAt, attempts };
}

const REF_DIFF = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,2 +1,2 @@",
  " const a = 1;",
  "-// see memory://9",
  "+// see memory://12",
  "",
].join("\n");

describe("once-per-task entity ref refusal", () => {
  it("maps added lines of a unified diff to their new-side line numbers", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts memory://1",
      "@@ -10,4 +10,5 @@ function f() {",
      " context",
      "-// removed memory://9",
      "+// added memory://12",
      "\\ No newline at end of file",
      " context",
      '+const ref = "unc://p/document/3";',
      "@@ -40 +41 @@",
      "+memory://7",
      "",
    ].join("\n");
    expect(addedLineRefs("a.ts", diff)).toEqual([
      { path: "a.ts", line: 11, ref: "memory://12" },
      { path: "a.ts", line: 13, ref: "unc://p/document/3" },
      { path: "a.ts", line: 41, ref: "memory://7" },
    ]);
  });

  it("refuses the first submission whose task diff adds refs, once", async () => {
    const { db, pglite } = await createTestDatabase();
    setFileStorageForTests("local", entityRefStorage);
    try {
      const { fixture, submit, warnedAt, attempts } = await entityRefFixture(db);
      await seedTaskScopeSnapshot(db, fixture, REF_DIFF);
      await commitArtifact(db, fixture, "a".repeat(40));

      await expect(submit("entity-refs:first")).rejects.toThrow(
        formatDiffEntityRefRefusal([{ path: "a.ts", line: 2, ref: "memory://12" }], 0),
      );
      expect(await warnedAt()).toBeInstanceOf(Date);
      expect(await attempts()).toEqual([]);

      const admitted = await submit("entity-refs:second");
      expect((await attempts()).map((attempt) => attempt.id)).toEqual([admitted.attemptId]);
    } finally {
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it("admits a clean diff without spending the check", async () => {
    const { db, pglite } = await createTestDatabase();
    setFileStorageForTests("local", entityRefStorage);
    try {
      const { fixture, submit, warnedAt, attempts } = await entityRefFixture(db);
      await seedTaskScopeSnapshot(db, fixture, REF_DIFF.replace("+// see memory://12", "+// b"));
      await commitArtifact(db, fixture, "a".repeat(40));
      await submit("entity-refs:clean");
      expect(await attempts()).toHaveLength(1);
      expect(await warnedAt()).toBeNull();
    } finally {
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it("admits when the snapshot object is missing from storage", async () => {
    const { db, pglite } = await createTestDatabase();
    setFileStorageForTests("local", entityRefStorage);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { fixture, submit, warnedAt, attempts } = await entityRefFixture(db);
      await seedTaskScopeSnapshot(db, fixture, REF_DIFF, { objectMissing: true });
      await commitArtifact(db, fixture, "a".repeat(40));
      await submit("entity-refs:unreadable");
      expect(await attempts()).toHaveLength(1);
      expect(await warnedAt()).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        "[results] task diff ref scan skipped",
        expect.objectContaining({ taskId: fixture.taskId }),
      );
    } finally {
      warn.mockRestore();
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the check unspent when an earlier preflight refuses", async () => {
    const { db, pglite } = await createTestDatabase();
    setFileStorageForTests("local", entityRefStorage);
    try {
      const { fixture, submit, warnedAt, attempts } = await entityRefFixture(db);
      if (!fixture.worker) throw new Error("worker fixture missing");
      await seedTaskScopeSnapshot(db, fixture, REF_DIFF);

      await db
        .update(taskStates)
        .set({ pausedAt: new Date("2026-11-13T13:00:00Z"), pausedBy: fixture.userId })
        .where(eq(taskStates.taskId, fixture.taskId));
      await expect(submit("entity-refs:paused")).rejects.toThrow(/paused/);
      expect(await warnedAt()).toBeNull();
      await db
        .update(taskStates)
        .set({ pausedAt: null, pausedBy: null })
        .where(eq(taskStates.taskId, fixture.taskId));

      await expect(submit("entity-refs:uncommitted")).rejects.toThrow(
        "commit all work before submitting the Result",
      );
      expect(await warnedAt()).toBeNull();

      await db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(db, fixture.taskId)),
        id: ulid(),
        taskId: fixture.taskId,
        agentId: fixture.worker.id,
        type: "commit",
        title: "Worker head",
        refData: { branch: "worker", sha: "c".repeat(40), message: "Worker head" },
      });
      await expect(submit("entity-refs:gap")).rejects.toThrow("newer than the coordinator commit");
      expect(await warnedAt()).toBeNull();
      expect(await attempts()).toEqual([]);
    } finally {
      setFileStorageForTests("local", null);
      await destroyTestDatabase(pglite);
    }
  });
});
