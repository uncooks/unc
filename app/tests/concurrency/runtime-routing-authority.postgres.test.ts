import { executeCanonicalFirstStart } from "@/server/task-state/seams/first-start";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  tasks,
  taskEffects,
  pendingAgentInputs,
  events,
  roles,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { preCreateWorkflowAgents } from "@/server/engine/plan";
import { lifecycleTaskPrefixFromLockedRows } from "@/server/lifecycle/owner-locks";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import {
  OwnerContext,
  lockTaskOwnerRow,
  lockTaskStateOwner,
} from "@/server/task-state/owner-context";
import type { Tx } from "@/server/task-state/tx";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      (...args: Parameters<typeof actual.sendRuntimeCommand>) => acceptRuntimeCommand(...args),
    ),
  };
});

vi.mock("@/server/engine/delivery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/delivery")>();
  return { ...actual, deliverOrQueueToAgent: vi.fn(actual.deliverOrQueueToAgent) };
});

interface ContentionScope {
  begin(session: PostgresSession): Promise<void>;
  commit(session: PostgresSession): Promise<void>;
  rollback(session: PostgresSession): Promise<void>;
  start<T>(operation: Promise<T>): Promise<T>;
  gate(): ReturnType<typeof barrier>;
}

/** Release every blocker before joining work, including after a failed assertion. */
async function withContention<T>(run: (scope: ContentionScope) => Promise<T>): Promise<T> {
  const holders = new Set<PostgresSession>();
  const gates: ReturnType<typeof barrier>[] = [];
  const settlements: Promise<void>[] = [];
  const finish = async (session: PostgresSession, command: "COMMIT" | "ROLLBACK") => {
    await session.query(command);
    holders.delete(session);
  };
  try {
    return await run({
      async begin(session) {
        await session.query("BEGIN");
        holders.add(session);
      },
      commit: (session) => finish(session, "COMMIT"),
      rollback: (session) => finish(session, "ROLLBACK"),
      start(operation) {
        // Observe rejections immediately; assertions still await the original promise.
        settlements.push(
          operation.then(
            () => undefined,
            () => undefined,
          ),
        );
        return operation;
      },
      gate() {
        const gate = barrier();
        gates.push(gate);
        return gate;
      },
    });
  } finally {
    for (const gate of gates) gate.release();
    const releases = await Promise.allSettled(
      [...holders].map((session) => finish(session, "ROLLBACK")),
    );
    await Promise.all(settlements);
    for (const release of releases) {
      if (release.status === "rejected") throw release.reason;
    }
  }
}

