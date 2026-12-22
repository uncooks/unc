import {
  seedVerifiedGitCoordinator,
  verifiedGitExecution,
} from "../helpers/verified-git-execution";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import {
  documents,
  documentProposals,
  goalDocumentHeads,
  resultAttempts,
  resultAttemptMemberApprovals,
} from "@/server/db/schema";
import { authorizeRuntimeExactDocumentSource } from "@/server/engine/document-snapshots";
import { createDocumentAsHuman, resolveMcpDocumentRead } from "@/server/engine/documents";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { describeDbError } from "@/server/db/error";
import { childStatusEffects, updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
/**
 * Goalie Result acceptance stops the child coordinator and waits for its exit.
 * The exit arrives on the runtime socket, which handles one durable message at
 * a time, so no accept transaction may hold rows while StopAgent is in flight.
 * These specs pin that on real row locks, and pin the freeze's handling of a
 * stop another sweeper leased and of a goalie that reincarnates between the
 * runtime-I/O phases.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  agents,
  resultReviews,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { freezeGoalChildWriter } from "@/server/engine/results/goal-branch-head";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { withRuntimeMcpIoMutationPhases } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { registerGoalieTools } from "@/server/mcp/tools/goalie";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  runPostgresCleanup,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { flushBackgroundWork } from "@/server/engine/background";
import { expireLease } from "../helpers/postgres-task-state";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { TEST_CONNECTION_ID, TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mocked = currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => true),
  });
  vi.spyOn(actual, "authorityForRuntime").mockImplementation(mocked.authorityForRuntime);
  vi.spyOn(actual, "isRuntimeConnected").mockImplementation(mocked.isRuntimeConnected);
  vi.spyOn(actual, "runtimeHasCapability").mockImplementation(mocked.runtimeHasCapability);
  return mocked;
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand: accept, checkedSpyOn } =
    await import("../helpers/runtime-command-mocks");
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(accept);
  return actual;
});

type Handler = (
  input: Record<string, JsonValue>,
  extra: { requestId: string },
) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;

/** Head of the child Result snapshot seeded by `seedSubmittedGoalChildResult`. */
const SUBMITTED_HEAD = "a".repeat(40);
const MERGE_SHA = "c".repeat(40);

interface AcceptFixture {
  scaffold: ScaffoldResult;
  session: ResolvedMcpSession;
  runtimeId: string;
  childId: string;
  coordinatorId: number;
  incarnation: string;
  attemptRef: string;
  freezeInput: Parameters<typeof freezeGoalChildWriter>[1];
}

describePostgres("goal-child accept writer freeze", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let actor: PostgresSession;
  let ingest: PostgresSession;
  let sweeper: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal_child_accept_freeze",
      schema: { kind: "app" },
    });
    seeder = await env.session("accept freeze seeder");
    actor = await env.session("goalie accept");
    ingest = await env.session("runtime exit ingestion");
    sweeper = await env.session("competing effect sweeper");
    setTestDb(seeder.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });

  async function makeFixture(): Promise<AcceptFixture> {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: `g-${ulid()}`,
      taskStatus: "running",
      coordinatorState: "working",
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: scaffold.accountId,
      name: `accept-freeze-runtime-${ulid()}`,
    });
    await seeder.db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: TEST_CONNECTION_ID, activeConnectionSeq: 0 })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seeder.db, runtimeId);
    await updateTaskPolicy(seeder.db, scaffold.taskId, { kind: "goal" });
    await seedVerifiedGitCoordinator(seeder.db, scaffold);
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
    await seeder.db
      .update(taskStates)
      .set({ phase: "execute" })
      .where(eq(taskStates.taskId, scaffold.taskId));
    await seeder.db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
        branchName: "goal-branch",
      })
      .where(eq(agents.id, scaffold.coordinator.id));

    const session: ResolvedMcpSession = {
      ...buildMcpSession(scaffold, "coordinator", {
        taskKind: "goal",
        isGoalie: true,
        scopeTaskId: scaffold.taskId,
      }),
      agentRuntimeId: runtimeId,
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
    };

    const childId = ulid();
    const [goal] = await seeder.db
      .select({ remoteId: tasks.remoteId })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    if (!goal?.remoteId) throw new Error("Goal repository is not pinned");
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: scaffold.projectId,
        number: 2,
        kind: "regular",
        deliveryCode: "required",
        resultRequirement: "required",
        workflowId: scaffold.workflowId,
        goalTaskId: scaffold.taskId,
        parentTaskId: scaffold.taskId,
        relatedTaskId: scaffold.taskId,
        runtimeId,
        remoteId: goal.remoteId,
        baseBranch: "goal-branch",
        slug: `c-${childId}`,
        title: "Goal child",
        content: "Finish the child",
        requirePlanApproval: false,
        createdBy: scaffold.userId,
      }),
      commandId: `fixture:accept-freeze-child:${childId}`,
      ingress: "mcp_agent",
      receipt: { scope: "project", scopeId: scaffold.projectId },
    });
    await installLegacyTaskStatusPreset(seeder.db, childId, "review");
    const incarnation = crypto.randomUUID();
    const [coordinator] = await seeder.db
      .insert(agents)
      .values({
        taskId: childId,
        ...verifiedGitExecution(scaffold.projectId),
        runtimeId,
        roleId: scaffold.coordinatorRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/worktrees/${childId}`,
        branchName: "child-branch",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id });
    if (!coordinator) throw new Error("child coordinator fixture missing");
    const result = await seedSubmittedGoalChildResult(seeder.db, childId);
    await seeder.db
      .update(agents)
      .set({
        state: "working",
        pid: 7301,
        executionGeneration: 1,
        turnIncarnationId: incarnation,
        turnEpoch: 1,
      })
      .where(eq(agents.id, coordinator.id));
    await seedAgentLifecycleProjection(seeder.db, coordinator.id);

    const roundId = ulid();
    const serial = await allocateTaskOwnedProjectSerial(seeder.db, childId, "validation");
    await seeder.db.insert(validationRounds).values({
      id: roundId,
      projectId: scaffold.projectId,
      taskId: childId,
      targetKind: "result",
      resultId: result.result_id,
      attemptId: result.attempt_id,
      status: "settled",
      settlementReason: "accept freeze fixture",
      settledAt: new Date(),
    });
    await seeder.db.insert(validations).values({
      id: ulid(),
      projectId: serial.projectId,
      number: serial.number,
      taskId: childId,
      roundId,
      attemptId: result.attempt_id,
      kind: "result",
      status: "completed",
      result: "accept freeze fixture complete",
      requesterKind: "goalie",
      requesterTaskId: scaffold.taskId,
      completedAt: new Date(),
    });

    return {
      scaffold,
      session,
      runtimeId,
      childId,
      coordinatorId: coordinator.id,
      incarnation,
      attemptRef: result.attempt_ref,
      freezeInput: {
        taskId: childId,
        projectId: scaffold.projectId,
        reviewOwner: { kind: "result_attempt", id: result.attempt_id },
        goalReviewAuthority: {
          goalTaskId: scaffold.taskId,
          goalieAgentId: session.agentId,
          executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
          spawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
          resultId: result.result_id,
          attemptId: result.attempt_id,
        },
      },
    };
  }

  /** Commit the coordinator's exact exit the way runtime signal ingestion does. */
  async function commitExactExit(
    db: AppDb,
    fixture: AcceptFixture,
    lockFirst?: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<void>,
  ) {
    await db.transaction(async (tx) => {
      await lockFirst?.(tx);
      const [owner] = await tx
        .select({ lastLifecycleEventId: agents.lastLifecycleEventId })
        .from(agents)
        .where(eq(agents.id, fixture.coordinatorId));
      const exit = await appendAndProjectAgentLifecycle(tx, {
        taskId: fixture.childId,
        agentId: fixture.coordinatorId,
        dedupeKey: `test:accept-freeze-exit:${fixture.childId}`,
        previousLifecycleEventId: owner?.lastLifecycleEventId ?? null,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: fixture.coordinatorId,
          runtimeId: fixture.runtimeId,
          executionGeneration: 1,
          spawnIncarnationId: fixture.incarnation,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      });
      if (!exit.applied) throw new Error("exact exit was not applied");
    });
  }

  /**
   * A runtime that answers the goal-head and lineage probes, and runs
   * `onStop` while StopAgent is in flight, before its ACK returns.
   */
  function fakeRuntime(onStop: () => Promise<void> = () => Promise.resolve()) {
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      const ack = await acceptRuntimeCommand(...args);
      if (command.type === "StopAgent") {
        await onStop();
        return ack;
      }
      if (command.type === "WorktreeStatus") {
        return {
          ...ack,
          result: {
            gitBacked: true,
            branch: "goal-branch",
            head: MERGE_SHA,
            dirty: false,
            changedPaths: [],
            changedCount: 0,
          },
        };
      }
      if (command.type === "InspectGitMerge") {
        return {
          ...ack,
          result: {
            submittedSha: SUBMITTED_HEAD,
            acceptedHeadSha: SUBMITTED_HEAD,
            mergeCommitSha: MERGE_SHA,
            parentShas: ["d".repeat(40), SUBMITTED_HEAD],
            submittedIsAncestor: true,
            acceptedIsAncestorOfMerge: true,
            canonicalHeadSha: MERGE_SHA,
            mergeIsOnCanonicalFirstParent: true,
          },
        };
      }
      return ack;
    });
  }

  function sentTypes(): string[] {
    return vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1].type);
  }

  function acceptHandler(session: ResolvedMcpSession): Handler {
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: object, handler: Handler) {
        handlers.set(name, handler);
        return {};
      },
    } as unknown as McpServer;
    const plainFence: RunMutationTool = () => {
      throw new Error("Result acceptance must not take the plain mutation fence");
    };
    // The production phase runner, with the `withMcpMeta` carrier stripped the
    // way `runTool` strips it.
    const phased: RunRuntimeIoMutationTool = async (name, _input, fn) => {
      try {
        const value = await withRuntimeMcpIoMutationPhases(actor.db, session, name, fn);
        return okJson(
          typeof value === "object" && value !== null && "_brand" in value && "data" in value
            ? (value as { data: JsonValue }).data
            : (value as JsonValue),
        );
      } catch (error) {
        return errText(error instanceof Error ? error.message : "error");
      }
    };
    registerGoalieTools(server, session, plainFence, phased);
    const accept = handlers.get("accept");
    if (!accept) throw new Error("accept was not registered");
    return accept;
  }

  async function stopEffect(childId: string) {
    const [effect] = await seeder.db
      .select({ id: taskEffects.id, state: taskEffects.state })
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, childId), eq(taskEffects.effectKind, "runtime_stop")));
    if (!effect) throw new Error("freeze stop effect missing");
    return effect;
  }

  async function freezeConfirmedAt(coordinatorId: number) {
    const [row] = await seeder.db
      .select({ confirmedAt: agents.goalAcceptanceFreezeStopConfirmedAt })
      .from(agents)
      .where(eq(agents.id, coordinatorId));
    return row?.confirmedAt ?? null;
  }

  it("refuses before reservation/freeze until a member approves, then accepts with merge evidence", async () => {
    const fixture = await makeFixture();
    await updateTaskPolicy(seeder.db, fixture.childId, { userManaged: true });
    fakeRuntime();
    const response = await acceptHandler(fixture.session)(
      { ref: fixture.attemptRef },
      { requestId: ulid() },
    );
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(
      "user-managed child: waiting for member approval of attempt 1",
    );
    expect(sentTypes()).not.toContain("StopAgent");
    expect(sentTypes()).not.toContain("InspectGitMerge");
    expect(
      await seeder.db.select().from(resultReviews).where(eq(resultReviews.taskId, fixture.childId)),
    ).toEqual([]);
    expect(
      await seeder.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, fixture.childId), eq(taskEffects.effectKind, "runtime_stop")),
        ),
    ).toEqual([]);
    const authority = fixture.freezeInput.goalReviewAuthority;
    expect(
      await acceptResultAsMember(actor.db, {
        taskId: fixture.childId,
        resultId: authority.resultId,
        attemptId: authority.attemptId,
        actorUserId: fixture.scaffold.userId,
        commandId: "member-approved-before-goalie",
        action: { kind: "approve_deliverable", ownerKind: "result", ownerId: authority.attemptId },
      }),
    ).toMatchObject({ approved: true });
    expect(
      (
        await seeder.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, authority.attemptId))
      )[0]?.state,
    ).toBe("submitted");
    fakeRuntime(() => commitExactExit(ingest.db, fixture));
    const accepted = await acceptHandler(fixture.session)(
      { ref: fixture.attemptRef },
      { requestId: ulid() },
    );
    expect(accepted.isError, JSON.stringify(accepted.content)).toBeUndefined();
    expect(
      (
        await seeder.db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.taskId, fixture.childId))
      )[0],
    ).toMatchObject({ state: "committed", acceptedHeadSha: SUBMITTED_HEAD });
  });

  it("locks parent before approving and refuses the attempt cancelled while it waits", async () => {
    const fixture = await makeFixture();
    await updateTaskPolicy(seeder.db, fixture.childId, { userManaged: true });
    const holder = await env.session("approval cancellation holder");
    const approver = await env.session("member approving cancelled child");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [fixture.scaffold.taskId]);
    const authority = fixture.freezeInput.goalReviewAuthority;
    const approval = acceptResultAsMember(approver.db, {
      taskId: fixture.childId,
      resultId: authority.resultId,
      attemptId: authority.attemptId,
      actorUserId: fixture.scaffold.userId,
      commandId: "approve-after-cancel",
      action: { kind: "approve_deliverable", ownerKind: "result", ownerId: authority.attemptId },
    });
    const outcome = approval.then(
      (value) => ({ ok: true as const, value }),
      () => ({ ok: false as const }),
    );
    try {
      expect(await env.waitUntilBlocked(approver)).toContain(holder.pid);
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [fixture.childId]);
      await holder.query("UPDATE result_attempts SET state='cancelled' WHERE id=$1", [
        authority.attemptId,
      ]);
      await holder.query("UPDATE task_results SET state='cancelled' WHERE id=$1", [
        authority.resultId,
      ]);
    } finally {
      await holder.query("COMMIT");
    }
    expect((await outcome).ok).toBe(false);
    expect(
      await seeder.db
        .select()
        .from(resultAttemptMemberApprovals)
        .where(eq(resultAttemptMemberApprovals.taskId, fixture.childId)),
    ).toEqual([]);
    expect(
      (await childStatusEffects(seeder.db, fixture.childId)).filter(
        (row) => row.status === "member_approved",
      ),
    ).toEqual([]);
  });

  it("accepts on the first call while exit ingestion locks the goal, child and coordinator rows", async () => {
    const fixture = await makeFixture();
    fakeRuntime(() =>
      commitExactExit(ingest.db, fixture, async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx.execute(
          sql`SELECT id FROM tasks WHERE id IN (${fixture.scaffold.taskId}, ${fixture.childId}) FOR UPDATE`,
        );
        await tx.execute(sql`SELECT id FROM agents WHERE id = ${fixture.coordinatorId} FOR UPDATE`);
      }),
    );

    const response = await acceptHandler(fixture.session)(
      { ref: fixture.attemptRef },
      { requestId: ulid() },
    );

    expect(response.isError, JSON.stringify(response.content)).toBeUndefined();
    expect(JSON.parse(response.content[0]?.text ?? "{}")).toMatchObject({ ok: true });
    expect(sentTypes().filter((type) => type === "StopAgent")).toHaveLength(1);
    expect(await freezeConfirmedAt(fixture.coordinatorId)).toBeInstanceOf(Date);
    const [review] = await seeder.db
      .select({ state: resultReviews.state, acceptedHeadSha: resultReviews.acceptedHeadSha })
      .from(resultReviews)
      .where(eq(resultReviews.taskId, fixture.childId));
    expect(review).toEqual({ state: "committed", acceptedHeadSha: SUBMITTED_HEAD });
  });

  it("holds no transaction or row lock while the live writer stops and the lineage probes run", async () => {
    const fixture = await makeFixture();
    const observed: { command: string; locks: number; idleInTx: boolean }[] = [];
    const observe = async (command: string) => {
      const [activity] = await env.readCommitted<{ locks: number; idle_in_tx: boolean }>(
        `SELECT (SELECT count(*)::int FROM pg_locks WHERE pid = $1
                   AND locktype IN ('relation', 'tuple', 'transactionid')) AS locks,
                EXISTS (SELECT 1 FROM pg_stat_activity
                   WHERE pid = $1 AND state = 'idle in transaction') AS idle_in_tx`,
        [actor.pid],
      );
      observed.push({
        command,
        locks: activity?.locks ?? -1,
        idleInTx: activity?.idle_in_tx ?? true,
      });
    };
    fakeRuntime(async () => {
      await observe("StopAgent");
      await commitExactExit(ingest.db, fixture);
    });
    const answer = vi.mocked(sendRuntimeCommand).getMockImplementation();
    if (!answer) throw new Error("fake runtime missing");
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "WorktreeStatus" || args[1].type === "InspectGitMerge")
        await observe(args[1].type);
      return answer(...args);
    });

    const response = await acceptHandler(fixture.session)(
      { ref: fixture.attemptRef },
      { requestId: ulid() },
    );

    expect(response.isError, JSON.stringify(response.content)).toBeUndefined();
    expect(JSON.parse(response.content[0]?.text ?? "{}")).toMatchObject({ ok: true });
    // Freeze, stop wait and lineage all ran, each outside any open transaction.
    expect(observed.map((o) => o.command)).toEqual(
      expect.arrayContaining(["StopAgent", "WorktreeStatus", "InspectGitMerge"]),
    );
    expect(observed.filter((o) => o.locks !== 0 || o.idleInTx)).toEqual([]);
    const [review] = await seeder.db
      .select({ state: resultReviews.state })
      .from(resultReviews)
      .where(eq(resultReviews.taskId, fixture.childId));
    expect(review).toEqual({ state: "committed" });
  });

  it("settles a leased stop before releasing its freeze while the ACK is parked", async () => {
    const fixture = await makeFixture();
    const parked = barrier();
    const stopReleased = barrier();
    // The competing sweeper dispatches StopAgent and parks before its ACK.
    fakeRuntime(async () => {
      parked.release();
      await stopReleased.wait;
    });
    let ownerSweep: Promise<unknown> | undefined;
    let exitCommitted = false;
    let exitLanded: Promise<void> | undefined;

    const frozen = await freezeGoalChildWriter(actor.db, fixture.freezeInput, {
      afterPrepared: async () => {
        const effect = await stopEffect(fixture.childId);
        ownerSweep = runEffectSweep(sweeper.db, { effectIds: [effect.id], limit: 1 });
        await parked.wait;
        expect((await stopEffect(fixture.childId)).state).toBe("leased");
        // Lands after the freeze has started waiting on the leased stop.
        exitLanded = new Promise((resolve) => setTimeout(resolve, 500))
          .then(() => commitExactExit(ingest.db, fixture))
          .then(() => {
            exitCommitted = true;
          });
      },
    });

    expect(exitCommitted).toBe(true);
    expect(frozen.coordinatorAgentId).toBe(fixture.coordinatorId);
    expect(await freezeConfirmedAt(fixture.coordinatorId)).toBeInstanceOf(Date);
    expect((await stopEffect(fixture.childId)).state).toBe("succeeded");
    // Acceptance releases the freeze before the parked handler resumes.
    await ingest.db
      .update(agents)
      .set({
        goalAcceptanceFreezeToken: null,
        goalAcceptanceFreezeStopConfirmedAt: null,
      })
      .where(eq(agents.id, fixture.coordinatorId));

    stopReleased.release();
    await exitLanded;
    await expect(ownerSweep).resolves.toMatchObject({ claimed: 1 });
    expect((await stopEffect(fixture.childId)).state).toBe("succeeded");
    expect(sentTypes().filter((type) => type === "StopAgent")).toHaveLength(1);
  });

  it("resumes a stop whose lease holder stalled once lease recovery re-arms it", async () => {
    const fixture = await makeFixture();
    fakeRuntime(() => commitExactExit(ingest.db, fixture));
    let effectId = "";
    await expect(
      freezeGoalChildWriter(actor.db, fixture.freezeInput, {
        afterPrepared: async () => {
          effectId = (await stopEffect(fixture.childId)).id;
          expect(await claimEffects(sweeper.db, { effectIds: [effectId], limit: 1 })).toHaveLength(
            1,
          );
        },
        exitWaitMs: 300,
      }),
    ).rejects.toThrow(/goal-child writer stop is not confirmed/);
    expect(sentTypes()).not.toContain("StopAgent");

    await expireLease(seeder, effectId);
    await sweepExpiredLeases(sweeper.db);
    expect((await stopEffect(fixture.childId)).state).toBe("pending");

    await expect(freezeGoalChildWriter(actor.db, fixture.freezeInput)).resolves.toMatchObject({
      coordinatorAgentId: fixture.coordinatorId,
    });
    expect(sentTypes().filter((type) => type === "StopAgent")).toHaveLength(1);
    expect((await stopEffect(fixture.childId)).state).toBe("succeeded");
  });

  it("settles a stop still pending behind its retry gate before releasing its freeze", async () => {
    const fixture = await makeFixture();
    fakeRuntime();

    const frozen = await freezeGoalChildWriter(actor.db, fixture.freezeInput, {
      afterPrepared: async () => {
        const effect = await stopEffect(fixture.childId);
        // A retryable failure parked the stop; the writer exits on its own.
        await seeder.db
          .update(taskEffects)
          .set({ retryNotBefore: sql`clock_timestamp() + interval '1 hour'` })
          .where(eq(taskEffects.id, effect.id));
        await commitExactExit(ingest.db, fixture);
      },
    });

    expect(frozen.coordinatorAgentId).toBe(fixture.coordinatorId);
    expect(await freezeConfirmedAt(fixture.coordinatorId)).toBeInstanceOf(Date);
    const [settled] = await seeder.db
      .select({
        state: taskEffects.state,
        leaseToken: taskEffects.leaseToken,
        retryNotBefore: taskEffects.retryNotBefore,
      })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, fixture.childId), eq(taskEffects.effectKind, "runtime_stop")),
      );
    expect(settled).toEqual({ state: "succeeded", leaseToken: null, retryNotBefore: null });
    expect(sentTypes()).not.toContain("StopAgent");
  });

  it("refuses when the goalie reincarnates between phase 1 and the goal-head probe", async () => {
    const fixture = await makeFixture();
    fakeRuntime();
    const answer = vi.mocked(sendRuntimeCommand).getMockImplementation();
    if (!answer) throw new Error("fake runtime missing");
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "WorktreeStatus") {
        await ingest.db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, fixture.session.agentId));
      }
      return answer(...args);
    });

    const response = await acceptHandler(fixture.session)(
      { ref: fixture.attemptRef },
      { requestId: ulid() },
    );

    expect(response.isError).toBe(true);
    expect(response.content[0]?.text).toContain("goalie session is no longer authoritative");
    expect(sentTypes()).toEqual(["WorktreeStatus"]);
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
      agentId: String(fixture.session.agentId),
      expectedExecutionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      expectedSpawnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
    });
    expect(
      await seeder.db
        .select({ state: resultReviews.state })
        .from(resultReviews)
        .where(
          and(eq(resultReviews.taskId, fixture.childId), eq(resultReviews.state, "committed")),
        ),
    ).toEqual([]);
    expect(await freezeConfirmedAt(fixture.coordinatorId)).toBeNull();
  });
});

describePostgres("goal child document acceptance freeze", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "goal-child-accept-freeze",
      schema: { kind: "app" },
    });
    seeder = await env.session("seed");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  // Only the database is shared. Each case owns its sessions and closes them when it ends,
  // so finished cases' idle backends do not accumulate until the file's teardown.
  const actors: PostgresSession[] = [];
  async function caseSession(name: string, options?: Parameters<PostgresTestEnv["session"]>[1]) {
    const actor = await env.session(name, options);
    actors.push(actor);
    return actor;
  }
  afterEach(async () => {
    await runPostgresCleanup([
      flushBackgroundWork,
      ...actors.splice(0).map((actor) => () => actor.end()),
    ]);
  });

  const settled = <T>(operation: Promise<T>) =>
    operation.then(
      (value) => ({ ok: true as const, value }),
      (error: Error) => ({ ok: false as const, error }),
    );
  async function fixture() {
    const goal = await scaffoldTask(seeder.db, { withWorker: false, taskStatus: "running" });
    await updateTaskPolicy(seeder.db, goal.taskId, {
      kind: "goal",
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    getTaskEntityStore().evict(goal.taskId);
    const source = await scaffoldTask(seeder.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
    });
    const human = { projectId: source.projectId, userId: goal.userId };
    const document = await createDocumentAsHuman(
      seeder.db,
      { projectId: source.projectId, userId: goal.userId },
      {
        placement: "library",
        title: "Shared goal guide",
        kind: "general",
        body: "base",
        rationale: "Concurrency fixture",
      },
    );
    const grant = {
      documentId: document.id,
      taskId: goal.taskId,
      revisionId: document.revision.id,
      role: "reference" as const,
      agentAccess: "edit" as const,
    };
    const granted = await grantDocumentAttachmentAsHuman(seeder.db, human, grant);
    let number = 1;
    async function child() {
      number += 1;
      const taskId = ulid();
      await createTaskWithLifecycle(seeder.db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: goal.projectId,
          number,
          slug: `child-${number}`,
          title: `Child ${number}`,
          content: "Edit the guide",
          createdBy: goal.userId,
          workflowId: goal.workflowId,
          relatedTaskId: goal.taskId,
          goalTaskId: null,
          parentTaskId: null,
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: goal.projectId },
      });
      await updateTaskPolicy(seeder.db, taskId, {
        resultRequirement: "required",
        validationEffort: "off",
      });
      await installLegacyTaskStatusPreset(seeder.db, taskId, "running");
      const [agent] = await seeder.db
        .insert(agents)
        .values({
          taskId,
          roleId: goal.coordinatorRoleId,
          state: "working",
          worktreePath: "",
          branchName: "",
          agentConfig: { type: "claude", model: "opus" },
          wireName: "coordinator",
        })
        .returning();
      if (!agent) throw new Error("child coordinator missing");
      const session = buildMcpSession(
        {
          ...goal,
          taskId,
          taskNumber: number,
          coordinator: { id: agent.id, wireName: agent.wireName },
        },
        "coordinator",
      );
      return { taskId, agent, session };
    }
    return { goal, document, human, grant, child, attachmentId: granted.attachment.id };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Child = Awaited<ReturnType<Fixture["child"]>>;
  async function propose(db: PostgresSession["db"], child: Child, ref: string, body: string) {
    const result = await updateDocumentProposal(
      db,
      child.session,
      { ref, body, rationale: "Child edit" },
      documentProposalMutationCommand(child.session, "update_document", Date.now()),
    );
    const parsed = parseDocumentTaskRefSource(result.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("missing proposal ref");
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(
        and(
          eq(documentProposals.taskId, child.taskId),
          eq(documentProposals.number, parsed.proposal),
        ),
      );
    if (!proposal) throw new Error("missing proposal");
    return { ...result, proposal };
  }
  function submit(db: PostgresSession["db"], f: Fixture, child: Child, ref: string) {
    return commitResultSubmission(db, {
      taskId: child.taskId,
      projectId: f.goal.projectId,
      coordinatorAgentId: child.agent.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Edited guide", include: [ref] },
      repository: null,
    });
  }
  function accept(
    db: PostgresSession["db"],
    f: Fixture,
    child: Child,
    submitted: { resultId: string; attemptId: string },
  ) {
    return acceptResultAttempt(db, {
      taskId: child.taskId,
      resultId: submitted.resultId,
      attemptId: submitted.attemptId,
      actor: { kind: "user", id: f.goal.userId },
      decision: "accept",
      commandId: ulid(),
    });
  }

  it.each([false, true])(
    "first-wins child accepts serialize with existing head=%s",
    async (existing) => {
      const f = await fixture();
      let base = f.document.resultRef;
      if (existing) {
        const initial = await f.child();
        const proposed = await propose(seeder.db, initial, base, "initial tip");
        const submitted = await submit(seeder.db, f, initial, proposed.result_ref);
        await accept(seeder.db, f, initial, submitted);
        base = proposed.result_ref;
      }
      const firstChild = await f.child();
      const secondChild = await f.child();
      const firstProposal = await propose(seeder.db, firstChild, base, "first edit");
      const secondProposal = await propose(seeder.db, secondChild, base, "second edit");
      const firstResult = await submit(seeder.db, f, firstChild, firstProposal.result_ref);
      const secondResult = await submit(seeder.db, f, secondChild, secondProposal.result_ref);
      const holder = await caseSession("accept holder");
      const first = await caseSession("first accept");
      const second = await caseSession("second accept");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.goal.taskId]);
      const a = settled(accept(first.db, f, firstChild, firstResult));
      let b: typeof a | undefined;
      try {
        expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
        b = settled(accept(second.db, f, secondChild, secondResult));
        expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
        expect(
          await env.readCommitted("SELECT id FROM goal_document_heads WHERE goal_task_id=$1", [
            f.goal.taskId,
          ]),
        ).toHaveLength(existing ? 1 : 0);
      } finally {
        await holder.query("COMMIT");
      }
      const outcomes = await Promise.all([a, b]);
      expect(outcomes.map((row) => row.ok)).toEqual([true, false]);
      const loser = outcomes[1];
      expect(!loser.ok && loser.error.message).toContain(firstProposal.result_ref);
      const heads = await seeder.db
        .select()
        .from(goalDocumentHeads)
        .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId));
      expect(heads).toHaveLength(1);
      expect(heads[0]).toMatchObject({
        proposalId: firstProposal.proposal.id,
        state: "pending",
        generation: existing ? 2 : 1,
      });
      expect(
        (
          await seeder.db
            .select()
            .from(documentProposals)
            .where(eq(documentProposals.id, secondProposal.proposal.id))
        )[0]?.state,
      ).toBe("conflicted");
      expect(
        (
          await seeder.db
            .select()
            .from(resultAttempts)
            .where(eq(resultAttempts.id, secondResult.attemptId))
        )[0]?.state,
      ).toBe("changes_requested");
      expect(
        (
          await seeder.db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, secondResult.attemptId))
        )[0]?.feedback,
      ).toContain(`doc get ${firstProposal.result_ref}`);
      expect(
        (await seeder.db.select().from(documents).where(eq(documents.id, f.document.id)))[0]?.body,
      ).toBe("base");
    },
  );

  it("refuses accept waiting behind committed goal cancellation", async () => {
    const f = await fixture();
    const child = await f.child();
    const proposed = await propose(seeder.db, child, f.document.resultRef, "cancelled goal edit");
    const submitted = await submit(seeder.db, f, child, proposed.result_ref);
    const holder = await caseSession("cancel goal holder");
    const canceller = await caseSession("cancel goal");
    const accepter = await caseSession("accept after cancel");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.goal.taskId]);
    const cancellation = settled(
      claimTaskCloseTransition(canceller.db, f.goal.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
      }),
    );
    let acceptance: ReturnType<typeof settled<Awaited<ReturnType<typeof accept>>>> | undefined;
    try {
      expect(await env.waitUntilBlocked(canceller)).toContain(holder.pid);
      acceptance = settled(accept(accepter.db, f, child, submitted));
      expect(await env.waitUntilBlocked(accepter)).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
    }
    const cancellationOutcome = await cancellation;
    if (!cancellationOutcome.ok) throw new Error("cancellation failed");
    expect(cancellationOutcome.value).not.toBeNull();
    expect(
      await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id=$1", [
        f.goal.taskId,
      ]),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    const acceptanceOutcome = await acceptance;
    expect(
      await env.readCommitted(
        "SELECT id FROM goal_document_heads WHERE goal_task_id=$1 AND state='pending'",
        [f.goal.taskId],
      ),
    ).toEqual([]);
    expect(acceptanceOutcome.ok).toBe(false);
    expect(
      (
        await seeder.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, proposed.proposal.id))
      )[0]?.state,
    ).toBe("pending");
    expect(
      await env.readCommitted(
        "SELECT id FROM goal_document_heads WHERE goal_task_id=$1 AND state='pending'",
        [f.goal.taskId],
      ),
    ).toEqual([]);
  });

  it.each(["accept", "revoke"] as const)(
    "serializes %s first against goal-grant revocation",
    async (firstOperation) => {
      const f = await fixture();
      const child = await f.child();
      const proposed = await propose(seeder.db, child, f.document.resultRef, "grant race edit");
      const submitted = await submit(seeder.db, f, child, proposed.result_ref);
      const holder = await caseSession("grant order holder");
      const acceptQueries: string[] = [];
      const revokeQueries: string[] = [];
      const accepter = await caseSession("grant accept", {
        onQuery: (query) => {
          acceptQueries.push(query);
        },
      });
      const revoker = await caseSession("grant revoke", {
        onQuery: (query) => {
          revokeQueries.push(query);
        },
      });
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.goal.taskId]);
      const runAccept = () => settled(accept(accepter.db, f, child, submitted));
      const runRevoke = () =>
        settled(revokeDocumentAttachmentAsHuman(revoker.db, f.human, f.grant));
      const first = firstOperation === "accept" ? runAccept() : runRevoke();
      let second:
        | typeof first
        | ReturnType<typeof runAccept>
        | ReturnType<typeof runRevoke>
        | undefined;
      try {
        expect(
          await env.waitUntilBlocked(firstOperation === "accept" ? accepter : revoker),
        ).toContain(holder.pid);
        second = firstOperation === "accept" ? runRevoke() : runAccept();
        expect(
          await env.waitUntilBlocked(firstOperation === "accept" ? revoker : accepter),
        ).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const results = await Promise.all([first, second]);
      if (!results[0].ok)
        throw new Error(
          `first operation failed: ${describeDbError(results[0].error)?.message ?? results[0].error.message}\nAccept row locks: ${acceptQueries.filter((q) => /for (update|share|no key update)/i.test(q)).join("\n")}\nRevoke row locks: ${revokeQueries.filter((q) => /for (update|share|no key update)/i.test(q)).join("\n")}`,
        );
      expect(results[0].ok).toBe(true);
      const accepted = results[firstOperation === "accept" ? 0 : 1];
      expect(accepted.ok).toBe(firstOperation === "accept");
      if (!accepted.ok)
        expect(accepted.error.message).toMatch(/edit authority is no longer active/);
      expect(
        await env.readCommitted("SELECT id FROM goal_document_heads WHERE goal_task_id=$1", [
          f.goal.taskId,
        ]),
      ).toHaveLength(firstOperation === "accept" ? 1 : 0);
    },
  );

  it.each([
    ["bare", "read"],
    ["bare", "revoke"],
    ["signed-source", "read"],
    ["signed-source", "revoke"],
  ] as const)("rechecks inherited %s authority with %s first", async (kind, firstOperation) => {
    const f = await fixture();
    const child = await f.child();
    const runtime = await createTestRuntime(seeder.db, {
      accountId: f.goal.accountId,
    });
    const incarnation = crypto.randomUUID();
    await seeder.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
      .where(eq(agents.id, child.agent.id));
    const holder = await caseSession("read grant holder");
    const reader = await caseSession("inherited reader");
    const revoker = await caseSession("inherited revoker");
    const read = async () => {
      if (kind === "bare")
        return (
          (await resolveMcpDocumentRead(reader.db, child.session, f.document.wire)).body === "base"
        );
      const snapshot = await authorizeRuntimeExactDocumentSource(reader.db, {
        taskId: child.taskId,
        agentId: child.agent.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        requiredAttachmentId: f.attachmentId,
        source: { kind: "document_revision", id: f.document.revision.id },
      });
      return snapshot?.body === "base";
    };
    const revoke = async () => {
      await revokeDocumentAttachmentAsHuman(revoker.db, f.human, f.grant);
      return true;
    };
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM task_attachments WHERE id=$1 FOR UPDATE", [f.attachmentId]);
    const first = settled(firstOperation === "read" ? read() : revoke());
    let second: typeof first | undefined;
    try {
      expect(await env.waitUntilBlocked(firstOperation === "read" ? reader : revoker)).toContain(
        holder.pid,
      );
      second = settled(firstOperation === "read" ? revoke() : read());
      expect(
        await env.waitUntilBlocked(firstOperation === "read" ? revoker : reader),
      ).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
    }
    const results = await Promise.all([first, second]);
    expect(results[0].ok).toBe(true);
    const readResult = results[firstOperation === "read" ? 0 : 1];
    expect(readResult.ok ? readResult.value : false).toBe(firstOperation === "read");
    if (!readResult.ok) expect(readResult.error.message).toMatch(/not found|unavailable|attached/i);
    expect(
      await env.readCommitted(
        "SELECT id FROM task_attachments WHERE id=$1 AND revoked_at IS NOT NULL",
        [f.attachmentId],
      ),
    ).toHaveLength(1);
    expect(await read().catch(() => false)).toBe(false);
  });

  it.each(["write", "submit"] as const)(
    "keeps lineage when a child %s races sibling acceptance",
    async (operationKind) => {
      const f = await fixture();
      const initial = await f.child();
      const initialProposal = await propose(
        seeder.db,
        initial,
        f.document.resultRef,
        "initial goal tip",
      );
      await accept(
        seeder.db,
        f,
        initial,
        await submit(seeder.db, f, initial, initialProposal.result_ref),
      );
      const editor = await f.child();
      const sibling = await f.child();
      const siblingProposal = await propose(
        seeder.db,
        sibling,
        initialProposal.result_ref,
        "sibling edit",
      );
      const siblingResult = await submit(seeder.db, f, sibling, siblingProposal.result_ref);
      const editorProposal =
        operationKind === "submit"
          ? await propose(seeder.db, editor, initialProposal.result_ref, "editor edit")
          : null;
      const holder = await caseSession("lineage document holder");
      const writer = await caseSession("lineage editor");
      const accepter = await caseSession("lineage sibling accept");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM documents WHERE id=$1 FOR UPDATE", [f.document.id]);
      const edit =
        operationKind === "write"
          ? settled(propose(writer.db, editor, initialProposal.result_ref, "editor edit"))
          : settled(submit(writer.db, f, editor, editorProposal?.result_ref ?? "missing"));
      let acceptance: ReturnType<typeof settled<Awaited<ReturnType<typeof accept>>>> | undefined;
      try {
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        acceptance = settled(accept(accepter.db, f, sibling, siblingResult));
        expect(await env.waitUntilBlocked(accepter)).not.toHaveLength(0);
      } finally {
        await holder.query("COMMIT");
      }
      const written = await edit;
      const accepted = await acceptance;
      if (!accepted.ok) throw accepted.error;
      if (!written.ok)
        throw new Error(
          `child ${operationKind} failed: ${describeDbError(written.error)?.message ?? written.error.message}`,
        );
      expect(written.ok).toBe(true);
      const [head] = await seeder.db
        .select()
        .from(goalDocumentHeads)
        .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId));
      expect(head).toMatchObject({
        proposalId: siblingProposal.proposal.id,
        generation: 2,
        state: "pending",
      });
      expect(siblingProposal.proposal.baseProposalId).toBe(initialProposal.proposal.id);
      if (operationKind === "submit" && "attemptId" in written.value) {
        const loser = settled(accept(writer.db, f, editor, written.value));
        expect((await loser).ok).toBe(false);
        expect(
          (
            await seeder.db
              .select()
              .from(resultAttempts)
              .where(eq(resultAttempts.id, written.value.attemptId))
          )[0]?.state,
        ).toBe("changes_requested");
      }
      expect(
        (
          await seeder.db
            .select()
            .from(goalDocumentHeads)
            .where(eq(goalDocumentHeads.goalTaskId, f.goal.taskId))
        )[0]?.proposalId,
      ).toBe(siblingProposal.proposal.id);
      expect(
        (await seeder.db.select().from(documents).where(eq(documents.id, f.document.id)))[0]?.body,
      ).toBe("base");
    },
  );

  it("discards a staged head when cancellation waits behind accept", async () => {
    const f = await fixture();
    const child = await f.child();
    const proposed = await propose(
      seeder.db,
      child,
      f.document.resultRef,
      "accepted before cancel",
    );
    const submitted = await submit(seeder.db, f, child, proposed.result_ref);
    const holder = await caseSession("accept-before-cancel holder");
    const accepter = await caseSession("accept-before-cancel accepter");
    const canceller = await caseSession("accept-before-cancel canceller");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.goal.taskId]);
    const acceptance = settled(accept(accepter.db, f, child, submitted));
    let cancellation:
      | ReturnType<typeof settled<Awaited<ReturnType<typeof claimTaskCloseTransition>>>>
      | undefined;
    try {
      expect(await env.waitUntilBlocked(accepter)).toContain(holder.pid);
      cancellation = settled(
        claimTaskCloseTransition(canceller.db, f.goal.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: ulid(),
          ingress: "browser",
        }),
      );
      expect(await env.waitUntilBlocked(canceller)).not.toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
    }
    expect((await acceptance).ok).toBe(true);
    const cancellationOutcome = await cancellation;
    if (!cancellationOutcome.ok) throw new Error("cancellation failed");
    expect(cancellationOutcome.value).not.toBeNull();
    expect(
      await env.readCommitted("SELECT phase, outcome FROM task_states WHERE task_id=$1", [
        f.goal.taskId,
      ]),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    expect(
      await env.readCommitted("SELECT state FROM goal_document_heads WHERE goal_task_id=$1", [
        f.goal.taskId,
      ]),
    ).toEqual([{ state: "discarded" }]);
    expect(
      (
        await seeder.db
          .select()
          .from(documentProposals)
          .where(eq(documentProposals.id, proposed.proposal.id))
      )[0]?.state,
    ).toBe("cancelled");
  });
});
