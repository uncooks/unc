import { formatTaskRef } from "@/lib/unc-ref";
import { seedManagerWorkflow } from "@/server/engine/manager-workflow";
import { agents, events, pendingAgentInputs, projects, taskEffects } from "@/server/db/schema";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { and, eq } from "drizzle-orm";
import { plans, tasks } from "@/server/db/schema";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { CommandOutcome } from "@/lib/browser-command";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { setTestDb } from "@/server/db/client";
import { mcpAskUser } from "@/server/engine/todo-create";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { resolveTaskState } from "@/server/task-state/resolve";
import { CommandRefusedError } from "@/server/task-state/command-outcome";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  settleState,
  postgresOwnedPoolSnapshot,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { must } from "../helpers/assert";
import { closeAllPostgresFilePools } from "../helpers/postgres-pool-ownership";
import { createTaskWithLifecycle } from "@/server/task-state/create";

// Keep admission and durable inputs real; background runtime delivery stays outside this proof.
vi.mock("@/server/engine/background", async (original) => ({
  ...(await original<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));

type ActionKind = "chat" | "question" | "plan";
interface PreparedCommand {
  fixture: ScaffoldResult;
  dedupeKey: string;
  commandId: string;
  invoke(session: PostgresSession, changed?: boolean): Promise<{ commandOutcome: CommandOutcome }>;
}
interface Writes {
  version: number;
  cards: number;
  pending: number;
  origins: number;
  events: Record<string, number>;
  effects: Record<string, number>;
}

function caller(
  session: PostgresSession,
  fixture: ScaffoldResult,
  router = taskOrchestrationRouter,
) {
  const now = new Date();
  return router.createCaller({
    db: session.db,
    session: {
      session: {
        id: `browser-race-${fixture.taskId}`,
        userId: fixture.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test-token",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "testuser",
        email: "race@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

function difference(after: Writes, before: Writes): Writes {
  const counts = (next: Record<string, number>, previous: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(next)
        .map(([key, count]) => [key, count - (previous[key] ?? 0)] as const)
        .filter(([, count]) => count !== 0),
    );
  return {
    version: after.version - before.version,
    cards: after.cards - before.cards,
    pending: after.pending - before.pending,
    origins: after.origins - before.origins,
    events: counts(after.events, before.events),
    effects: counts(after.effects, before.effects),
  };
}

describePostgres("browser command duplicate admission", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let secondRouter: typeof taskOrchestrationRouter;
  let resetIsolatedDb: (() => void) | undefined;
  let secondRefusedError: typeof CommandRefusedError;
  const firstQueries: string[] = [];
  const secondQueries: string[] = [];
  let taskNumber = 108_600;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "browser_command_admission",
      schema: { kind: "app" },
    });
    seed = await env.session("browser command seed", { eager: true });
    first = await env.session("browser command winner", {
      eager: true,
      onQuery: (query) => {
        firstQueries.push(query);
      },
    });
    second = await env.session("browser command loser", {
      eager: true,
      onQuery: (query) => {
        secondQueries.push(query);
      },
    });
    holder = await env.session("browser command lock holder", { eager: true });
    setTestDb(seed.db);
    // Lazy provider registration and lookups must share each router's module graph.
    ensureRoutingProviders();
    // Independent module graphs give the two sessions independent process-local question locks.
    vi.resetModules();
    const isolated = await import("@/server/trpc/routers/task-orchestration");
    const isolatedDb = await import("@/server/db/client");
    isolatedDb.setTestDb(seed.db);
    const isolatedProviders = await import("@/server/integrations/routing/providers");
    isolatedProviders.ensureRoutingProviders();
    resetIsolatedDb = () => {
      isolatedDb.setTestDb(null);
    };
    secondRefusedError = (await import("@/server/task-state/command-outcome")).CommandRefusedError;
    secondRouter = isolated.taskOrchestrationRouter;
    expect(new Set([seed.pid, first.pid, second.pid, holder.pid]).size).toBe(4);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    resetIsolatedDb?.();
    await env.destroy();
    await closeAllPostgresFilePools(expect.getState().testPath);
    expect(postgresOwnedPoolSnapshot()).toEqual([]);
  });

  async function prepare(kind: ActionKind): Promise<PreparedCommand> {
    taskNumber += 1;
    const fixture = await scaffoldTask(seed.db, {
      taskNumber,
      taskSlug: `browser-race-${String(taskNumber)}`,
      taskStatus: kind === "plan" ? "planning" : "running",
      requirePlanApproval: kind === "plan",
      coordinatorState: "idle",
      withWorker: false,
    });
    const commandId = `command-${ulid()}`;
    const scope = { taskId: fixture.taskId, projectId: fixture.projectId, commandId };
    if (kind === "chat")
      return {
        fixture,
        commandId,
        dedupeKey: `composer-input:${fixture.userId}:${commandId}`,
        invoke: (session, changed = false) =>
          caller(
            session,
            fixture,
            session === second ? secondRouter : taskOrchestrationRouter,
          ).sendCoordinatorInput({
            ...scope,
            text: changed ? "Changed chat" : "Original chat",
          }),
      };
    if (kind === "question") {
      const question = await mcpAskUser(seed.db, buildMcpSession(fixture, "coordinator"), {
        user: "testuser",
        questions: [{ content: "Which choice?", choices: ["yes", "no"] }],
      });
      const state = must(await resolveTaskState(seed.db, fixture.taskId), "question state missing");
      const action = must(
        state.availableActions.find(
          (candidate) =>
            candidate.kind === "answer_question" && candidate.ownerId === question.todoId,
        ),
        "answer action missing",
      );
      return {
        fixture,
        commandId,
        dedupeKey: `browser-question:${commandId}`,
        invoke: (session, changed = false) =>
          caller(
            session,
            fixture,
            session === second ? secondRouter : taskOrchestrationRouter,
          ).answerUserQuestion({
            ...scope,
            todoSeq: question.id,
            action: toTaskAvailableAction(action),
            answers: [changed ? "no" : "yes"],
          }),
      };
    }
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: fixture.taskId,
      planId,
      content: "# Pending plan",
    });
    return {
      fixture,
      commandId,
      dedupeKey: `plan-approve:${commandId}`,
      invoke: (session, changed = false) =>
        caller(
          session,
          fixture,
          session === second ? secondRouter : taskOrchestrationRouter,
        ).approvePlan({
          ...scope,
          action: { kind: "approve_plan", ownerKind: "plan", ownerId: planId },
          // Both forms pass fresh admission; their semantic browser hashes differ.
          ...(changed ? { validationRoundId: null } : {}),
        }),
    };
  }

  it.each(["regular", "goal-child"] as const)(
    "%s: browser Plan approval opens no routing transaction",
    async (shape) => {
      const command = await prepare("plan");
      const { fixture } = command;
      if (shape === "goal-child") {
        taskNumber += 1;
        const goalId = ulid();
        await createTaskWithLifecycle(seed.db, {
          task: withTaskExecutionPolicy({
            id: goalId,
            projectId: fixture.projectId,
            number: taskNumber,
            slug: `approval-goal-${String(taskNumber)}`,
            title: "Approval goal",
            content: "Goal",
            kind: "goal",
            createdBy: fixture.userId,
          }),
          commandId: ulid(),
          ingress: "browser",
          receipt: { scope: "task", scopeId: goalId },
        });
        await seed.db
          .update(tasks)
          .set({ goalTaskId: goalId, parentTaskId: goalId })
          .where(eq(tasks.id, fixture.taskId));
      }
      firstQueries.length = 0;
      const result = await command.invoke(first);
      expect(result.commandOutcome.replayed).toBe(false);
      expect(firstQueries.filter((query) => /^rollback/i.test(query))).toEqual([]);
      const firstBegin = firstQueries.findIndex((query) => /^begin/i.test(query));
      const firstCommit = firstQueries.findIndex((query) => /^commit/i.test(query));
      expect(firstBegin).toBeGreaterThanOrEqual(0);
      expect(firstQueries.slice(firstBegin, firstCommit + 1).join("\n")).toMatch(/update "plans"/i);
      const roots: string[][] = [];
      let open: string[] | undefined;
      for (const query of firstQueries) {
        if (/^begin\b/i.test(query)) {
          expect(open, "no nested physical root").toBeUndefined();
          open = [];
          roots.push(open);
        }
        open?.push(query);
        if (/^commit\b/i.test(query)) {
          expect(open, "commit owns a physical root").toBeDefined();
          open = undefined;
        }
      }
      expect(open, "every physical root commits").toBeUndefined();
      expect(roots).toHaveLength(shape === "regular" ? 2 : 3);
      expect(firstQueries.filter((q) => /^commit\b/i.test(q))).toHaveLength(roots.length);
      const planWrites = (queries: readonly string[]) =>
        queries.filter((q) => /^update "plans" set/i.test(q));
      expect(planWrites(must(roots[0], "plan mutation root"))).toHaveLength(1);
      expect(planWrites(firstQueries)).toHaveLength(1);
      const notification = must(roots[1], "notification reconciliation root");
      expect(notification).toHaveLength(6);
      expect(notification.join("\n")).toMatch(/from "user_notifications"[\s\S]*for update/i);
      const readOnly = (queries: readonly string[]) =>
        queries.filter((q) => /\b(?:insert\s+into|delete\s+from|update\s+\S+\s+set)\b/i.test(q));
      expect(readOnly(notification), "notification reconciliation writes nothing").toEqual([]);
      if (shape === "goal-child") {
        const eligibility = must(roots[2], "parent-goalie eligibility root");
        expect(eligibility.join("\n")).toMatch(/from "tasks"[\s\S]*for no key update/i);
        expect(eligibility.join("\n")).toMatch(/from "task_states"[\s\S]*for update/i);
        expect(eligibility.join("\n")).toMatch(/from "agents"[\s\S]*for update/i);
        expect(readOnly(eligibility), "nonexecuting parent admits no routing writes").toEqual([]);
      }
      const approvedOwner = async () => {
        const state = must(await resolveTaskState(seed.db, fixture.taskId), "approved task state");
        const [plan] = await seed.db
          .select({
            id: plans.id,
            approvalStatus: plans.approvalStatus,
          })
          .from(plans)
          .where(eq(plans.id, must(state.currentPlanId, "current plan")));
        return {
          phase: state.phase,
          planGate: state.planGate,
          currentPlanId: state.currentPlanId,
          plan,
        };
      };
      const approved = await approvedOwner();
      expect(approved.phase).toBe(shape === "regular" ? "execute" : "plan");
      expect(approved.planGate).toBe(shape === "regular" ? "none" : "approved_release_pending");
      expect(approved.plan).toEqual({ id: approved.currentPlanId, approvalStatus: "approved" });
      const committed = await writes(fixture.taskId);
      const replay = await command.invoke(first);
      expect(replay.commandOutcome.replayed).toBe(true);
      expect(await approvedOwner(), "same approved owner survives replay").toEqual(approved);
      expect(await writes(fixture.taskId), "replay admits no additional side effects").toEqual(
        committed,
      );
    },
  );

  async function writes(taskId: string): Promise<Writes> {
    const [row] = await env.readCommitted<Writes>(
      `
      SELECT t.card_change_seq::integer AS version,
        (SELECT count(*)::integer FROM task_card_changes c WHERE c.task_id = t.id) AS cards,
        (SELECT count(*)::integer FROM pending_agent_inputs p WHERE p.task_id = t.id) AS pending,
        (SELECT count(*)::integer FROM task_effect_origins o WHERE o.task_id = t.id) AS origins,
        coalesce((SELECT jsonb_object_agg(e.event_type, e.n) FROM
          (SELECT event_type, count(*)::integer AS n FROM events WHERE task_id = t.id GROUP BY event_type) e), '{}'::jsonb) AS events,
        coalesce((SELECT jsonb_object_agg(e.effect_kind, e.n) FROM
          (SELECT effect_kind, count(*)::integer AS n FROM task_effects WHERE task_id = t.id GROUP BY effect_kind) e), '{}'::jsonb) AS effects
      FROM tasks t WHERE t.id = $1`,
      [taskId],
    );
    return must(row, "committed task missing");
  }

  for (const kind of ["chat", "question", "plan"] as const) {
    for (const changed of [false, true]) {
      it(`${kind}: concurrent ${changed ? "changed-hash loser refuses" : "identical loser replays"} with one admission's writes`, async () => {
        const control = await prepare(kind);
        const controlBefore = await writes(control.fixture.taskId);
        const controlResult = await control.invoke(seed);
        expect(controlResult.commandOutcome.replayed).toBe(false);
        const expectedWrites = difference(await writes(control.fixture.taskId), controlBefore);
        expect(expectedWrites.cards).toBeGreaterThan(0);

        const command = await prepare(kind);
        const before = await writes(command.fixture.taskId);
        firstQueries.length = 0;
        secondQueries.length = 0;
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
          command.fixture.taskId,
        ]);
        let runs: Promise<PromiseSettledResult<{ commandOutcome: CommandOutcome }>[]> | undefined;
        try {
          const winner = command.invoke(first);
          // Observe the first waiter before starting the second so the winner is deterministic.
          const winnerSettled = Promise.allSettled([winner]);
          runs = winnerSettled;
          expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
          expect(firstQueries.at(-1)).toMatch(/from "tasks".*for no key update/i);
          const loser = command.invoke(second, changed);
          runs = Promise.allSettled([winner, loser]);
          expect((await env.waitUntilBlocked(second)).length).toBeGreaterThan(0);
          expect(secondQueries.at(-1)).toMatch(/from "tasks".*for no key update/i);
          expect(await settleState(winnerSettled)).toBe("pending");
          expect(await writes(command.fixture.taskId)).toEqual(before);
          expect(
            await env.readCommitted(
              "SELECT id FROM events WHERE task_id = $1 AND dedupe_key = $2",
              [command.fixture.taskId, command.dedupeKey],
            ),
          ).toEqual([]);
        } finally {
          await holder.query("ROLLBACK");
          // A failed blocking assertion must still drain both callers before destroying their sessions.
          if (runs) await runs;
        }
        const [winner, loser] = await must(runs, "race did not start");
        if (winner?.status !== "fulfilled")
          throw new Error("winner did not commit", {
            cause: winner?.status === "rejected" ? winner.reason : undefined,
          });
        const admission = winner.value.commandOutcome;
        expect(admission).toMatchObject({
          commandId: command.commandId,
          replayed: false,
          state: "accepted",
        });
        expect(admission.committedVersion).toBeTypeOf("number");
        if (changed) {
          expect(loser?.status).toBe("rejected");
          if (loser?.status !== "rejected" || !(loser.reason instanceof TRPCError))
            throw new Error("changed request did not refuse");
          expect(loser.reason.code).toBe("CONFLICT");
          expect(loser.reason.cause).toBeInstanceOf(secondRefusedError);
        } else {
          if (loser?.status !== "fulfilled")
            throw new Error("identical request did not replay", {
              cause: loser?.status === "rejected" ? loser.reason : undefined,
            });
          expect(loser.value.commandOutcome).toMatchObject({
            commandId: command.commandId,
            eventId: admission.eventId,
            replayed: true,
            committedVersion: null,
          });
        }
        const domain = await env.readCommitted<{ id: string; event_type: string }>(
          "SELECT id, event_type FROM events WHERE task_id = $1 AND dedupe_key = $2",
          [command.fixture.taskId, command.dedupeKey],
        );
        expect(domain).toEqual([
          {
            id: expect.any(String) as string,
            event_type:
              kind === "chat"
                ? "UserChat"
                : kind === "question"
                  ? "UserQuestionDecisionAdmitted"
                  : "PlanApproved",
          },
        ]);
        const drawn = await env.readCommitted<{ id: string; event_type: string }>(
          "SELECT id, event_type FROM events WHERE task_id = $1 AND id = $2 AND payload->>'commandId' = $3",
          [
            command.fixture.taskId,
            must(admission.eventId, "drawn event missing"),
            command.commandId,
          ],
        );
        expect(drawn).toEqual([
          {
            id: admission.eventId,
            event_type:
              kind === "chat"
                ? "UserChat"
                : kind === "question"
                  ? "SystemInput"
                  : "UserApprovePlan",
          },
        ]);
        if (kind === "chat") expect(domain[0]?.id).toBe(admission.eventId);
        else {
          expect(admission.settleBy).toBe("event");
          expect(domain[0]?.id).not.toBe(admission.eventId);
        }
        expect(difference(await writes(command.fixture.taskId), before)).toEqual(expectedWrites);
      }, 60_000);
    }
  }
  it("ask_user waiting behind a conversation reset's generation fence writes no question", async () => {
    taskNumber += 1;
    const fixture = await scaffoldTask(seed.db, {
      taskNumber,
      taskSlug: `reset-fence-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "idle",
      withWorker: false,
    });
    const [agent] = await env.readCommitted<{ execution_generation: number }>(
      "SELECT execution_generation FROM agents WHERE id = $1",
      [fixture.coordinator.id],
    );
    const session = {
      ...buildMcpSession(fixture, "coordinator"),
      executionGeneration: must(agent, "agent row missing").execution_generation,
    };
    // The reset's final transaction: task lock, then the generation bump.
    await holder.query("BEGIN");
    let ask: Promise<PromiseSettledResult<Awaited<ReturnType<typeof mcpAskUser>>>[]> | undefined;
    try {
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);
      await holder.query(
        "UPDATE agents SET execution_generation = execution_generation + 1 WHERE id = $1",
        [fixture.coordinator.id],
      );
      ask = Promise.allSettled([
        mcpAskUser(first.db, session, {
          user: "testuser",
          questions: [{ content: "Old incarnation question?" }],
        }),
      ]);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      await holder.query("COMMIT");
    } catch (error) {
      await holder.query("ROLLBACK");
      throw error;
    } finally {
      if (ask) await ask;
    }
    const [outcome] = await must(ask, "ask_user did not start");
    expect(outcome?.status).toBe("rejected");
    expect(outcome?.status === "rejected" ? String(outcome.reason) : "").toMatch(
      /stale agent execution generation/,
    );
    expect(
      await env.readCommitted("SELECT id FROM todos WHERE task_id = $1 AND kind = 'question'", [
        fixture.taskId,
      ]),
    ).toEqual([]);
  }, 60_000);
  it("fold-in racing the follow-up's × archive closes it with the chat admission", async () => {
    taskNumber += 1;
    const fixture = await scaffoldTask(seed.db, {
      taskNumber,
      taskSlug: `fold-in-race-${String(taskNumber)}`,
      taskStatus: "running",
      coordinatorState: "idle",
      withWorker: false,
    });
    taskNumber += 1;
    const followUpId = ulid();
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: followUpId,
        projectId: fixture.projectId,
        workflowId: fixture.workflowId,
        number: taskNumber,
        relatedTaskId: fixture.taskId,
        slug: `fold-in-follow-up-${String(taskNumber)}`,
        title: "Follow-up",
        content: "Follow-up work",
        createdBy: fixture.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: true,
      }),
      commandId: ulid(),
      ingress: "mcp_agent",
      receipt: { scope: "task", scopeId: fixture.taskId },
    });
    const commandId = `command-${ulid()}`;
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [followUpId]);
    let runs: Promise<PromiseSettledResult<object>[]> | undefined;
    try {
      const foldIn = caller(first, fixture).sendCoordinatorInput({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        commandId,
        text: "Fold it in",
        foldInTaskId: followUpId,
      });
      runs = Promise.allSettled([foldIn]);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      // While the fold-in waits on the follow-up, nothing of it is visible.
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'UserChat'",
          [fixture.taskId],
        ),
      ).toEqual([]);
      const archive = caller(second, fixture, secondRouter).updateStatus({
        projectId: fixture.projectId,
        id: followUpId,
        commandId: `archive-${ulid()}`,
        action: { kind: "abandon", ownerKind: "task", ownerId: null },
      });
      runs = Promise.allSettled([foldIn, archive]);
      expect((await env.waitUntilBlocked(second)).length).toBeGreaterThan(0);
    } finally {
      await holder.query("ROLLBACK");
      if (runs) await runs;
    }
    const [foldIn, archive] = await must(runs, "race did not start");
    if (foldIn?.status !== "fulfilled")
      throw new Error("fold-in did not commit", {
        cause: foldIn?.status === "rejected" ? foldIn.reason : undefined,
      });
    if (archive?.status === "rejected") {
      expect(archive.reason).toBeInstanceOf(TRPCError);
      expect((archive.reason as TRPCError).code).toBe("CONFLICT");
    }
    expect(
      await env.readCommitted<{ phase: string; outcome: string | null }>(
        "SELECT phase, outcome FROM task_states WHERE task_id = $1",
        [followUpId],
      ),
    ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    // The fold-in queued first, so it closed the follow-up. A user close that
    // arrives after it only records an obsolete fact on the closed task.
    expect(
      await env.readCommitted(
        "SELECT event_type FROM events WHERE task_id = $1 AND dedupe_key = $2",
        [followUpId, `task-lifecycle-command:fold-in:${commandId}`],
      ),
    ).toEqual([{ event_type: "TaskCancelled" }]);
    expect(
      await env.readCommitted(
        "SELECT id FROM events WHERE task_id = $1 AND dedupe_key = $2 AND event_type = 'UserChat'",
        [fixture.taskId, `composer-input:${fixture.userId}:${commandId}`],
      ),
    ).toHaveLength(1);
  }, 60_000);
  it.each(["parent", "citation"] as const)(
    "fold-in waits on the %s before it takes the project card counter",
    async (blockedOn) => {
      taskNumber += 1;
      const source = await scaffoldTask(seed.db, { taskNumber, withWorker: false });
      taskNumber += 1;
      const fixture = await scaffoldTask(seed.db, {
        accountId: source.accountId,
        userId: source.userId,
        taskNumber,
        taskSlug: `fold-in-parent-${String(taskNumber)}`,
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      taskNumber += 1;
      const followUpId = ulid();
      await createTaskWithLifecycle(seed.db, {
        task: withTaskExecutionPolicy({
          id: followUpId,
          projectId: fixture.projectId,
          workflowId: fixture.workflowId,
          number: taskNumber,
          relatedTaskId: fixture.taskId,
          slug: `fold-in-parent-follow-up-${String(taskNumber)}`,
          title: "Follow-up",
          content: "Follow-up work",
          createdBy: fixture.userId,
          deliveryCode: "required",
          resultRequirement: "required",
          requirePlanApproval: true,
        }),
        commandId: ulid(),
        ingress: "mcp_agent",
        receipt: { scope: "task", scopeId: fixture.taskId },
      });
      const commandId = `command-${ulid()}`;
      // The holder plays a parent card writer: parent row first, then the
      // project card counter, the canonical order.
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [
        blockedOn === "parent" ? fixture.taskId : source.taskId,
      ]);
      let runs: Promise<PromiseSettledResult<object>[]> | undefined;
      try {
        const foldIn = caller(first, fixture).sendCoordinatorInput({
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          commandId,
          text: `Fold it in with ${formatTaskRef(source.projectSlug, source.taskNumber)}`,
          foldInTaskId: followUpId,
        });
        runs = Promise.allSettled([foldIn]);
        expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
        // A foreign source earlier in the owner batch is fenced before both
        // the parent and the counter. Verify neither is held by the chat yet.
        if (blockedOn === "citation")
          expect(
            await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
              fixture.taskId,
            ]),
          ).toHaveLength(1);
        await holder.query("SET LOCAL lock_timeout = '5s'");
        const counter = await holder.query(
          "SELECT seq FROM project_task_card_counters WHERE project_id = $1 FOR UPDATE",
          [fixture.projectId],
        );
        expect(counter).toHaveLength(1);
        await holder.query("COMMIT");
      } finally {
        await holder.query("ROLLBACK");
        if (runs) await runs;
      }
      const [foldIn] = await must(runs, "fold-in did not start");
      if (foldIn?.status !== "fulfilled")
        throw new Error("fold-in did not commit", {
          cause: foldIn?.status === "rejected" ? foldIn.reason : undefined,
        });
      expect(
        await env.readCommitted<{ phase: string; outcome: string | null }>(
          "SELECT phase, outcome FROM task_states WHERE task_id = $1",
          [followUpId],
        ),
      ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND dedupe_key = $2 AND event_type = 'UserChat'",
          [fixture.taskId, `composer-input:${fixture.userId}:${commandId}`],
        ),
      ).toHaveLength(1);
      expect(
        await env.readCommitted(
          "SELECT retention_source_task_id FROM task_attachments WHERE task_id = $1 AND independent AND revoked_at IS NULL AND NOT origin_pending",
          [fixture.taskId],
        ),
      ).toEqual([{ retention_source_task_id: source.taskId }]);
    },
    60_000,
  );

  async function managerProject() {
    taskNumber += 1;
    const fixture = await scaffoldTask(seed.db, {
      taskNumber,
      taskSlug: `manager-race-${String(taskNumber)}`,
      withWorker: false,
    });
    await seed.db
      .update(projects)
      .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
      .where(eq(projects.id, fixture.projectId));
    await seed.db.transaction((tx) => seedManagerWorkflow(tx, fixture.projectId));
    return { fixture };
  }

  for (const changed of [false, true]) {
    it(`manager creation serializes receipt allocation: ${changed ? "changed request conflicts" : "identical request replays"}`, async () => {
      const { fixture } = await managerProject();
      const commandId = crypto.randomUUID();
      const input = { projectId: fixture.projectId, commandId, brief: "Plan the release" };
      await holder.query("BEGIN");
      await holder.query(
        "SELECT value FROM project_serials WHERE project_id = $1 AND kind = 'task' FOR UPDATE",
        [fixture.projectId],
      );
      const winner = caller(first, fixture).createManager(input);
      let drained: Promise<PromiseSettledResult<Awaited<typeof winner>>[]> = Promise.allSettled([
        winner,
      ]);
      try {
        await env.waitUntilBlocked(first, { operation: winner });
        const loser = caller(second, fixture).createManager({
          ...input,
          ...(changed ? { brief: "changed creation request" } : {}),
        });
        drained = Promise.allSettled([winner, loser]);
        await env.waitUntilBlocked(second, { operation: loser });
        expect(
          await env.readCommitted(
            "SELECT id FROM tasks WHERE project_id = $1 AND kind = 'manager'",
            [fixture.projectId],
          ),
        ).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        await drained;
      }
      const outcomes = await drained;
      const winning = outcomes[0];
      if (winning?.status !== "fulfilled")
        throw new Error("manager creation winner did not commit");
      expect(winning.value.commandOutcome.replayed).toBe(false);
      if (changed) {
        const loser = outcomes[1];
        if (
          loser?.status === "rejected" &&
          loser.reason instanceof TRPCError &&
          loser.reason.code !== "CONFLICT"
        )
          throw loser.reason;
        expect(loser).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });
      } else
        expect(outcomes[1]).toMatchObject({
          status: "fulfilled",
          value: {
            taskId: winning.value.taskId,
            commandOutcome: { replayed: true },
          },
        });
      const distinct = await caller(seed, fixture).createManager({
        ...input,
        commandId: crypto.randomUUID(),
      });
      expect(distinct.taskId).not.toBe(winning.value.taskId);
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE project_id = $1 AND kind = 'manager'", [
          fixture.projectId,
        ]),
      ).toHaveLength(2);
    });
  }

  it("admits two distinct first sends after explicit manager Go without losing either human input", async () => {
    const { fixture } = await managerProject();
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    const brief = "Plan the release";
    const created = await caller(seed, fixture).createManager({
      projectId: fixture.projectId,
      commandId: crypto.randomUUID(),
      brief,
    });
    const input = { projectId: fixture.projectId, taskId: created.taskId };
    // Chat cannot silently start a setup manager or retitle its authored brief.
    await expect(
      caller(seed, fixture).sendCoordinatorInput({
        ...input,
        commandId: crypto.randomUUID(),
        text: "Do not start from chat",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, created.taskId)),
    ).toEqual([]);
    expect(await seed.db.select().from(agents).where(eq(agents.taskId, created.taskId))).toEqual(
      [],
    );
    await deferredPostCommitWork.run([], () =>
      caller(seed, fixture).startTask({
        ...input,
        runtimeId,
        adapterType: "claude",
        model: "opus",
        action: { kind: "start_task", ownerKind: "task", ownerId: null },
        commandId: crypto.randomUUID(),
      }),
    );
    expect(await resolveTaskState(seed.db, created.taskId)).toMatchObject({
      phase: "execute",
      cycle: 1,
    });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [created.taskId]);
    const winner = caller(first, fixture).sendCoordinatorInput({
      ...input,
      commandId: crypto.randomUUID(),
      text: "First admitted title",
    });
    let drained: Promise<PromiseSettledResult<Awaited<typeof winner>>[]> = Promise.allSettled([
      winner,
    ]);
    try {
      await env.waitUntilBlocked(first, { operation: winner });
      const loser = caller(second, fixture).sendCoordinatorInput({
        ...input,
        commandId: crypto.randomUUID(),
        text: "Second independent message",
      });
      drained = Promise.allSettled([winner, loser]);
      await env.waitUntilBlocked(second, { operation: loser });
      expect(
        await env.readCommitted(
          "SELECT id FROM events WHERE task_id = $1 AND event_type = 'UserChat'",
          [created.taskId],
        ),
      ).toEqual([]);
    } finally {
      await holder.query("ROLLBACK");
      await drained;
    }
    expect((await drained).map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
    const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, created.taskId));
    expect(task).toMatchObject({ title: brief, content: brief, runtimeId });
    expect(
      await seed.db.select().from(agents).where(eq(agents.taskId, created.taskId)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, created.taskId),
            eq(pendingAgentInputs.kind, "task_assignment"),
          ),
        ),
    ).toHaveLength(1);
    const chats = await seed.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, created.taskId), eq(events.eventType, "UserChat")));
    expect(
      chats
        .map((chat) => (chat.payload.type === "UserChat" ? chat.payload.text : "wrong event"))
        .sort(),
    ).toEqual(["First admitted title", "Second independent message"]);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, created.taskId),
            eq(pendingAgentInputs.kind, "user_chat"),
          ),
        ),
    ).toHaveLength(2);
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, created.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
        ),
    ).toHaveLength(1);
  });
});