describePostgres("first-start preparation under real PostgreSQL contention", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let liveWriter: PostgresSession;
  let holder: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({
      label: "runtime_routing_authority",
      schema: { kind: "app" },
    });
    first = await env.session("first scheduler");
    second = await env.session("second scheduler");
    liveWriter = await env.session("runtime agent writer");
    holder = await env.session("agent row holder");
    // Contention witnesses measure lock ordering, not JIT compilation of the
    // large quiet/due-work predicates against tiny fixtures. SQL must reject
    // before the test deadline so withContention can release holders and join it.
    for (const session of [first, second, liveWriter, holder]) {
      await session.query("SET jit = off");
      await session.query("SET statement_timeout = '15s'");
    }
    setTestDb(first.db);
  }, 120_000);

  afterEach(async () => {
    try {
      await flushBackgroundWork();
    } finally {
      resetRuntimeConnectionsForTests();
      setTestDb(null);
      await env.destroy();
    }
  });

  it("reuses retained first-start task/configuration and the under-lock worker role set", async () => {
    const queries: string[] = [];
    const writer = await env.session("retained worker preparation", {
      onQuery: (query) => {
        queries.push(query);
      },
    });
    const s = await scaffoldTask(writer.db, { withWorker: false, taskStatus: "created" });
    const secondRoleId = ulid();
    await writer.db.insert(roles).values({
      id: secondRoleId,
      projectId: s.projectId,
      name: "QA",
      description: "Review",
      systemPrompt: "Review the work",
      agent: { type: "claude", model: "sonnet" },
    });
    await writer.db
      .insert(workflowRoles)
      .values({ workflowId: s.workflowId, roleId: secondRoleId });
    await writer.db.transaction(async (tx) => {
      const owners = OwnerContext.open(tx);
      const task = await lockTaskOwnerRow(tx, owners, s.taskId, "no_key_update");
      const state = await lockTaskStateOwner(tx, owners, s.taskId, "update");
      if (!task || !state) throw new Error("Missing first-start owners");
      const [workflow] = await tx.select().from(workflows).where(eq(workflows.id, s.workflowId));
      if (!workflow) throw new Error("Missing workflow");
      const prefix = lifecycleTaskPrefixFromLockedRows(tx, task, state);
      const start = queries.length;
      await preCreateWorkflowAgents(tx as AppDb & Tx, s.taskId, tx, prefix, { task, workflow });
      const preparation = queries.slice(start);
      expect(
        preparation.filter((query) => query.startsWith("select") && query.includes('from "tasks"')),
      ).toEqual([]);
      expect(
        preparation.filter(
          (query) => query.startsWith("select") && query.includes('from "workflows"'),
        ),
      ).toEqual([]);
      expect(
        preparation.filter((query) => query.startsWith('select "role_id" from "agents"')),
      ).toEqual([]);
      expect(
        preparation.filter(
          (query) =>
            query.startsWith("select") &&
            query.includes('from "workflow_roles"') &&
            query.includes("EXISTS (SELECT 1 FROM agents"),
        ),
      ).toHaveLength(1);
      expect(
        preparation.filter(
          (query) => query.startsWith('select "id" from "agents"') && query.includes('"role_id"'),
        ),
      ).toEqual([]);
      // The next call reads the same transaction's inserts and creates no duplicates.
      await preCreateWorkflowAgents(tx as AppDb & Tx, s.taskId, tx, prefix, { task, workflow });
    });
    const workers = await writer.db.select().from(agents).where(eq(agents.taskId, s.taskId));
    expect(workers.filter((worker) => worker.wireName !== "coordinator")).toHaveLength(2);
    expect(workers.every((worker) => worker.lastLifecycleEventId !== null)).toBe(true);
  });
  it("pre-creates a workflow worker once when first-start continuations overlap", () =>
    withContention(async (race) => {
      const s = await scaffoldTask(first.db, {
        withWorker: false,
        taskStatus: "created",
        taskSlug: `wr-${ulid().slice(0, 8)}`,
      });
      await race.begin(holder);
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      const firstCreate = race.start(preCreateWorkflowAgents(first.db, s.taskId));
      expect(await env.waitUntilBlocked(first, { operation: firstCreate })).toContain(holder.pid);
      const secondCreate = race.start(preCreateWorkflowAgents(second.db, s.taskId));
      const secondBlockers = await env.waitUntilBlocked(second, { operation: secondCreate });
      expect(secondBlockers.some((pid) => pid === holder.pid || pid === first.pid)).toBe(true);
      await race.commit(holder);

      await Promise.all([firstCreate, secondCreate]);
      const workers = await first.db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, s.taskId), eq(agents.wireName, "dev")));
      expect(workers).toHaveLength(1);
    }));
  it("concurrent canonical first-start replay creates one spawn and one opening assignment without task claims", () =>
    withContention(async (race) => {
      const { mockFixtureGitProbe } = await import("../helpers/verified-git-execution");
      await mockFixtureGitProbe();
      const s = await scaffoldTask(first.db, {
        freezeGitExecution: true,
        taskStatus: "created",
        withWorker: false,
        coordinatorState: "unknown",
      });
      const { runtimeId } = await createTestRuntime(first.db, {
        accountId: s.accountId,
      });
      await connectTestRuntime(first.db, runtimeId);
      const [task] = await first.db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const [coordinator] = await first.db
        .select()
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      if (!task || !coordinator) throw new Error("first-start fixture missing");
      const input = {
        task,
        coordinatorRoleId: s.coordinatorRoleId,
        runtimeId,
        spawnConfig: coordinator.agentConfig,
        autoResumeOnQuota: true,
        action: { commandId: `concurrent-first-start:${s.taskId}` },
        ingress: "browser" as const,
        existingAgent: coordinator,
      };
      const entered = race.gate(),
        release = race.gate();
      const winner = race.start(
        deferredPostCommitWork.run([], () =>
          executeCanonicalFirstStart(first.db, {
            ...input,
            hooks: {
              afterStateLock: () => {
                entered.release();
                return release.wait;
              },
            },
          }),
        ),
      );
      await entered.wait;
      const replay = race.start(
        deferredPostCommitWork.run([], () => executeCanonicalFirstStart(second.db, input)),
      );
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      release.release();
      expect(await winner).toMatchObject({ spawned: true });
      expect(await replay).toMatchObject({ spawned: true });

      const effects = await first.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, s.taskId));
      expect(effects.filter((effect) => effect.effectKind === "runtime_spawn")).toHaveLength(1);
      const starts = await first.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskPlanningStarted")));
      expect(starts).toHaveLength(1);
      const assignments = await first.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.kind, "task_assignment"),
          ),
        );
      expect(assignments).toEqual([expect.objectContaining({ targetAgentId: coordinator.id })]);
    }));
});
