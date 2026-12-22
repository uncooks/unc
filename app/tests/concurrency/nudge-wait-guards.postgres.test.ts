import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * The nudge wait guards, under real lock contention.
 *
 * Each reminder decides "is someone already on this?" and then writes its
 * receipt. If the decision is read outside the receipt transaction, a writer
 * that commits in between produces exactly the reminder these guards exist to
 * prevent — the "Validation findings are still open" nudge, eight seconds
 * after the repairs were delegated.
 *
 * PGlite cannot show this: one backend, one connection, `FOR UPDATE` never
 * blocks. So the proof lives here. Each test holds the task row in one session
 * (the first thing `mcpAssign`, `decideFinding` and `mcpCreateGoalChild` all
 * do), starts the nudge in another, proves it is genuinely blocked with
 * `waitUntilBlocked`, then commits and asserts the nudge saw the write.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  tasks,
  todos,
  validationFindings,
  findingDecisions,
} from "@/server/db/schema";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  seedDeliveredResultValidationRound,
  seedReportedFinding,
} from "../helpers/validation-v2-schema";
import { TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const { RUNTIME_PROTOCOL_VERSION } = await import("@/server/runtime/protocol");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(() =>
      Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: "test",
        accepted: true,
      }),
    ),
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  maybeFireGoalIdleNudge,
  maybeFireUnaddressedValidationFindingsNudge,
} from "@/server/engine/quiescence-nudges";

interface Gate {
  /** Resolves once the writer holds the task row and has made its write. */
  written: Promise<void>;
  /** Call to let the writer's transaction commit. */
  release: () => void;
  markWritten: () => void;
  held: Promise<void>;
}

function openGate(): Gate {
  let markWritten!: () => void;
  let release!: () => void;
  const written = new Promise<void>((resolve) => {
    markWritten = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { written, held, markWritten, release };
}

describePostgres("nudge wait guards under contention", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let writer: PostgresSession;
  let nudger: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "nudge_wait_guards", schema: { kind: "app" } });
    seed = await env.session("seed");
    writer = await env.session("writer");
    nudger = await env.session("nudge");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
  });

  async function countSystemInputs(taskId: string, kind: string): Promise<number> {
    const rows = await env.readCommitted<{ n: string }>(
      `SELECT count(*)::text AS n FROM events
        WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = $2`,
      [taskId, kind],
    );
    return Number(rows[0]?.n ?? "0");
  }

  it("holds the validation reminder for an assignment that commits while it waits", async () => {
    const fixture = await seedDeliveredResultValidationRound(seed.db, {
      taskSlug: `nudge-assign-${ulid().slice(0, 12)}`,
    });
    await seedReportedFinding(seed.db, fixture);
    const worker = fixture.scaffold.worker;
    if (!worker) throw new Error("expected worker");

    const gate = openGate();
    const assigning = writer.db.transaction(async (tx) => {
      // `insertTodoWithSeq` runs under the task entity mutation boundary, whose
      // first act is exactly this row lock.
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .for("update")
        .limit(1);
      await tx.insert(todos).values({
        id: ulid(),
        taskId: fixture.scaffold.taskId,
        seq: 10,
        content: "Repair finding 1",
        createdByAgentId: fixture.coordinator.id,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
      });
      gate.markWritten();
      await gate.held;
    });
    await gate.written;

    const nudge = maybeFireUnaddressedValidationFindingsNudge(
      nudger.db,
      fixture.scaffold.taskId,
      fixture.coordinator,
    );
    expect(await env.waitUntilBlocked(nudger)).toContain(writer.pid);

    gate.release();
    await assigning;

    expect(await nudge).toBe(false);
    expect(
      await countSystemInputs(fixture.scaffold.taskId, "result_validation_findings_nudge"),
    ).toBe(0);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
  }, 30_000);

  it("holds the validation reminder for an owner decision that commits while it waits", async () => {
    const fixture = await seedDeliveredResultValidationRound(seed.db, {
      taskSlug: `nudge-decide-${ulid().slice(0, 12)}`,
    });
    const findingId = await seedReportedFinding(seed.db, fixture);

    const gate = openGate();
    const deciding = writer.db.transaction(async (tx) => {
      // `decideFinding` opens with `lockFindingContext`, whose joined
      // `FOR UPDATE` takes the finding, its validation AND this task row.
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .for("update")
        .limit(1);
      await tx
        .update(validationFindings)
        .set({ decisionStatus: "pending", proposal: "Widen the guard" })
        .where(eq(validationFindings.id, findingId));
      await tx.insert(findingDecisions).values({
        id: ulid(),
        findingId,
        projectId: fixture.scaffold.projectId,
        seq: 1,
        decision: "needs_decision",
        actorKind: "coordinator",
        actorAgentId: fixture.coordinator.id,
        comment: "Widen the guard",
      });
      gate.markWritten();
      await gate.held;
    });
    await gate.written;

    const nudge = maybeFireUnaddressedValidationFindingsNudge(
      nudger.db,
      fixture.scaffold.taskId,
      fixture.coordinator,
    );
    expect(await env.waitUntilBlocked(nudger)).toContain(writer.pid);

    gate.release();
    await deciding;

    expect(await nudge).toBe(false);
    expect(
      await countSystemInputs(fixture.scaffold.taskId, "result_validation_findings_nudge"),
    ).toBe(0);
  }, 30_000);

  it("holds the goal-idle reminder for a child that commits while it waits", async () => {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      taskSlug: `goal-idle-${ulid().slice(0, 12)}`,
    });
    await updateTaskPolicy(seed.db, s.taskId, {
      kind: "goal",
      content: "Ship the thing",
      progressPct: 60,
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        state: "idle",
        executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
        turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
        turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
      })
      .where(eq(agents.id, s.coordinator.id));
    const [goalie] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, s.coordinator.id))
      .limit(1);
    if (!goalie) throw new Error("goalie missing");

    const gate = openGate();
    const childId = ulid();
    const creating = writer.db.transaction(async (tx) => {
      // `mcpCreateGoalChild` locks the goal row before it inserts the child.
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, s.taskId))
        .for("update")
        .limit(1);
      await createTaskWithLifecycle(tx, {
        task: withTaskExecutionPolicy({
          id: childId,
          projectId: s.projectId,
          ...(await fixtureCodePin(tx, s.projectId)),
          slug: `wave-one-${childId.slice(-8).toLowerCase()}`,
          number: 9_001,
          title: "Wave one",
          content: "c",
          kind: "regular",
          createdBy: s.userId,
          relatedTaskId: s.taskId,
          goalTaskId: s.taskId,
          parentTaskId: s.taskId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `test:goal-idle-race:${childId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      gate.markWritten();
      await gate.held;
    });
    await gate.written;

    const nudge = maybeFireGoalIdleNudge(nudger.db, s.taskId, goalie);
    expect(await env.waitUntilBlocked(nudger)).toContain(writer.pid);

    gate.release();
    await creating;

    expect(await nudge).toBe(false);
    expect(await countSystemInputs(s.taskId, "goal_idle_nudge")).toBe(0);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId)),
    ).toHaveLength(0);
    expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
  }, 30_000);
});
