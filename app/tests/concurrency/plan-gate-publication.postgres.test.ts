import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
/* eslint-disable @typescript-eslint/no-restricted-types -- MCP registration and socket test doubles */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppDb } from "@/server/db/client";
import {
  openRound,
  cancelRound,
  settleRoundIfTerminal,
  terminalizeValidationReservationsForRuntimesInTransaction,
} from "@/server/engine/validation-rounds";
import type WebSocket from "ws";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityChangeFrameSchema, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import type { JsonValue } from "@/lib/json-value";
import {
  agents,
  plans,
  runtimes,
  tasks,
  taskStates,
  validations,
  validationFindings,
} from "@/server/db/schema";
import { decideFinding, reportFinding } from "@/server/engine/findings";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { completeValidationPass } from "@/server/engine/validation";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import { okJson, type RunMutationTool, type RunTool } from "@/server/mcp/register-tools";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  updateTaskPolicy,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/engine/background", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));

type Handler = (args: Record<string, JsonValue>, extra: { requestId: string }) => Promise<unknown>;

class RecordingSocket {
  readyState = 1;
  frames: TaskEntityChangeFrame[] = [];
  send(text: string) {
    const parsed = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
    if (parsed.success) this.frames.push(parsed.data);
  }
}

describePostgres("Plan gate entity publication", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let number = 98600;

  beforeAll(async () => {
    process.env.VITEST = "true";
    env = await createPostgresTestEnv({ label: "plan_gate_frames", schema: { kind: "app" } });
    seed = await env.session("plan gate writer");
  }, 180_000);
  afterAll(async () => {
    resetUiHubForTests();
    await env.destroy();
  });

  async function fixture(needsDecision = false) {
    const s = await scaffoldTask(seed.db, {
      taskNumber: ++number,
      taskSlug: `plan-gate-${String(number)}`,
      taskStatus: "planning",
      requirePlanApproval: true,
      coordinatorState: "working",
      withWorker: false,
    });
    await seed.db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
    const topology = await createValidatorTopology(seed.db, s, { freezeExecution: true, count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator missing");
    const session = buildMcpSession(s, "coordinator", {
      requirePlanApproval: true,
      validationEffort: "light",
    });
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool(name: string, _config: object, handler: Handler) {
        handlers.set(name, handler);
        return {};
      },
    } as unknown as McpServer;
    const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
    const controls = { abortSubmission: false };
    const runner: RunMutationTool = async (name, _input, fn, options) =>
      okJson(
        (await withRuntimeMcpMutationFence(
          seed.db,
          session,
          name,
          async (tx) => {
            const result = await fn(tx);
            if (controls.abortSubmission) throw new Error("rollback submission");
            return result;
          },
          options,
        )) as JsonValue,
      );
    registerCoordinatorTools(server, seed.db, session, runTool, runner);
    const submit = handlers.get("submit_plan");
    if (!submit) throw new Error("submit handler missing");
    const socket = new RecordingSocket();
    registerUiTaskSubscriber(s.taskId, socket as unknown as WebSocket, "verbose", {
      membershipId: s.membershipId,
      accountId: s.accountId,
      userId: s.userId,
      projectId: s.projectId,
    });
    await submit(
      { path: "Plan to review", current_plan: null },
      { requestId: `first-${s.taskId}` },
    );
    const [plan] = await seed.db.select().from(plans).where(eq(plans.taskId, s.taskId));
    const [pass] = await seed.db.select().from(validations).where(eq(validations.taskId, s.taskId));
    if (!plan || !pass?.assignmentTodoId) throw new Error("submission did not open a pass");
    expect(socket.frames.length).toBeGreaterThan(0);
    const finding = await reportFinding(seed.db, {
      validationId: pass.id,
      callerAgentId: validator.agent.id,
      commandId: `finding-${pass.id}`,
      severity: "MINOR",
      title: "Optional Plan clarification",
      detail: "Clarify the proposed behavior.",
      needsDecision,
    });
    // Plain advice holds the gate until the coordinator decides it; a dispute
    // recorded before settlement lets the round release the Plan.
    if (!needsDecision)
      await decideFinding(seed.db, {
        findingId: finding.id,
        commandId: `dispute-${pass.id}`,
        actor: { kind: "coordinator", agentId: s.coordinator.id },
        decision: "wont_fix",
        comment: "The behavior is already clear.",
      });
    const read = async () => {
      const [row] = await seed.db
        .select(compositeTaskEntitySelect)
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(eq(tasks.id, s.taskId));
      if (!row) throw new Error("task entity missing");
      return materializeSelectedTaskEntity(row);
    };
    const start = await read();
    expect(start.planGate).toBe("validating");
    const cache = new TaskEntityCache();
    cache.retainEntities("open-tab", [start]);
    let folded = socket.frames.length;
    const fold = () => {
      for (const frame of socket.frames.slice(folded)) {
        expect(frame.fromVersion).toBe(cache.get(s.taskId)?.version);
        expect(frame.toVersion).toBeGreaterThan(frame.fromVersion ?? 0);
        expect(cache.applyFrame(frame)).toBe("applied");
      }
      folded = socket.frames.length;
      return cache.get(s.taskId);
    };
    const completion = {
      validationId: pass.id,
      todoId: pass.assignmentTodoId,
      summary: "One MINOR finding.",
      senderAgentId: validator.agent.id,
      senderWire: validator.agent.wireName,
      commandId: `complete-${pass.id}`,
    };
    const complete = (db: AppDb = seed.db) => completeValidationPass(db, completion);
    const currentPlanRef = await formatPlanRevisionRefById(seed.db, {
      projectId: s.projectId,
      projectSlug: s.projectSlug,
      taskId: s.taskId,
      planId: plan.id,
    });
    return {
      complete,
      controls,
      currentPlanRef,
      session,
      s,
      validator,
      pass,
      plan,
      finding,
      read,
      submit,
      socket,
      fold,
    };
  }

  for (const needsDecision of [false, true]) {
    it(`publishes the settled gate with needsDecision=${String(needsDecision)}`, async () => {
      const f = await fixture(needsDecision);
      const { s, pass } = f;
      await f.complete();
      expect((await f.read()).planGate).toBe(needsDecision ? "authoring" : "awaiting_user");
      const boundary = productionTaskEntityMutationBoundary(seed.db);
      await boundary.settle(
        seed.db.transaction((tx) =>
          boundary.mutateInTransaction(tx, s.taskId, async (ownerTx) => {
            await ownerTx
              .update(agents)
              .set({ state: "idle" })
              .where(eq(agents.id, f.validator.agent.id));
            return { value: undefined, sources: ["agents.live"] };
          }),
        ),
        [s.taskId],
      );
      const settled = f.fold();
      const serverSettled = await f.read();
      expect(settled?.version).toBe(serverSettled.version);
      expect(settled?.planGate).toBe(serverSettled.planGate);
      expect(settled).toEqual(serverSettled);
      if (needsDecision) {
        const readFinding = async () => {
          const [finding] = await seed.db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, f.finding.id));
          return finding;
        };
        // A validator's needs_decision is a suggestion for the coordinator; the
        // owner may still reject it outright.
        expect(await readFinding()).toMatchObject({ status: "open", decisionStatus: "suggested" });
        await decideFinding(seed.db, {
          findingId: f.finding.id,
          commandId: `decision-${pass.id}`,
          actor: { kind: "user", userId: s.userId },
          decision: "reject",
          comment: "Keep the proposed scope.",
        });
        expect(await readFinding()).toMatchObject({
          decision: "reject",
          decisionStatus: "resolved",
        });
        await f.submit(
          {
            path: "Revised plan",
            current_plan: f.currentPlanRef,
          },
          { requestId: `second-${s.taskId}` },
        );
        expect((await f.read()).planGate).toBe("awaiting_user");
        const folded = f.fold();
        const fresh = await f.read();
        expect(folded?.version).toBe(fresh.version);
        expect(folded).toEqual(fresh);
      } else {
        const [finding] = await seed.db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.id, f.finding.id));
        expect(finding).toMatchObject({ status: "closed", closedReason: "accepted" });
      }
    }, 120_000);
  }
  it("replays completion and submission without allocating another version", async () => {
    const f = await fixture();
    await f.complete();
    expect(f.fold()).toEqual(await f.read());
    const count = f.socket.frames.length;
    const before = await f.read();
    await f.complete();
    await f.submit(
      { path: "Plan to review", current_plan: null },
      { requestId: `first-${f.s.taskId}` },
    );
    expect(f.socket.frames).toHaveLength(count);
    expect(await f.read()).toEqual(before);
  });

  it("discards submission frames and store installs on outer rollback", async () => {
    const f = await fixture();
    await f.complete();
    f.fold();
    const before = await f.read();
    const resident = getTaskEntityStore().get(f.s.taskId);
    const count = f.socket.frames.length;
    f.controls.abortSubmission = true;
    await expect(
      f.submit(
        { path: "Rollback Plan", current_plan: f.currentPlanRef },
        { requestId: "rollback-plan" },
      ),
    ).rejects.toThrow("rollback submission");
    expect(await f.read()).toEqual(before);
    expect(getTaskEntityStore().get(f.s.taskId)).toEqual(resident);
    expect(f.socket.frames).toHaveLength(count);
    f.controls.abortSubmission = false;
    await f.submit(
      { path: "Rollback Plan", current_plan: f.currentPlanRef },
      { requestId: "rollback-plan" },
    );
    expect(f.fold()).toEqual(await f.read());
  });

  it("defers completion publication until the outer MCP fence commits", async () => {
    const f = await fixture();
    const before = await f.read();
    const resident = getTaskEntityStore().get(f.s.taskId);
    const count = f.socket.frames.length;
    const validatorSession = buildMcpSession(f.s, "worker", {
      agent: { ...f.validator.agent, roleId: f.validator.roleId, isValidator: true },
      requirePlanApproval: true,
    });
    await expect(
      withRuntimeMcpMutationFence(seed.db, validatorSession, "complete_validation", async (tx) => {
        await f.complete(tx);
        expect(f.socket.frames).toHaveLength(count);
        expect(getTaskEntityStore().get(f.s.taskId)).toEqual(resident);
        throw new Error("rollback completion");
      }),
    ).rejects.toThrow("rollback completion");
    expect(await f.read()).toEqual(before);
    expect(f.socket.frames).toHaveLength(count);
    await withRuntimeMcpMutationFence(
      seed.db,
      validatorSession,
      "complete_validation",
      async (tx) => {
        await f.complete(tx);
        expect(f.socket.frames).toHaveLength(count);
        expect(getTaskEntityStore().get(f.s.taskId)).toEqual(resident);
      },
    );
    expect(f.socket.frames.length).toBeGreaterThan(count);
    expect(f.fold()).toEqual(await f.read());
  });

  it("keeps a partial round validating and publishes the last pass's settled gate", async () => {
    const f = await fixture();
    await f.complete();
    f.fold();
    const topology = await createValidatorTopology(seed.db, f.s, {
      freezeExecution: true,
      count: 2,
    });
    const round = await openRound(seed.db, {
      target: { kind: "plan", taskId: f.s.taskId, planId: f.plan.id },
      requester: { kind: "user", validatorOwnerTaskId: f.s.taskId, requesterUserId: f.s.userId },
      passes: topology.validators.map((validator) => ({
        validatorAgentId: validator.agent.id,
        roleSlug: normalizeValidatorRoleSlug(validator.roleName),
        assignment: "Review Plan",
      })),
    });
    expect(f.fold()).toEqual(await f.read());
    expect((await f.read()).planGate).toBe("validating");
    for (const [index, pass] of round.validations.entries()) {
      if (!pass.todoId || !pass.validatorAgentId || !pass.validatorWireName)
        throw new Error("pass missing");
      await completeValidationPass(seed.db, {
        validationId: pass.validationId,
        todoId: pass.todoId,
        senderAgentId: pass.validatorAgentId,
        senderWire: pass.validatorWireName,
        commandId: `partial-${pass.validationId}`,
        summary: "No findings",
      });
      expect(f.fold()).toEqual(await f.read());
      expect((await f.read()).planGate).toBe(index === 0 ? "validating" : "awaiting_user");
    }
  });

  for (const terminal of ["cancelled", "unavailable"] as const) {
    it(`publishes ${terminal} settlement and ignores its replay`, async () => {
      const f = await fixture();
      if (!f.pass.roundId) throw new Error("round missing");
      const roundId = f.pass.roundId;
      const settle = () =>
        terminal === "cancelled"
          ? cancelRound(seed.db, { roundId, reason: "User cancelled validation" })
          : settleRoundIfTerminal(seed.db, {
              validationId: f.pass.id,
              status: "unavailable",
              unavailableReason: "Validator unavailable",
            });
      await settle();
      expect(f.fold()).toEqual(await f.read());
      expect((await f.read()).planGate).toBe("awaiting_user");
      const count = f.socket.frames.length;
      const before = await f.read();
      await settle();
      expect(f.socket.frames).toHaveLength(count);
      expect(await f.read()).toEqual(before);
    });
  }
  it("locks runtime deletion's pinned tasks before allocating settlement cursors", async () => {
    const f = await fixture();
    const runtimeId = crypto.randomUUID();
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: f.s.accountId,
      name: "deleted validation runtime",
      apiKeyHash: "0".repeat(64),
      status: "disconnected",
    });
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, f.validator.agent.id));
    await seed.db
      .update(validations)
      .set({ reservedRuntimeId: runtimeId })
      .where(eq(validations.id, f.pass.id));
    const pinned = await scaffoldTask(seed.db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: ++number,
      taskSlug: `pinned-${String(number)}`,
      withWorker: false,
    });
    await updateTaskPolicy(seed.db, pinned.taskId, { runtimeId, projectId: f.s.projectId });
    const holder = await env.session("pinned task writer");
    const deleter = await env.session("runtime deletion");
    const locked = barrier();
    const allocate = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, pinned.taskId))
        .for("update");
      locked.release();
      await allocate.wait;
      registerTaskCardUpsert(
        tx,
        { taskId: pinned.taskId, projectId: f.s.projectId },
        { touchUpdatedAt: false, boundaryFrame: true },
      );
    });
    await locked.wait;
    const publication = captureValidationEntityPublication(deleter.db);
    const count = f.socket.frames.length;
    const deleting = deleter.db.transaction(async (tx) => {
      await terminalizeValidationReservationsForRuntimesInTransaction(tx, [runtimeId], publication);
      await tx.delete(runtimes).where(eq(runtimes.id, runtimeId));
    });
    const outcomes = Promise.allSettled([holding, deleting]);
    try {
      expect(
        await Promise.race([
          env.waitUntilBlocked(deleter),
          deleting.then(() => {
            throw new Error("runtime deletion did not wait for its pinned task");
          }),
        ]),
      ).toContain(holder.pid);
      expect(f.socket.frames).toHaveLength(count);
    } finally {
      allocate.release();
    }
    expect(await outcomes).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: undefined },
    ]);
    await publication.publish();
    expect(f.fold()).toEqual(await f.read());
    expect((await f.read()).planGate).toBe("awaiting_user");
    await holder.end();
    await deleter.end();
  }, 120_000);
});
