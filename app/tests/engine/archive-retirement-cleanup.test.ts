import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { formatTaskRef } from "@/lib/unc-ref";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { AppDb } from "@/server/db/client";
import {
  agentDataRemovals,
  agents,
  events,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { mcpCancelGoalChild } from "@/server/engine/goal-tools";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  scaffoldTask,
  buildMcpSession,
  fixtureCodePin,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(() =>
      Promise.reject(new Error("Archive must not dispatch a runtime command")),
    ),
  };
});

let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  database = await createTestDatabase();
  vi.clearAllMocks();
});
afterEach(async () => {
  resetRuntimeConnectionsForTests();
  await destroyTestDatabase(database.pglite);
});

async function fixture(
  options: {
    path?: string;
    live?: boolean;
    owners?: number;
    splitRuntimes?: boolean;
    connected?: boolean;
  } = {},
) {
  const { db } = database;
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "working",
  });
  await updateTaskPolicy(db, s.taskId, { kind: "goal" });
  await db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));

  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  const childRuntimes = [runtimeId];
  if (options.splitRuntimes) {
    childRuntimes.push((await createTestRuntime(db, { accountId: s.accountId })).runtimeId);
  }
  if (options.connected) await connectTestRuntime(db, runtimeId);
  const childId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: childId,
      projectId: s.projectId,
      number: 2,
      kind: "regular",
      ...(await fixtureCodePin(db, s.projectId)),
      deliveryCode: "required",
      resultRequirement: "required",
      workflowId: s.workflowId,
      goalTaskId: s.taskId,
      parentTaskId: s.taskId,
      relatedTaskId: s.taskId,
      slug: "failed-child",
      title: "Failed child",
      content: "child",
      requirePlanApproval: false,
      createdBy: s.userId,
    }),
    commandId: `test:child:${childId}`,
    ingress: "mcp_agent",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  await installLegacyTaskStatusPreset(db, childId, "failed");
  const live = options.live ?? true;
  const owners = [];
  for (let index = 0; index < (options.owners ?? 1); index++) {
    const [owner] = await db
      .insert(agents)
      .values({
        taskId: childId,
        roleId: s.coordinatorRoleId,
        runtimeId: childRuntimes[index % childRuntimes.length] ?? runtimeId,
        state: live ? "working" : "unknown",
        pid: live ? 111 + index : null,
        executionGeneration: 3,
        turnIncarnationId: crypto.randomUUID(),
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: options.path ?? `/child/${index}`,
        branchName: "child",
        wireName: `owner_${index}`,
        instanceIndex: index + 1,
      })
      .returning();
    if (!owner) throw new Error("missing owner");
    if (live) await seedAgentLifecycleProjection(db, owner.id);
    owners.push(owner);
  }
  const session = buildMcpSession(s, "coordinator", {
    taskKind: "goal",
    isGoalie: true,
    scopeTaskId: s.taskId,
  });
  const command = { commandId: `test:retire:${childId}` };
  const queued: DeferredPostCommitWork[] = [];
  const cancel = (rollback = false) =>
    deferredPostCommitWork.run(queued, () =>
      db.transaction(async (tx) => {
        const result = await mcpCancelGoalChild(
          // oxlint-disable-next-line typescript/no-restricted-types -- The archive must participate in the caller's open transaction.
          tx as unknown as AppDb,
          session,
          { task_id: formatTaskRef(s.projectSlug, 2) },
          command,
        );
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        if (rollback) throw new Error("abort retirement");
        return result;
      }),
    );
  const removals = () => db.select().from(agentDataRemovals).orderBy(agentDataRemovals.agentId);
  const cancellationFacts = () =>
    db
      .select()
      .from(events)
      .where(eq(events.dedupeKey, `goal-child-cancel:${command.commandId}`));
  const childEffects = () => db.select().from(taskEffects).where(eq(taskEffects.taskId, childId));
  const child = async () => (await db.select().from(tasks).where(eq(tasks.id, childId)))[0];
  return { db, childId, owners, cancel, removals, cancellationFacts, childEffects, child };
}

describe("archive-retirement removal requests", () => {
  it.each([false, true])(
    "archives and requests one checkout per owner, without paths (connected=%s)",
    async (connected) => {
      const f = await fixture({
        owners: 2,
        splitRuntimes: true,
        path: "",
        live: connected,
        connected,
      });
      expect(await f.cancel()).toEqual({ ok: true, taskDbId: f.childId });
      expect((await f.child())?.errorArchivedAt).toBeInstanceOf(Date);
      expect(await f.removals()).toMatchObject(
        f.owners.map(({ id, runtimeId }) => ({
          agentId: id,
          runtimeId,
          scope: "checkout",
          attemptedAt: null,
        })),
      );
      expect(
        (await f.childEffects()).filter(
          (e) =>
            e.effectKind === "worktree_cleanup" ||
            e.effectKind === "agent_session_purge" ||
            e.effectKind === "runtime_stop",
        ),
      ).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    },
  );

  it("replaying one cancellation leaves the archive fact and removal unchanged", async () => {
    const f = await fixture();
    await f.cancel();
    const rows = await f.removals();
    expect(rows).toHaveLength(1);
    expect(await f.cancel()).toEqual({ ok: true, taskDbId: f.childId });
    expect(await f.removals()).toEqual(rows);
    expect(await f.cancellationFacts()).toHaveLength(1);
  });

  it("rolls back the archive marker, lifecycle and removals with the outer transaction", async () => {
    const f = await fixture();
    const [before] = await f.db.select().from(agents).where(eq(agents.taskId, f.childId));
    await expect(f.cancel(true)).rejects.toThrow("abort retirement");
    expect(await f.removals()).toEqual([]);
    expect(await f.cancellationFacts()).toEqual([]);
    expect(await f.childEffects()).toEqual([]);
    expect((await f.child())?.errorArchivedAt).toBeNull();
    const [owner] = await f.db.select().from(agents).where(eq(agents.taskId, f.childId));
    expect(owner).toMatchObject({ state: "working", stopReason: null, pid: 111 });
    expect(owner?.lastLifecycleEventId).toBe(before?.lastLifecycleEventId);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("records every checkout beyond the per-transition effect limit", async () => {
    const f = await fixture({ live: false, owners: MAX_EFFECT_INTENTS + 1 });
    await f.cancel();
    expect(
      (await f.removals()).map(({ agentId, runtimeId, scope }) => ({ agentId, runtimeId, scope })),
    ).toEqual(f.owners.map(({ id, runtimeId }) => ({ agentId: id, runtimeId, scope: "checkout" })));
    expect(
      (await f.childEffects()).filter(
        (e) => e.effectKind === "db_repair" || e.effectKind === "worktree_cleanup",
      ),
    ).toEqual([]);
  });
});
