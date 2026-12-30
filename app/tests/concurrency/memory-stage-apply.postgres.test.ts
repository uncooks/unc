import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { recoverExpiredEffectLeases } from "@/server/task-state/effects/recovery";
import type { JsonValue } from "@/lib/json-value";
import { readFileSync, writeFileSync } from "node:fs";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { actionCredentials } from "../helpers/action-envelope";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { executeDispatchPolicy } from "@/server/runtime/dispatch-policy";
import { postmergeMemoryRepairGate } from "@/server/engine/results/memory-repair-continuation";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { handleRepairCoordinatorObligation } from "@/server/engine/memory/repair-coordinator";
import { submitResult } from "@/server/engine/results/service";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  startProjectHardDeletion,
  markAccountHardDeletionStarted,
} from "@/server/engine/hard-delete";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import {
  handleTerminalMemoryRepair,
  terminalMemoryRepairHooks,
} from "@/server/engine/memory/terminal-repair";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { insertTaskEventRow } from "@/server/engine/events";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  runResultMemoryApplication,
  prelockResultMemoryOwner,
  assertResultMemoryOwner,
} from "@/server/engine/results/memory-application";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { completeEffect } from "@/server/task-state/effects/lease";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  armMemoryConflictMaterialize,
  handleMemoryConflictMaterialize,
  ensureMemoryConflictMaterialized,
} from "@/server/engine/memory/conflict-materialization";
import {
  claimPendingInputDispatchRow,
  dispatchPendingInputsForAgent,
} from "@/server/engine/delivery";
import type { AppDb } from "@/server/db/client";
import { acceptResultAttempt, requestResultChangesAs } from "@/server/engine/results/review";
import {
  handleResultDocumentApplyEffect,
  prepareProviderResultDocumentApplicationInTransaction,
} from "@/server/engine/results/provider-document-application";
import { stageWriteHooks } from "@/server/engine/memory/stage-store";
import {
  runGuardedTerminalCommand,
  runGuardedReopenCommand,
} from "@/server/task-state/terminal-writers";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { updateTaskPolicy } from "../helpers/fixtures";

async function completeConversation(db: AppDb, taskId: string, reason: string): Promise<boolean> {
  return (
    (await claimTaskCloseTransition(db, taskId, {
      status: "completed",
      cause: "user",
      ingress: "browser",
      commandId: `conversation-success:${taskId}:${reason}`,
    })) !== null
  );
}
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { claimEffects } from "@/server/task-state/effects/claim";
import { must } from "../helpers/assert";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { buildMcpSession } from "../helpers/fixtures";
import {
  call,
  makeMockServer,
  makeRunTool,
  makeFencedMemoryRunner,
} from "../helpers/memory-tool-harness";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  events,
  documentProposals,
  documents,
  resultItems,
  pendingAgentInputs,
  memoryChangelog,
  memoryStages,
  memories,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import {
  MemoryApplicationBusyError,
  analyzeTaskMemoryHeads,
  publishTaskMemoryHeads,
  recordMemoryConflicts,
  StageDriftError,
  memoryPublicationUnits,
  stageApplyHooks,
  LeaseLostError,
  setMemoryApplicationLeaseTimingForTests,
} from "@/server/engine/memory/stage-apply";
import type {
  MemoryApplicationLease,
  MemoryHeadAnalysis,
} from "@/server/engine/memory/stage-apply";
import {
  handleMemoryStageDiscard,
  handleMemoryStagePublishDirect,
} from "@/server/engine/memory/stage-effects";
import { memoryRouter } from "@/server/trpc/routers/memory";
import {
  seedMemoryResult,
  seedMemoryStageFixture,
  seedSharedMemory,
  seedMemoryHeads,
  stagedWrite,
  siblingMemoryStageFixture,
  memoryTrpcContext,
} from "../helpers/memory-stage-postgres";
import type { MemoryStageFixture } from "../helpers/memory-stage-postgres";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  describePostgres,
} from "../helpers/postgres";
import { expectRowLockWait } from "../helpers/postgres-lock-probes";
import type { PostgresSession, PostgresTestEnv } from "../helpers/postgres";

const embedHooks = vi.hoisted(() => ({ gate: undefined as (() => Promise<void>) | undefined }));
// Lock witnesses need two publishers inside the budget even on a two-core runner.
// Keep the real FIFO semaphore; CPU-derived admission is not the database lock under test.
vi.mock("@/server/scheduler/memory-work-budget", async (original) => {
  const actual = await original<typeof import("@/server/scheduler/memory-work-budget")>();
  const budget = new actual.MemoryWorkBudget(2);
  return {
    ...actual,
    memoryWorkBudget: budget,
    withMemoryWorkPermit: <T>(work: () => Promise<T>) => budget.run(work),
  };
});

vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: async (texts: readonly string[]) => {
    await embedHooks.gate?.();
    return texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)));
  },
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock, acceptRuntimeCommand } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

const liveLease: MemoryApplicationLease = { renew: () => Promise.resolve() };
/**
 * Statements of a child-to-goal publication (an edit unit, then a delete unit)
 * and of a second child's edits over the goal heads (one unit), the same for
 * any edit count up to the 16-head unit.
 */
// One committed execution fence per application (including cold entity fill): +6 statements.
const GOAL_OVERLAY_STATEMENTS = [92, 50];
describePostgres("memory stage publication under independent PostgreSQL backends", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession, publisher: PostgresSession, direct: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory-stage-apply", schema: { kind: "app" } });
    seed = await env.session("seed");
    publisher = await env.session("stage publisher");
    direct = await env.session("direct writer");
    for (const actor of [publisher, direct]) await actor.query("SET statement_timeout='15s'");
  }, 180000);
  afterAll(async () => env.destroy());
  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    delete terminalMemoryRepairHooks.beforeReclose;
    delete stageWriteHooks.afterPrepare;
    delete stageWriteHooks.beforeCommit;
    delete stageApplyHooks.afterPhaseA;
    delete stageApplyHooks.afterPrepareBatch;
    delete stageApplyHooks.beforePhaseBCommit;
    delete stageApplyHooks.betweenUnits;
    embedHooks.gate = undefined;
  });
  it.each([1, 3, 20])("bounds staged reference reads for %i shared targets", async (count) => {
    const f = await seedMemoryStageFixture(seed);
    for (let seq = 1; seq <= count; seq++) await seedSharedMemory(seed, f, seq);
    const queries: string[] = [];
    const tracer = await env.session("reference budget", {
      onQuery: (query) => queries.push(query),
    });
    try {
      await stagedWrite(tracer, f, "save_memory", {
        kind: f.kindName,
        description: "Reference budget knowledge",
        content: Array.from({ length: count }, (_, i) => `memory://${String(i + 1)}`).join(" "),
      });
      const stageReads = queries.filter(
        (q) =>
          q.startsWith("select") &&
          q.includes('from "memory_stages"') &&
          q.includes('inner join "memory_kinds"'),
      );
      const sharedReads = queries.filter(
        (q) =>
          q.startsWith("select") &&
          q.includes('from "memories"') &&
          q.includes('inner join "memory_kinds"'),
      );
      const locks = queries.filter((q) => q.includes("for key share"));
      console.log("reference budget", {
        count,
        statements: queries.length,
        stageReads: stageReads.length,
        sharedReads: sharedReads.length,
      });
      expect(stageReads).toHaveLength(1);
      expect(sharedReads).toHaveLength(1);
      expect(locks).toHaveLength(1);
      expect(locks[0]).toContain('order by "memories"."id"');
    } finally {
      await tracer.end();
    }
  });

  it("validates staged targets without falling through hidden or deleted heads", async () => {
    const f = await seedMemoryStageFixture(seed);
    const base = await seedSharedMemory(seed, f, 1);
    const hiddenBase = await seedSharedMemory(seed, f, 2);
    const [, hidden, created] = await seedMemoryHeads(seed, f, [
      { seq: 1, base, op: "delete", content: base.content },
      { seq: 2, base: hiddenBase, content: "Private knowledge" },
      { seq: 3, content: "Created knowledge" },
    ]);
    await seed.db
      .update(memoryStages)
      .set({ visibility: 4 })
      .where(eq(memoryStages.id, must(hidden, "hidden head").id));
    const write = (seq: number) =>
      stagedWrite(publisher, f, "save_memory", {
        kind: f.kindName,
        description: "References",
        content: `See memory://${String(seq)}`,
      });
    for (const seq of [1, 2, 999])
      await expect(write(seq)).rejects.toThrow("does not exist in this task's effective view");
    await write(3);
    await expect(
      stagedWrite(publisher, f, "update_memory", {
        id: 3,
        version: `s${must(created, "created head").id}.1`,
        content: "See memory://3",
      }),
    ).rejects.toThrow("Memory cannot reference itself");
  });

  it("rejects a staged reference if a concurrent shared deletion wins the key-share lock", async () => {
    const f = await seedMemoryStageFixture(seed);
    const target = await seedSharedMemory(seed, f, 1);
    const entered = barrier(),
      release = barrier();
    const deleting = direct.db.transaction(async (tx) => {
      await tx.delete(memories).where(eq(memories.id, target.id));
      entered.release();
      await release.wait;
    });
    const observed = Promise.allSettled([deleting]);
    let writing: ReturnType<typeof stagedWrite> | undefined;
    let watched:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof stagedWrite>>>[]>
      | undefined;
    try {
      await entered.wait;
      writing = stagedWrite(publisher, f, "save_memory", {
        kind: f.kindName,
        description: "Concurrent reference",
        content: "See memory://1",
      });
      watched = Promise.allSettled([writing]);
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "memories", ids: [target.id] },
        { operation: writing },
      );
    } finally {
      release.release();
      await observed;
      if (watched) await watched;
    }
    await deleting;
    await expect(writing).rejects.toThrow("A referenced memory was deleted; retry");
    expect(
      await seed.db
        .select()
        .from(memoryStages)
        .where(eq(memoryStages.projectId, f.scaffold.projectId)),
    ).toEqual([]);
  });

  const analyze = (f: MemoryStageFixture, lease = liveLease) =>
    analyzeTaskMemoryHeads(publisher.db, {
      ownerTaskId: f.scaffold.taskId,
      destination: "shared",
      lease,
    });
  const publish = (f: MemoryStageFixture, a: MemoryHeadAnalysis, lease = liveLease) =>
    publishTaskMemoryHeads(publisher.db, {
      ownerTaskId: f.scaffold.taskId,
      destination: "shared",
      accepted: a.accepted,
      noops: a.noops,
      lease,
      assertOwner: () => Promise.resolve(),
    });
  async function rows(f: MemoryStageFixture) {
    return env.readCommitted<{ seq: number; content: string; version: number }>(
      "SELECT seq,content,version FROM memories WHERE project_id=$1 ORDER BY seq",
      [f.scaffold.projectId],
    );
  }
  async function statuses(f: MemoryStageFixture) {
    return env.readCommitted<{ status: string; count: number }>(
      "SELECT status,count(*)::int AS count FROM memory_stages WHERE owner_task_id=$1 GROUP BY status ORDER BY status::text",
      [f.scaffold.taskId],
    );
  }
  const human = (f: MemoryStageFixture) => memoryRouter.createCaller(memoryTrpcContext(direct, f));

  it.each(["update_memory", "patch_memory"] as const)(
    "refuses %s when a human sets readOnly after direct-write preparation",
    async (tool) => {
      const f = await seedMemoryStageFixture(seed);
      const base = await seedSharedMemory(seed, f, 1, "Mutable knowledge");
      await updateTaskPolicy(seed.db, f.scaffold.taskId, { resultRequirement: "optional" });
      const session = buildMcpSession(f.scaffold, "coordinator");
      const entered = barrier(),
        release = barrier();
      const runner = makeFencedMemoryRunner(publisher.db, session, entered, release);
      const mock = makeMockServer();
      registerMemoryTools(
        mock.server,
        publisher.db,
        session,
        makeRunTool(),
        new Set(),
        undefined,
        true,
        undefined,
        runner.runner,
      );
      const writing = call(
        mock.handlers,
        tool,
        tool === "update_memory"
          ? {
              id: 1,
              version: "1",
              content: "Replacement knowledge",
              rationale: "Refresh knowledge",
            }
          : {
              id: 1,
              version: "1",
              old_string: "Mutable",
              new_string: "Replacement",
              rationale: "Refresh knowledge",
            },
      );
      const watched = Promise.allSettled([writing]);
      try {
        await entered.wait;
        await direct.db.update(memories).set({ readOnly: true }).where(eq(memories.id, base.id));
      } finally {
        release.release();
        await watched;
      }
      expect((await writing).isError).toBe(true);
      expect(JSON.stringify(await writing)).toContain("immutable");
      expect((await rows(f))[0]?.content).toBe("Mutable knowledge");
    },
  );

  it("rechecks readOnly under the direct deletion lock after a human protection commit", async () => {
    const f = await seedMemoryStageFixture(seed),
      base = await seedSharedMemory(seed, f, 1, "Protected at commit");
    await updateTaskPolicy(seed.db, f.scaffold.taskId, { resultRequirement: "optional" });
    const mock = makeMockServer();
    registerMemoryTools(
      mock.server,
      publisher.db,
      buildMcpSession(f.scaffold, "coordinator"),
      makeRunTool(),
    );
    await direct.query("BEGIN");
    await direct.query("SELECT id FROM memories WHERE id=$1 FOR UPDATE", [base.id]);
    const deleting = call(mock.handlers, "delete_memory", { id: 1, version: "1" }),
      watched = Promise.allSettled([deleting]);
    try {
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "memories", ids: [base.id] },
        { operation: deleting },
      );
      await direct.query("UPDATE memories SET read_only=true WHERE id=$1", [base.id]);
    } finally {
      await direct.query("COMMIT");
      await watched;
    }
    expect((await deleting).isError).toBe(true);
    expect(JSON.stringify(await deleting)).toContain("immutable");
    expect((await rows(f))[0]?.content).toBe("Protected at commit");
  });

  it.each(["project", "account"] as const)(
    "fences optional direct memory writes after %s deletion starts during preparation",
    async (scope) => {
      const f = await seedMemoryStageFixture(seed);
      await updateTaskPolicy(seed.db, f.scaffold.taskId, { resultRequirement: "optional" });
      const session = buildMcpSession(f.scaffold, "coordinator");
      const prepared = barrier(),
        release = barrier();
      const runner = makeFencedMemoryRunner(publisher.db, session, prepared, release);
      const mock = makeMockServer();
      registerMemoryTools(
        mock.server,
        publisher.db,
        session,
        makeRunTool(),
        new Set(),
        undefined,
        true,
        undefined,
        runner.runner,
      );
      const saving = call(mock.handlers, "save_memory", {
        kind: f.kindName,
        description: "Direct reusable knowledge",
        content: "Private direct knowledge",
      });
      const watched = Promise.allSettled([saving]);
      try {
        await prepared.wait;
        if (scope === "project") await startProjectHardDeletion(direct.db, [f.scaffold.projectId]);
        else
          await direct.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, f.scaffold.accountId),
          );
      } finally {
        release.release();
        await watched;
      }
      expect(JSON.stringify(await saving)).toMatch(/delet/);
      expect(await rows(f)).toEqual([]);
      expect(
        await env.readCommitted("SELECT id FROM memory_changelog WHERE task_id=$1", [
          f.scaffold.taskId,
        ]),
      ).toEqual([]);
    },
  );

  it.each(["project", "account"] as const)(
    "removes deleted-memory history with only task provenance during %s deletion",
    async (scope) => {
      const f = await seedMemoryStageFixture(seed);
      await seed.query("UPDATE agents SET worktree_path='' WHERE task_id=$1", [f.scaffold.taskId]);
      if (scope === "account")
        await seed.query("UPDATE members SET role='owner' WHERE id=$1", [f.scaffold.membershipId]);
      const id = ulid();
      await seed.db.insert(memoryChangelog).values({
        id,
        taskId: f.scaffold.taskId,
        projectId: null,
        memoryId: null,
        action: "memory-deleted",
        rationale: "Historical deleted memory",
        diff: { type: "memory", content: { old: "Private historical plaintext", new: null } },
      });
      if (scope === "project") {
        await createRemoteDeletion(direct.db, repositoryDeletionOwner(direct.db)).remove({
          target: {
            kind: "project",
            accountId: f.scaffold.accountId,
            projectId: f.scaffold.projectId,
          },
          actorUserId: f.scaffold.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
      } else {
        const outcome = await createRemoteDeletion(
          direct.db,
          repositoryDeletionOwner(direct.db),
        ).remove({
          target: { kind: "account", accountId: f.scaffold.accountId },
          actorUserId: f.scaffold.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
        expect(outcome.status).toBe("deleted");
      }
      expect(
        await seed.db.select().from(memoryChangelog).where(eq(memoryChangelog.id, id)),
      ).toEqual([]);
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId))).toEqual([]);
    },
  );

  it.each(["project", "account"] as const)(
    "compensates accepted Result memory after %s deletion starts without publishing or recording conflicts",
    async (scope) => {
      for (const conflict of [false, true]) {
        const f = await seedMemoryStageFixture(seed);
        const base = conflict ? await seedSharedMemory(seed, f, 1, "Base knowledge") : undefined;
        await seedMemoryHeads(seed, f, [{ seq: 1, base, content: "Private task proposal" }]);
        const result = await seedMemoryResult(seed, f);
        await acceptResultAttempt(seed.db, result.acceptance);
        const effectRows = await publisher.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.scaffold.taskId));
        const [effect] = await claimEffects(publisher.db, {
          effectIds: effectRows.map((row) => row.id),
          kinds: ["result_document_apply"],
          limit: 1,
        });
        if (!effect) throw new Error("Missing application lease");
        if (base)
          await seed.db
            .update(memories)
            .set({ content: "Concurrent destination", version: 2 })
            .where(eq(memories.id, base.id));
        const before = await rows(f);
        if (scope === "project") await startProjectHardDeletion(direct.db, [f.scaffold.projectId]);
        else
          await direct.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, f.scaffold.accountId),
          );
        expect(
          await runResultMemoryApplication(
            publisher.db,
            effect,
            EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload),
          ),
        ).toEqual({ outcome: "compensated", error: scope + "_deletion_started" });
        expect(await handleResultDocumentApplyEffect(publisher.db, effect)).toEqual({
          outcome: "compensated",
          error: scope + "_deletion_started",
        });
        await runEffectSweep(publisher.db, { claimedEffects: [effect] });
        await recoverExpiredEffectLeases(publisher.db);
        expect(
          (await seed.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("dead");
        expect(await rows(f)).toEqual(before);
        expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
        expect(
          await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, f.scaffold.coordinator.id)),
        ).toEqual([]);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "fences direct publication and no-op settlement after %s deletion",
    async (scope) => {
      for (const noop of [false, true]) {
        const f = await seedMemoryStageFixture(seed);
        const base = noop ? await seedSharedMemory(seed, f, 1, "Same knowledge") : undefined;
        await seedMemoryHeads(seed, f, [
          { seq: 1, base, content: noop ? "Same knowledge" : "Private proposal" },
        ]);
        const analysis = await analyze(f);
        if (scope === "project") await startProjectHardDeletion(direct.db, [f.scaffold.projectId]);
        else
          await direct.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, f.scaffold.accountId),
          );
        await expect(publish(f, analysis)).rejects.toMatchObject({
          code: scope + "_deletion_started",
        });
        expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
        expect((await rows(f)).map((row) => row.content)).toEqual(noop ? ["Same knowledge"] : []);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "keeps discard available but compensates direct terminal publication after %s deletion",
    async (scope) => {
      for (const success of [false, true]) {
        const f = await seedMemoryStageFixture(seed);
        await updateTaskPolicy(seed.db, f.scaffold.taskId, {
          kind: "collab",
          origin: "channel",
          deliveryCode: "not_required",
          resultRequirement: "optional",
        });
        await seedMemoryHeads(seed, f, [{ seq: 1, content: "Private terminal knowledge" }]);
        await claimTaskCloseTransition(seed.db, f.scaffold.taskId, {
          status: success ? "completed" : "cancelled",
          cause: "user",
          ingress: "browser",
          commandId: "terminal-memory-deletion:" + ulid(),
        });
        const effects = await seed.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.scaffold.taskId));
        const kind = success ? "memory_stage_publish_direct" : "memory_stage_discard";
        const [effect] = await claimEffects(publisher.db, {
          effectIds: effects.map((row) => row.id),
          kinds: [kind],
          limit: 1,
        });
        if (!effect) throw new Error("Missing terminal memory effect");
        if (scope === "project") await startProjectHardDeletion(direct.db, [f.scaffold.projectId]);
        else
          await direct.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, f.scaffold.accountId),
          );
        expect(
          await (success
            ? handleMemoryStagePublishDirect(publisher.db, effect)
            : handleMemoryStageDiscard(publisher.db, effect)),
        ).toEqual(
          success
            ? { outcome: "compensated", error: scope + "_deletion_started" }
            : { outcome: "succeeded" },
        );
        expect(await statuses(f)).toEqual([
          { status: success ? "pending" : "discarded", count: 1 },
        ]);
        expect(await rows(f)).toEqual([]);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "holds %s deletion behind a committing publication unit",
    async (scope) => {
      const f = await seedMemoryStageFixture(seed);
      await seedMemoryHeads(seed, f, [{ seq: 1, content: "Published before deletion" }]);
      const analysis = await analyze(f),
        entered = barrier(),
        release = barrier();
      stageApplyHooks.beforePhaseBCommit = async () => {
        entered.release();
        await release.wait;
      };
      const publishing = publish(f, analysis);
      const watched = Promise.allSettled([publishing]);
      let deleting: Promise<void> | undefined;
      try {
        await entered.wait;
        deleting =
          scope === "project"
            ? startProjectHardDeletion(direct.db, [f.scaffold.projectId])
            : direct.db.transaction((tx) =>
                markAccountHardDeletionStarted(tx, f.scaffold.accountId),
              );
        await expectRowLockWait(
          env,
          direct,
          publisher,
          {
            table: scope === "project" ? "projects" : "accounts",
            ids: [scope === "project" ? f.scaffold.projectId : f.scaffold.accountId],
          },
          { operation: deleting },
        );
      } finally {
        release.release();
        await watched;
        await deleting;
      }
      await publishing;
      expect((await rows(f))[0]?.content).toBe("Published before deletion");
    },
  );

  it.each([
    ["before-analysis", "human"],
    ["between-phases", "human"],
    ["before-analysis", "manager"],
    ["between-phases", "manager"],
  ] as const)(
    "(b) merges a direct disjoint edit %s via %s and holds no transaction during preparation",
    async (order, writer) => {
      const f = await seedMemoryStageFixture(seed);
      const base = await seedSharedMemory(seed, f, 1);
      await seedMemoryHeads(seed, f, [
        { seq: 1, base, content: "First fact\nMiddle fact\nTask last fact" },
      ]);
      const manager = writer === "manager" ? await siblingMemoryStageFixture(seed, f) : null;
      if (manager)
        await seed.db
          .update(tasks)
          .set({ kind: "manager" })
          .where(eq(tasks.id, manager.scaffold.taskId));
      const edit = async () => {
        const content = "Human first fact\nMiddle fact\nLast fact";
        if (!manager)
          return human(f).update({ projectId: f.scaffold.projectId, id: base.id, content });
        const session = buildMcpSession(manager.scaffold, "coordinator", {
          taskKind: "manager",
        });
        const mock = makeMockServer();
        registerMemoryTools(
          mock.server,
          direct.db,
          session,
          makeRunTool(),
          new Set([base.id]),
          undefined,
          true,
          undefined,
          makeFencedMemoryRunner(direct.db, session).runner,
        );
        const result = await call(mock.handlers, "update_memory", {
          id: 1,
          content,
          rationale: "Concurrent manager edit",
        });
        expect(result.isError, result.content[0]?.text).not.toBe(true);
        return result;
      };
      const entered = barrier(),
        release = barrier();
      stageApplyHooks.afterPrepareBatch = async () => {
        entered.release();
        await release.wait;
      };
      if (order === "before-analysis") await edit();
      const preparing = analyze(f);
      const observed = Promise.allSettled([preparing]);
      try {
        await entered.wait;
        // A dedicated one-client pool could not answer this if compute retained a transaction.
        expect(await publisher.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
        if (order === "between-phases") await edit();
      } finally {
        delete stageApplyHooks.afterPrepareBatch;
        release.release();
        await observed;
      }
      const a = await preparing;
      expect(a.conflicts).toEqual([]);
      expect(await publish(f, a)).toEqual({ status: "applied" });
      expect((await rows(f))[0]?.content).toBe("Human first fact\nMiddle fact\nTask last fact");
      expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
    },
  );

  it("(b) retries destination drift after waiting on a direct writer's uncommitted memory row", async () => {
    const f = await seedMemoryStageFixture(seed),
      base = await seedSharedMemory(seed, f, 1);
    await seedMemoryHeads(seed, f, [
      { seq: 1, base, content: "First fact\nMiddle fact\nTask last fact" },
    ]);
    const a = await analyze(f);
    const gate = gateBeforeCommit(direct);
    const caller = memoryRouter.createCaller({ ...memoryTrpcContext(direct, f), db: gate.db });
    const writing = caller.update({
      projectId: f.scaffold.projectId,
      id: base.id,
      content: "Human first fact\nMiddle fact\nLast fact",
    });
    const observed = Promise.allSettled([writing]);
    let publishing: ReturnType<typeof publish> | undefined;
    let watched: Promise<PromiseSettledResult<Awaited<ReturnType<typeof publish>>>[]> | undefined;
    try {
      await gate.entered;
      publishing = publish(f, a);
      watched = Promise.allSettled([publishing]);
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "memories", ids: [base.id] },
        { operation: publishing },
      );
      expect((await rows(f))[0]?.content).toBe(base.content);
    } finally {
      gate.release();
      await observed;
      if (watched) await watched;
    }
    await writing;
    expect(await publishing).toEqual({ status: "applied" });
    expect((await rows(f))[0]?.content).toBe("Human first fact\nMiddle fact\nTask last fact");
  });

  it("(b) refuses a direct update prepared against an application unit that commits first, then accepts a fresh retry", async () => {
    const f = await seedMemoryStageFixture(seed),
      base = await seedSharedMemory(seed, f, 1);
    await seedMemoryHeads(seed, f, [
      { seq: 1, base, content: "First fact\nMiddle fact\nTask last fact" },
    ]);
    const a = await analyze(f),
      entered = barrier(),
      release = barrier();
    stageApplyHooks.beforePhaseBCommit = async () => {
      entered.release();
      await release.wait;
    };
    const publishing = publish(f, a),
      observed = Promise.allSettled([publishing]);
    let writing: ReturnType<ReturnType<typeof human>["update"]> | undefined;
    let watched: Promise<PromiseSettledResult<Awaited<NonNullable<typeof writing>>>[]> | undefined;
    try {
      await entered.wait;
      writing = human(f).update({
        projectId: f.scaffold.projectId,
        id: base.id,
        content: "Human first fact\nMiddle fact\nLast fact",
      });
      watched = Promise.allSettled([writing]);
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "memories", ids: [base.id] },
        { operation: writing },
      );
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      release.release();
      await observed;
      if (watched) await watched;
    }
    expect(await publishing).toEqual({ status: "applied" });
    await expect(writing).rejects.toThrow(/changed.*prepared/i);
    expect((await rows(f))[0]?.content).toBe("First fact\nMiddle fact\nTask last fact");
    await human(f).update({
      projectId: f.scaffold.projectId,
      id: base.id,
      content: "Human first fact\nMiddle fact\nTask last fact",
    });
    expect((await rows(f))[0]?.content).toBe("Human first fact\nMiddle fact\nTask last fact");
  });

  it.each(["content", "delete", "visibility"] as const)(
    "(b) rechecks a direct %s change committed after Phase A",
    async (change) => {
      const f = await seedMemoryStageFixture(seed),
        base = await seedSharedMemory(seed, f, 1);
      await seedMemoryHeads(seed, f, [
        { seq: 1, base, content: "Task first fact\nMiddle fact\nLast fact" },
      ]);
      const a = await analyze(f);
      if (change === "content")
        await human(f).update({
          projectId: f.scaffold.projectId,
          id: base.id,
          content: "Human first fact\nMiddle fact\nLast fact",
        });
      else if (change === "delete")
        await human(f).delete({ projectId: f.scaffold.projectId, id: base.id });
      else await human(f).update({ projectId: f.scaffold.projectId, id: base.id, visibility: 4 });
      const result = await publish(f, a);
      if (change === "visibility") {
        expect(result.status).toBe("conflict");
        if (result.status === "conflict")
          expect(result.conflicts[0]?.snapshot.categories).toContain("destination_restricted");
        expect(
          await env.readCommitted("SELECT visibility,content FROM memories WHERE id=$1", [base.id]),
        ).toEqual([{ visibility: 4, content: base.content }]);
      } else {
        expect(result.status).toBe("conflict");
        if (result.status === "conflict")
          expect(result.conflicts[0]?.snapshot.categories).toContain(
            change === "delete" ? "destination_deleted" : "content",
          );
        expect((await rows(f)).map((r) => r.content)).toEqual(
          change === "delete" ? [] : ["Human first fact\nMiddle fact\nLast fact"],
        );
        expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
        if (result.status === "conflict") {
          await publisher.db.transaction(async (tx) => {
            await lockNormalTaskCreation(tx, f.scaffold.projectId);
            return recordMemoryConflicts(tx, {
              ownerTaskId: f.scaffold.taskId,
              conflicts: result.conflicts,
            });
          });
          expect(await statuses(f)).toEqual([{ status: "conflict", count: 1 }]);
          await expect(
            publisher.db.transaction(async (tx) => {
              await lockNormalTaskCreation(tx, f.scaffold.projectId);
              return recordMemoryConflicts(tx, {
                ownerTaskId: f.scaffold.taskId,
                conflicts: result.conflicts,
              });
            }),
          ).rejects.toBeInstanceOf(StageDriftError);
        }
      }
    },
  );

  it.each(["reference-first", "delete-first"] as const)(
    "(i) never commits a dangling reference when %s",
    async (order) => {
      const f = await seedMemoryStageFixture(seed),
        target = await seedSharedMemory(seed, f, 1),
        source = await seedSharedMemory(seed, f, 2, "Independent knowledge");
      await seedMemoryHeads(seed, f, [
        { seq: 1, base: target, op: "delete", content: target.content },
      ]);
      const a = await analyze(f);
      const add = () =>
        human(f).update({
          projectId: f.scaffold.projectId,
          id: source.id,
          content: "See memory://1 for reusable knowledge.",
        });
      if (order === "reference-first") {
        await add();
        const result = await publish(f, a);
        expect(result.status).toBe("conflict");
        if (result.status === "conflict")
          expect(result.conflicts[0]?.snapshot.categories).toContain("delete_referenced");
        expect(await rows(f)).toHaveLength(2);
      } else {
        const entered = barrier(),
          release = barrier();
        stageApplyHooks.beforePhaseBCommit = async () => {
          entered.release();
          await release.wait;
        };
        const publishing = publish(f, a),
          observed = Promise.allSettled([publishing]);
        let writing: ReturnType<typeof add> | undefined;
        let watched: Promise<PromiseSettledResult<Awaited<ReturnType<typeof add>>>[]> | undefined;
        try {
          await entered.wait;
          writing = add();
          watched = Promise.allSettled([writing]);
          await expectRowLockWait(
            env,
            direct,
            publisher,
            { table: "memories", ids: [target.id] },
            { operation: writing },
          );
        } finally {
          delete stageApplyHooks.beforePhaseBCommit;
          release.release();
          await observed;
          if (watched) await watched;
        }
        expect(await publishing).toEqual({ status: "applied" });
        await expect(writing).rejects.toThrow("Unknown memory references: memory://1.");
        expect((await rows(f)).map((r) => r.seq)).toEqual([2]);
        expect((await rows(f))[0]?.content).toBe("Independent knowledge");
      }
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM memory_connections c LEFT JOIN memories t ON t.id=c.to_memory WHERE t.id IS NULL",
        ),
      ).toEqual([{ count: 0 }]);
    },
  );

  it("(l) releases a real unit blocker before publishing the next bounded unit of 200 updates", async () => {
    const f = await seedMemoryStageFixture(seed);
    const bases = await seed.db
      .insert(memories)
      .values(
        Array.from({ length: 201 }, (_, i) => ({
          id: ulid(),
          projectId: f.scaffold.projectId,
          seq: i + 1,
          kindId: f.kindId,
          description: `Knowledge ${String(i + 1)}`,
          content:
            i < 20 ? `Ring fact memory://${String(((i + 1) % 20) + 1)}` : "Independent baseline",
        })),
      )
      .returning();
    await seed.query(
      "INSERT INTO memory_connections(id,from_memory,to_memory,position) SELECT gen_random_uuid()::text,s.id,t.id,10 FROM memories s JOIN memories t ON t.project_id=s.project_id AND t.seq=s.seq % 20 + 1 WHERE s.project_id=$1 AND s.seq<=20",
      [f.scaffold.projectId],
    );
    await seedMemoryHeads(
      seed,
      f,
      bases
        .slice(0, 200)
        .map((base) => ({ seq: base.seq, base, content: `${base.content}\nTask extension` })),
    );
    const a = await analyze(f);
    expect(a.conflicts).toEqual([]);
    expect(memoryPublicationUnits(a.accepted).every((unit) => unit.length <= 16)).toBe(true);
    const inside = barrier(),
      release = barrier(),
      between = barrier(),
      next = barrier();
    stageApplyHooks.beforePhaseBCommit = async (index) => {
      if (index === 0) {
        inside.release();
        await release.wait;
      }
    };
    stageApplyHooks.betweenUnits = async (index) => {
      if (index === 0) {
        between.release();
        await next.wait;
      }
    };
    const publishing = publish(f, a),
      observed = Promise.allSettled([publishing]);
    let writing: ReturnType<ReturnType<typeof human>["update"]> | undefined;
    let watched: Promise<PromiseSettledResult<Awaited<NonNullable<typeof writing>>>[]> | undefined;
    try {
      await inside.wait;
      // The independent source references a target held by only the first unit.
      const first = memoryPublicationUnits(a.accepted)[0]?.[0];
      const independent = bases[200];
      if (!first?.head.memoryId || !independent) throw new Error("Missing first-unit memory");
      writing = human(f).update({
        projectId: f.scaffold.projectId,
        id: independent.id,
        content: `Independent baseline\nHuman extension\nSee memory://${String(first.head.seq)}`,
      });
      watched = Promise.allSettled([writing]);
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "memories", ids: [first.head.memoryId] },
        { operation: writing },
      );
      release.release();
      await between.wait;
      await writing;
      expect(await statuses(f)).toEqual([
        { status: "applied", count: 16 },
        { status: "pending", count: 184 },
      ]);
    } finally {
      release.release();
      next.release();
      await observed;
      if (watched) await watched;
    }
    expect(await publishing).toEqual({ status: "applied" });
    expect(await statuses(f)).toEqual([{ status: "applied", count: 200 }]);
    expect((await rows(f)).some((r) => r.content.includes("Human extension"))).toBe(true);
  }, 60000);

  it("(m) resumes reference removal before deletion after lease loss between committed units", async () => {
    const f = await seedMemoryStageFixture(seed),
      target = await seedSharedMemory(seed, f, 1),
      source = await seedSharedMemory(seed, f, 2, "See memory://1");
    await seed.query(
      "INSERT INTO memory_connections(id,from_memory,to_memory,position) VALUES($1,$2,$3,4)",
      [ulid(), source.id, target.id],
    );
    await seedMemoryHeads(seed, f, [
      { seq: 2, base: source, content: "Independent knowledge" },
      { seq: 1, base: target, op: "delete", content: target.content },
    ]);
    const a = await analyze(f);
    const gap = barrier(),
      resume = barrier();
    stageApplyHooks.betweenUnits = async () => {
      gap.release();
      await resume.wait;
      throw new LeaseLostError();
    };
    const publishing = publish(f, a),
      observed = Promise.allSettled([publishing]);
    try {
      await gap.wait;
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM memory_connections WHERE to_memory=$1",
          [target.id],
        ),
      ).toEqual([{ count: 0 }]);
      expect((await rows(f)).map((r) => r.seq)).toEqual([1, 2]);
      expect(await statuses(f)).toEqual([
        { status: "applied", count: 1 },
        { status: "pending", count: 1 },
      ]);
    } finally {
      delete stageApplyHooks.betweenUnits;
      resume.release();
      await observed;
    }
    await expect(publishing).rejects.toBeInstanceOf(LeaseLostError);
    expect(await publish(f, await analyze(f))).toEqual({ status: "applied" });
    expect((await rows(f)).map((r) => r.seq)).toEqual([2]);
    expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
  });

  it("(n) orders cross-unit create dependencies and resumes after a lost lease without replaying the settled unit", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(
      seed,
      f,
      Array.from({ length: 33 }, (_, i) => ({
        seq: i + 1,
        content:
          i === 0
            ? "Early source links memory://33"
            : i >= 17
              ? `Create ring memory://${String(i === 32 ? 18 : i + 2)}`
              : "Independent created knowledge",
      })),
    );
    const a = await analyze(f),
      units = memoryPublicationUnits(a.accepted);
    expect(units.flat().findIndex((p) => p.head.seq === 33)).toBeLessThan(
      units.flat().findIndex((p) => p.head.seq === 1),
    );
    const targetUnit = units.findIndex((unit) => unit.some((p) => p.head.seq === 33));
    const sourceUnit = units.findIndex((unit) => unit.some((p) => p.head.seq === 1));
    expect(targetUnit).toBeGreaterThanOrEqual(0);
    expect(sourceUnit).toBeGreaterThan(targetUnit);
    stageApplyHooks.betweenUnits = (index) =>
      index === targetUnit ? Promise.reject(new LeaseLostError()) : Promise.resolve();
    await expect(publish(f, a)).rejects.toBeInstanceOf(LeaseLostError);
    delete stageApplyHooks.betweenUnits;
    const before = await rows(f);
    expect(before).toHaveLength(
      units.slice(0, targetUnit + 1).reduce((count, unit) => count + unit.length, 0),
    );
    expect(before.some((r) => r.seq === 33)).toBe(true);
    expect(before.some((r) => r.seq === 1)).toBe(false);
    expect(before.every((r) => r.version === 1)).toBe(true);
    expect(await publish(f, await analyze(f))).toEqual({ status: "applied" });
    expect(await rows(f)).toHaveLength(33);
    expect((await rows(f)).every((r) => r.version === 1)).toBe(true);
    expect(await statuses(f)).toEqual([{ status: "applied", count: 33 }]);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM memory_connections WHERE from_memory=(SELECT id FROM memories WHERE project_id=$1 AND seq=1) AND to_memory=(SELECT id FROM memories WHERE project_id=$1 AND seq=33)",
        [f.scaffold.projectId],
      ),
    ).toEqual([{ count: 1 }]);
  });

  it("(o) publishes an oversized create SCC without blocking unrelated direct or staged seq allocation", async () => {
    const f = await seedMemoryStageFixture(seed),
      sibling = await siblingMemoryStageFixture(seed, f);
    const stageActor = await env.session("unrelated staged writer");
    await seedMemoryHeads(
      seed,
      f,
      Array.from({ length: 20 }, (_, i) => ({
        seq: i + 1,
        content: `Ring fact memory://${String(((i + 1) % 20) + 1)}`,
      })),
    );
    const a = await analyze(f);
    expect(memoryPublicationUnits(a.accepted).map((u) => u.length)).toEqual([20]);
    const entered = barrier(),
      release = barrier();
    stageApplyHooks.beforePhaseBCommit = async () => {
      entered.release();
      await release.wait;
    };
    const publishing = publish(f, a),
      observed = Promise.allSettled([publishing]);
    try {
      await entered.wait;
      const created = await human(f).create({
        projectId: f.scaffold.projectId,
        kindId: f.kindId,
        description: "Direct independent",
        content: "Independent direct knowledge",
      });
      const staged = await stagedWrite(stageActor, sibling, "save_memory", {
        description: "Stage independent",
        kind: f.kindName,
        content: "Independent staged knowledge",
      });
      expect(created.seq).toBe(21);
      expect(staged.id).toBe(22);
      await env.assertNotBlocked(direct);
      await env.assertNotBlocked(stageActor);
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      release.release();
      await observed;
    }
    expect(await publishing).toEqual({ status: "applied" });
    expect(await rows(f)).toHaveLength(21);
  });

  it("(n2) rejects a resumed direct-publish worker after a second backend takes its durable effect lease", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(seed, f, [{ seq: 1, content: "Knowledge awaiting publication" }]);
    const stamp = new Date();
    await seed.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "agent",
        finishedAt: stamp,
        phaseChangedAt: stamp,
      })
      .where(eq(taskStates.taskId, f.scaffold.taskId));
    const effectId = ulid(),
      token = ulid();
    const [effect] = await seed.db
      .insert(taskEffects)
      .values({
        id: effectId,
        taskId: f.scaffold.taskId,
        originCycle: 1,
        originKey: ulid(),
        effectKind: "memory_stage_publish_direct",
        target: f.scaffold.taskId,
        payload: { closureStamp: { kind: "success", stamp: stamp.toISOString() } },
        state: "leased",
        leaseToken: token,
        attemptState: "claimed",
        leaseExpiresAt: new Date(Date.now() + 300000),
      })
      .returning();
    if (!effect) throw new Error("Missing effect");
    const entered = barrier(),
      release = barrier();
    stageApplyHooks.afterPhaseA = async () => {
      entered.release();
      await release.wait;
    };
    const running = handleMemoryStagePublishDirect(publisher.db, effect),
      observed = Promise.allSettled([running]);
    let replacement: typeof effect | undefined;
    try {
      await entered.wait;
      await direct.db
        .update(taskEffects)
        .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(taskEffects.id, effectId));
      expect((await sweepExpiredLeases(direct.db)).rearmed).toBe(1);
      [replacement] = await claimEffects(direct.db, {
        now: await effectRetryClock(direct.db, { effectIds: [effectId] }),
        effectIds: [effectId],
        limit: 1,
        lane: "db",
      });
      expect(replacement?.leaseToken).not.toBe(effect.leaseToken);
    } finally {
      delete stageApplyHooks.afterPhaseA;
      release.release();
      await observed;
    }
    expect(await running).toEqual({ outcome: "lost_lease" });
    expect(await rows(f)).toEqual([]);
    expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
    if (!replacement) throw new Error("Missing replacement lease");
    expect(await handleMemoryStagePublishDirect(direct.db, replacement)).toEqual({
      outcome: "succeeded",
    });
    expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
    expect(await rows(f)).toHaveLength(1);
    expect(await handleMemoryStagePublishDirect(direct.db, replacement)).toEqual({
      outcome: "succeeded",
    });
    expect((await rows(f))[0]?.version).toBe(1);
  });

  it("parks inference outside every transaction and lock while a second backend cancels the lease", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(seed, f, [{ seq: 1, content: "Knowledge awaiting inference" }]);
    const stamp = new Date();
    await seed.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "agent",
        finishedAt: stamp,
        phaseChangedAt: stamp,
      })
      .where(eq(taskStates.taskId, f.scaffold.taskId));
    const effectId = ulid();
    const [effect] = await seed.db
      .insert(taskEffects)
      .values({
        id: effectId,
        taskId: f.scaffold.taskId,
        originCycle: 1,
        originKey: ulid(),
        effectKind: "memory_stage_publish_direct",
        target: f.scaffold.taskId,
        payload: { closureStamp: { kind: "success", stamp: stamp.toISOString() } },
        state: "leased",
        leaseToken: ulid(),
        attemptState: "claimed",
        leaseExpiresAt: new Date(Date.now() + 300000),
      })
      .returning();
    if (!effect) throw new Error("Missing effect");
    const parked = barrier(),
      release = barrier();
    embedHooks.gate = async () => {
      parked.release();
      await release.wait;
    };
    const running = handleMemoryStagePublishDirect(publisher.db, effect),
      observed = Promise.allSettled([running]);
    try {
      await parked.wait;
      expect(
        await env.readCommitted<{ state: string | null }>(
          "SELECT state FROM pg_stat_activity WHERE pid=$1",
          [publisher.pid],
        ),
      ).not.toContainEqual({ state: "idle in transaction" });
      expect(
        await env.readCommitted<{ relation: string }>(
          "SELECT relation::regclass::text AS relation FROM pg_locks WHERE pid=$1 AND locktype IN ('relation','tuple','transactionid')",
          [publisher.pid],
        ),
      ).toEqual([]);
      // The effect row is free: a one-connection actor reads and expires it without waiting.
      expect(
        await direct.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId))
          .for("update", { noWait: true }),
      ).toHaveLength(1);
      await direct.db
        .update(taskEffects)
        .set({ leaseExpiresAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(taskEffects.id, effectId));
      expect((await sweepExpiredLeases(direct.db)).rearmed).toBe(1);
    } finally {
      embedHooks.gate = undefined;
      release.release();
      await observed;
    }
    expect(await running).toEqual({ outcome: "lost_lease" });
    expect(await rows(f)).toEqual([]);
    expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
  });

  it("renews the lease under an inference group that outlives it, so no second applier takes over", async () => {
    // A 2 s lease renewed when under 1 s remains; the parked group lasts 3.5 s.
    setMemoryApplicationLeaseTimingForTests({ seconds: 2, marginMs: 1000 });
    try {
      const f = await seedMemoryStageFixture(seed);
      await seedMemoryHeads(seed, f, [{ seq: 1, content: "Knowledge behind slow inference" }]);
      const stamp = new Date();
      await seed.db
        .update(taskStates)
        .set({
          phase: "closed",
          outcome: "success",
          closureCause: "agent",
          finishedAt: stamp,
          phaseChangedAt: stamp,
        })
        .where(eq(taskStates.taskId, f.scaffold.taskId));
      const leaseToken = ulid();
      const [effect] = await seed.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: f.scaffold.taskId,
          originCycle: 1,
          originKey: ulid(),
          effectKind: "memory_stage_publish_direct",
          target: f.scaffold.taskId,
          payload: { closureStamp: { kind: "success", stamp: stamp.toISOString() } },
          state: "leased",
          leaseToken,
          attemptState: "claimed",
          leaseExpiresAt: new Date(Date.now() + 300000),
        })
        .returning();
      if (!effect) throw new Error("Missing effect");
      const parked = barrier(),
        release = barrier();
      embedHooks.gate = async () => {
        parked.release();
        await release.wait;
      };
      const running = handleMemoryStagePublishDirect(publisher.db, effect),
        observed = Promise.allSettled([running]);
      try {
        await parked.wait;
        const parkedAt = await env.readCommitted<{ expires: Date }>(
          "SELECT lease_expires_at AS expires FROM task_effects WHERE id=$1",
          [effect.id],
        );
        await new Promise((resolve) => setTimeout(resolve, 3500));
        const [live] = await env.readCommitted<{ expires: Date }>(
          "SELECT lease_expires_at AS expires FROM task_effects WHERE id=$1 AND state='leased' AND lease_token=$2",
          [effect.id, leaseToken],
        );
        // Renewed during the group, past the expiry the group started under.
        expect(live?.expires.getTime()).toBeGreaterThan(
          must(parkedAt[0], "parked lease").expires.getTime(),
        );
        // The recovery sweep and a second claimer find nothing to take over.
        await sweepExpiredLeases(direct.db);
        expect(
          await claimEffects(direct.db, {
            effectIds: [effect.id],
            kinds: ["memory_stage_publish_direct"],
            limit: 1,
          }),
        ).toEqual([]);
        expect(
          await direct.db
            .select({ state: taskEffects.state, leaseToken: taskEffects.leaseToken })
            .from(taskEffects)
            .where(eq(taskEffects.id, effect.id)),
        ).toEqual([{ state: "leased", leaseToken }]);
      } finally {
        embedHooks.gate = undefined;
        release.release();
        await observed;
      }
      expect(await running).toEqual({ outcome: "succeeded" });
      expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
      expect(await rows(f)).toHaveLength(1);
    } finally {
      setMemoryApplicationLeaseTimingForTests(undefined);
    }
  });

  it("publishes concurrent updates of mutually linked shared memories without deadlock", async () => {
    const f = await seedMemoryStageFixture(seed),
      sibling = await siblingMemoryStageFixture(seed, f);
    const a = await seedSharedMemory(seed, f, 1, "Alpha baseline"),
      b = await seedSharedMemory(seed, f, 2, "Beta baseline");
    await seedMemoryHeads(seed, f, [
      { seq: 1, base: a, content: "Alpha baseline\nSee memory://2" },
    ]);
    await seedMemoryHeads(seed, sibling, [
      { seq: 2, base: b, content: "Beta baseline\nSee memory://1" },
    ]);
    const first = await analyze(f);
    const second = await analyzeTaskMemoryHeads(direct.db, {
      ownerTaskId: sibling.scaffold.taskId,
      destination: "shared",
      lease: liveLease,
    });
    const entered = barrier(),
      release = barrier();
    let held = false;
    stageApplyHooks.beforePhaseBCommit = async () => {
      if (held) return;
      held = true;
      entered.release();
      await release.wait;
    };
    const publishing = publish(f, first),
      observed = Promise.allSettled([publishing]);
    let racing: ReturnType<typeof publishTaskMemoryHeads> | undefined;
    let watched: Promise<PromiseSettledResult<Awaited<NonNullable<typeof racing>>>[]> | undefined;
    try {
      await entered.wait;
      racing = publishTaskMemoryHeads(direct.db, {
        ownerTaskId: sibling.scaffold.taskId,
        destination: "shared",
        accepted: second.accepted,
        noops: second.noops,
        lease: liveLease,
        assertOwner: () => Promise.resolve(),
      });
      watched = Promise.allSettled([racing]);
      // Both units lock the pair in id order; ULIDs created within one millisecond can sort either way.
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "memories", ids: [a.id < b.id ? a.id : b.id] },
        { operation: racing },
      );
    } finally {
      release.release();
      if (watched) await watched;
      await observed;
      delete stageApplyHooks.beforePhaseBCommit;
    }
    expect(await publishing).toEqual({ status: "applied" });
    expect(await racing).toEqual({ status: "applied" });
    expect(await rows(f)).toEqual([
      { seq: 1, content: "Alpha baseline\nSee memory://2", version: 2 },
      { seq: 2, content: "Beta baseline\nSee memory://1", version: 2 },
    ]);
    expect(
      await env.readCommitted<{ from_seq: number; to_seq: number }>(
        "SELECT fm.seq AS from_seq, tm.seq AS to_seq FROM memory_connections c JOIN memories fm ON fm.id=c.from_memory JOIN memories tm ON tm.id=c.to_memory WHERE fm.project_id=$1 ORDER BY fm.seq",
        [f.scaffold.projectId],
      ),
    ).toEqual([
      { from_seq: 1, to_seq: 2 },
      { from_seq: 2, to_seq: 1 },
    ]);
  });

  it("keeps earlier units applied and reanalyzes only the remaining heads after a later-unit drift", async () => {
    const f = await seedMemoryStageFixture(seed);
    const beta = await seedSharedMemory(seed, f, 2, "Beta baseline");
    await seedMemoryHeads(seed, f, [
      { seq: 1, content: "Alpha created" },
      { seq: 2, base: beta, content: "Beta baseline\nTask beta" },
    ]);
    const analysis = await analyze(f);
    // Creates and updates publish in separate units: the create commits first.
    expect(memoryPublicationUnits(analysis.accepted).map((u) => u.map((p) => p.head.seq))).toEqual([
      [1],
      [2],
    ]);
    const settledUnits: number[] = [];
    stageApplyHooks.betweenUnits = async (index) => {
      settledUnits.push(index);
      if (index === 0)
        await human(f).update({
          projectId: f.scaffold.projectId,
          id: beta.id,
          content: "Human preface\nBeta baseline",
        });
    };
    expect(await publish(f, analysis)).toEqual({ status: "applied" });
    expect(settledUnits).toEqual([0, 1]);
    expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
    expect(await rows(f)).toEqual([
      { seq: 1, content: "Alpha created", version: 1 },
      { seq: 2, content: "Human preface\nBeta baseline\nTask beta", version: 3 },
    ]);
  });

  async function application(f: MemoryStageFixture) {
    const r = await seedMemoryResult(seed, f);
    expect(await acceptResultAttempt(seed.db, r.acceptance)).toMatchObject({
      kind: "document_application_pending",
    });
    const [effect] = await claimEffects(seed.db, {
      effectIds: (
        await seed.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.scaffold.taskId), eq(taskEffects.state, "pending")))
      ).map((e) => e.id),
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("Missing Result application effect");
    return { r, effect };
  }
  async function cancel(f: MemoryStageFixture) {
    return claimTaskCloseTransition(direct.db, f.scaffold.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: `cancel-${ulid()}`,
      ingress: "browser",
    });
  }
  async function discard(f: MemoryStageFixture) {
    const [effect] = await claimEffects(direct.db, {
      effectIds: (
        await seed.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.scaffold.taskId), eq(taskEffects.state, "pending")))
      ).map((e) => e.id),
      kinds: ["memory_stage_discard"],
      limit: 1,
    });
    if (!effect) throw new Error("Missing cancel discard effect");
    expect(await handleMemoryStageDiscard(direct.db, effect)).toEqual({ outcome: "succeeded" });
  }
  async function mcpSave(f: MemoryStageFixture, actor = direct) {
    const session = buildMcpSession(f.scaffold, "coordinator");
    const mock = makeMockServer();
    registerMemoryTools(
      mock.server,
      actor.db,
      session,
      makeRunTool(),
      new Set(),
      undefined,
      true,
      undefined,
      makeFencedMemoryRunner(actor.db, session).runner,
    );
    return call(mock.handlers, "save_memory", {
      kind: f.kindName,
      description: "Late knowledge",
      content: "Knowledge after finalization",
      rationale: "Late observation",
    });
  }

  it("(a) includes a writer-first commit in the actual handoff manifest, then routes a closed session to shared", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(seed, f, [{ seq: 1, content: "Initial knowledge" }]);
    const r = await seedMemoryResult(seed, f);
    const entered = barrier(),
      release = barrier();
    stageWriteHooks.beforeCommit = async () => {
      entered.release();
      await release.wait;
    };
    const writing = stagedWrite(direct, f, "save_memory", {
      kind: f.kindName,
      description: "Before handoff",
      content: "Committed before handoff",
    });
    const watched = Promise.allSettled([writing]);
    let accepting: ReturnType<typeof acceptResultAttempt> | undefined;
    let observed: Promise<void> | undefined;
    try {
      await entered.wait;
      accepting = acceptResultAttempt(publisher.db, r.acceptance);
      observed = Promise.allSettled([accepting]).then(() => undefined);
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "tasks", ids: [f.scaffold.taskId] },
        { operation: accepting },
      );
    } finally {
      delete stageWriteHooks.beforeCommit;
      release.release();
      await watched;
      await observed;
    }
    await writing;
    expect(await accepting).toMatchObject({ kind: "document_application_pending" });
    const [effect] = await claimEffects(seed.db, {
      effectIds: (
        await seed.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, f.scaffold.taskId), eq(taskEffects.state, "pending")))
      ).map((e) => e.id),
      kinds: ["result_document_apply"],
      limit: 1,
    });
    if (!effect) throw new Error("Missing application");
    const heads = await seed.db
      .select({ stageId: memoryStages.id, revision: memoryStages.revision })
      .from(memoryStages)
      .where(eq(memoryStages.ownerTaskId, f.scaffold.taskId))
      .orderBy(memoryStages.id);
    expect(effect.payload).toMatchObject({ memory: { manifest: heads } });
    expect(heads).toHaveLength(2);
    expect(await handleResultDocumentApplyEffect(publisher.db, effect)).toEqual({
      outcome: "settled",
    });
    expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
    const late = await mcpSave(f);
    expect(late.isError, late.content[0]?.text).not.toBe(true);
    expect(await rows(f)).toHaveLength(3);
    expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
  });

  it("(a) refuses an already-prepared writer after an uncommitted handoff wins the task fence", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(seed, f, [{ seq: 1, content: "Frozen head" }]);
    const r = await seedMemoryResult(seed, f),
      prepared = barrier(),
      resume = barrier();
    stageWriteHooks.afterPrepare = async () => {
      prepared.release();
      await resume.wait;
    };
    const writing = stagedWrite(direct, f, "save_memory", {
      kind: f.kindName,
      description: "Prepared knowledge",
      content: "Must not enter manifest",
    });
    const watched = Promise.allSettled([writing]);
    const gate = gateBeforeCommit(publisher);
    let accepting: ReturnType<typeof acceptResultAttempt> | undefined,
      observed: Promise<void> | undefined;
    try {
      await prepared.wait;
      accepting = acceptResultAttempt(gate.db, r.acceptance);
      observed = Promise.allSettled([accepting]).then(() => undefined);
      await gate.entered;
      resume.release();
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "tasks", ids: [f.scaffold.taskId] },
        { operation: writing },
      );
      expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
    } finally {
      delete stageWriteHooks.afterPrepare;
      resume.release();
      gate.release();
      await watched;
      await observed;
    }
    expect(await accepting).toMatchObject({ kind: "document_application_pending" });
    await expect(writing).rejects.toThrow("application in progress");
    expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
    expect(await rows(f)).toEqual([]);
  });

  it.each(["phase-a", "between-units"] as const)(
    "(j) stops the real application at its next fence after cancel during %s",
    async (point) => {
      const f = await seedMemoryStageFixture(seed);
      await seedMemoryHeads(
        seed,
        f,
        Array.from({ length: 33 }, (_, i) => ({ seq: i + 1, content: "Pending knowledge" })),
      );
      const { effect } = await application(f),
        entered = barrier(),
        release = barrier();
      const pause = async () => {
        entered.release();
        await release.wait;
      };
      if (point === "phase-a") stageApplyHooks.afterPhaseA = pause;
      else
        stageApplyHooks.betweenUnits = async (i) => {
          if (i === 0) await pause();
        };
      const running = handleResultDocumentApplyEffect(publisher.db, effect),
        observed = Promise.allSettled([running]).then(() => undefined);
      try {
        await entered.wait;
        await cancel(f);
        await discard(f);
      } finally {
        delete stageApplyHooks.afterPhaseA;
        delete stageApplyHooks.betweenUnits;
        release.release();
        await observed;
      }
      expect(await running).not.toEqual({ outcome: "settled" });
      const applied = point === "phase-a" ? 0 : 16;
      expect(await rows(f)).toHaveLength(applied);
      expect(await statuses(f)).toEqual([
        ...(applied ? [{ status: "applied", count: applied }] : []),
        { status: "discarded", count: 33 - applied },
      ]);
      expect(
        await env.readCommitted("SELECT phase,outcome FROM task_states WHERE task_id=$1", [
          f.scaffold.taskId,
        ]),
      ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
    },
  );

  it.each(["cancel", "reopen", "changes-requested", "superseding-attempt"] as const)(
    "(j2) cannot finalize after %s commits beyond the last memory unit",
    async (change) => {
      const f = await seedMemoryStageFixture(seed);
      await seedMemoryHeads(seed, f, [{ seq: 1, content: "Durably applied knowledge" }]);
      const { r, effect } = await application(f),
        entered = barrier(),
        release = barrier();
      stageApplyHooks.betweenUnits = async () => {
        entered.release();
        await release.wait;
      };
      const running = handleResultDocumentApplyEffect(publisher.db, effect),
        observed = Promise.allSettled([running]).then(() => undefined);
      try {
        await entered.wait;
        expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
        if (change === "cancel") {
          await cancel(f);
          await discard(f);
        } else if (change === "reopen") {
          await claimTaskCloseTransition(direct.db, f.scaffold.taskId, {
            status: "completed",
            cause: "conversation",
            commandId: ulid(),
            ingress: "browser",
          });
          const [state] = await direct.db
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, f.scaffold.taskId));
          if (!state?.lastLifecycleEventId) throw new Error("Missing terminal fact");
          await runGuardedReopenCommand(direct.db, {
            taskId: f.scaffold.taskId,
            terminalEventId: state.lastLifecycleEventId,
            commandId: ulid(),
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: { type: "success_followup", toPhase: "execute" },
            followupOwner: {
              agentId: f.scaffold.coordinator.id,
              executionGeneration: 0,
              branchName: "memory-followup",
            },
          });
        } else {
          const input = {
            taskId: f.scaffold.taskId,
            resultId: r.resultId,
            attemptId: r.attemptId,
            actorUserId: f.scaffold.userId,
            feedback: "Revise the result",
            commandId: `changes-${ulid()}`,
          };
          const { actorUserId, ...rest } = input;
          const changes = { ...rest, actor: { kind: "user" as const, id: actorUserId } };
          await expect(requestResultChangesAs(direct.db, changes)).rejects.toThrow(
            "application is in progress",
          );
          const leaseToken = effect.leaseToken;
          if (!leaseToken) throw new Error("Missing application lease");
          // The application-owned repair path is allowed to supersede active application work.
          await requestResultChangesAs(direct.db, changes, {
            repairOwner: {
              effectKind: "result_document_apply",
              effectId: effect.id,
              leaseToken,
              reason: "memory_conflict",
            },
          });
          if (change === "superseding-attempt") {
            const replacement = await commitResultSubmission(direct.db, {
              taskId: f.scaffold.taskId,
              projectId: f.scaffold.projectId,
              coordinatorAgentId: f.scaffold.coordinator.id,
              executionGeneration: 0,
              expectedCycle: 1,
              request: { commandId: ulid(), summary: "Revised knowledge result", include: [] },
              repository: null,
            });
            expect(replacement.attemptId).not.toBe(r.attemptId);
          }
        }
      } finally {
        delete stageApplyHooks.betweenUnits;
        release.release();
        await observed;
      }
      expect(await running).not.toEqual({ outcome: "settled" });
      expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
      expect((await rows(f))[0]).toMatchObject({
        version: 1,
        content: "Durably applied knowledge",
      });
      expect(
        await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [r.attemptId]),
      ).not.toEqual([{ state: "accepted" }]);
      expect(
        await env.readCommitted("SELECT outcome FROM task_states WHERE task_id=$1", [
          f.scaffold.taskId,
        ]),
      ).not.toEqual([{ outcome: "success" }]);
    },
  );

  it.each([
    ["reopen-first", "abandoned"],
    ["discard-first", "abandoned"],
    ["reopen-first", "error_archived"],
    ["discard-first", "error_archived"],
  ] as const)(
    "(k1) rechecks a stale %s/%s discard stamp against a real success reopen",
    async (order, kind) => {
      const f = await seedMemoryStageFixture(seed);
      await seedMemoryHeads(seed, f, [{ seq: 1, content: "Survives stale discard" }]);
      await claimTaskCloseTransition(seed.db, f.scaffold.taskId, {
        status: "completed",
        cause: "conversation",
        commandId: ulid(),
        ingress: "browser",
      });
      const [state] = await seed.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, f.scaffold.taskId));
      if (!state?.lastLifecycleEventId) throw new Error("Missing terminal fact");
      const [effect] = await seed.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: f.scaffold.taskId,
          originCycle: 1,
          originKey: ulid(),
          effectKind: "memory_stage_discard",
          target: f.scaffold.taskId,
          payload: { closureStamp: { kind, stamp: state.phaseChangedAt.toISOString() } },
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 300000),
        })
        .returning();
      if (!effect) throw new Error("Missing stale discard");
      const gate = gateBeforeCommit(order === "reopen-first" ? direct : publisher);
      const reopen = () =>
        runGuardedReopenCommand(order === "reopen-first" ? gate.db : direct.db, {
          taskId: f.scaffold.taskId,
          terminalEventId: state.lastLifecycleEventId,
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "success_followup", toPhase: "execute" },
          followupOwner: {
            agentId: f.scaffold.coordinator.id,
            executionGeneration: 0,
            branchName: "reopened-memory",
          },
        });
      const drop = () =>
        handleMemoryStageDiscard(order === "discard-first" ? gate.db : publisher.db, effect);
      const first = order === "reopen-first" ? reopen() : drop(),
        watched = Promise.allSettled([first]);
      let second: ReturnType<typeof reopen> | ReturnType<typeof drop> | undefined,
        observed: Promise<void> | undefined;
      try {
        await gate.entered;
        second = order === "reopen-first" ? drop() : reopen();
        observed = Promise.allSettled([second]).then(() => undefined);
        await expectRowLockWait(
          env,
          order === "reopen-first" ? publisher : direct,
          order === "reopen-first" ? direct : publisher,
          { table: "tasks", ids: [f.scaffold.taskId] },
          {
            operation: second,
          },
        );
      } finally {
        gate.release();
        await watched;
        await observed;
      }
      const outcomes = await Promise.all([first, second]);
      expect(outcomes).toContainEqual({ outcome: "succeeded" });
      expect(outcomes.some((r) => "applied" in r && r.applied)).toBe(true);
      expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
      expect(
        await env.readCommitted("SELECT phase,cycle FROM task_states WHERE task_id=$1", [
          f.scaffold.taskId,
        ]),
      ).toEqual([{ phase: "execute", cycle: 2 }]);
    },
  );
  it("(k2) serializes cancel/discard behind an in-flight publication unit without discarding applied heads", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(
      seed,
      f,
      Array.from({ length: 33 }, (_, i) => ({
        seq: i + 1,
        content: "Knowledge under cancel fence",
      })),
    );
    const { effect } = await application(f),
      inside = barrier(),
      commit = barrier(),
      between = barrier(),
      resume = barrier();
    stageApplyHooks.beforePhaseBCommit = async (i) => {
      if (i === 0) {
        inside.release();
        await commit.wait;
      }
    };
    stageApplyHooks.betweenUnits = async (i) => {
      if (i === 0) {
        between.release();
        await resume.wait;
      }
    };
    const running = handleResultDocumentApplyEffect(publisher.db, effect),
      watched = Promise.allSettled([running]);
    let cancelling: ReturnType<typeof cancel> | undefined, observed: Promise<void> | undefined;
    try {
      await inside.wait;
      cancelling = cancel(f);
      observed = Promise.allSettled([cancelling]).then(() => undefined);
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "tasks", ids: [f.scaffold.taskId] },
        { operation: cancelling },
      );
      expect(await statuses(f)).toEqual([{ status: "pending", count: 33 }]);
      commit.release();
      await between.wait;
      await cancelling;
      await discard(f);
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      delete stageApplyHooks.betweenUnits;
      commit.release();
      resume.release();
      await watched;
      await observed;
    }
    expect(await running).not.toEqual({ outcome: "settled" });
    expect(await statuses(f)).toEqual([
      { status: "applied", count: 16 },
      { status: "discarded", count: 17 },
    ]);
    expect(await rows(f)).toHaveLength(16);
  });

  it("publishes legacy staged memory on member close after two accepted conversation checkpoints", async () => {
    const f = await seedMemoryStageFixture(seed);
    await updateTaskPolicy(seed.db, f.scaffold.taskId, {
      kind: "collab",
      origin: "channel",
      deliveryCode: "not_required",
      resultRequirement: "optional",
    });
    const first = await seedMemoryResult(seed, f);
    await acceptResultAttempt(seed.db, first.acceptance);
    const second = await seedMemoryResult(seed, f);
    await acceptResultAttempt(seed.db, second.acceptance);
    expect(
      (await loadTaskResultViews(seed.db, f.scaffold.taskId)).winningAcceptedResult,
    ).toBeNull();
    const [overlay] = await seedMemoryHeads(seed, f, [
      { seq: 1, content: "Private conversation observation" },
    ]);
    if (!overlay) throw new Error("Missing retained conversation overlay");
    await stagedWrite(direct, f, "update_memory", {
      id: 1,
      version: `s${overlay.id}.${String(overlay.revision)}`,
      content: "Apply the final conversation observation at successful closure.",
      rationale: "Verify terminal publication of the retained overlay",
    });
    expect(await rows(f)).toEqual([]);
    expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
    await closeConversationAsMember(publisher.db, {
      taskId: f.scaffold.taskId,
      projectId: f.scaffold.projectId,
      userId: f.scaffold.userId,
      ...(await actionCredentials(
        publisher.db,
        f.scaffold.taskId,
        "close_conversation",
        "close-checkpoint-memory",
      )),
    });
    expect(
      (await loadTaskResultViews(seed.db, f.scaffold.taskId)).winningAcceptedResult?.attempts[0]
        ?.id,
    ).toBe(second.attemptId);
    const effects = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.scaffold.taskId),
          eq(taskEffects.effectKind, "memory_stage_publish_direct"),
        ),
      );
    expect(effects).toHaveLength(1);
    const [effect] = await claimEffects(seed.db, {
      effectIds: effects.map((row) => row.id),
      limit: 1,
    });
    if (!effect) throw new Error("Member close memory publication missing");
    expect(await handleMemoryStagePublishDirect(publisher.db, effect)).toEqual({
      outcome: "succeeded",
    });
    expect(
      await completeEffect(seed.db, { id: effect.id, leaseToken: effect.leaseToken }),
    ).toMatchObject({ outcome: "applied" });
    expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
    expect((await rows(f))[0]?.content).toBe(
      "Apply the final conversation observation at successful closure.",
    );
  });

  it.each(["writer-first", "conclusion-first"] as const)(
    "(q) preserves every write when conversation %s races its terminal transaction",
    async (order) => {
      const f = await seedMemoryStageFixture(seed);
      await updateTaskPolicy(seed.db, f.scaffold.taskId, { kind: "collab", origin: "channel" });
      await seedMemoryHeads(seed, f, [{ seq: 1, content: "Initial conversation knowledge" }]);
      const prepared = barrier(),
        resume = barrier(),
        inside = barrier(),
        commit = barrier();
      if (order === "writer-first")
        stageWriteHooks.beforeCommit = async () => {
          inside.release();
          await commit.wait;
        };
      else
        stageWriteHooks.afterPrepare = async () => {
          prepared.release();
          await resume.wait;
        };
      const writing = stagedWrite(direct, f, "save_memory", {
        kind: f.kindName,
        description: "Final observation",
        content: "Final conversation knowledge",
      });
      const watched = Promise.allSettled([writing]);
      const gate = gateBeforeCommit(publisher);
      let closing: ReturnType<typeof completeConversation> | undefined,
        observed: Promise<void> | undefined;
      try {
        await (order === "writer-first" ? inside.wait : prepared.wait);
        closing = completeConversation(
          order === "writer-first" ? publisher.db : gate.db,
          f.scaffold.taskId,
          "external conversation ended",
        );
        observed = Promise.allSettled([closing]).then(() => undefined);
        if (order === "writer-first")
          await expectRowLockWait(
            env,
            publisher,
            direct,
            { table: "tasks", ids: [f.scaffold.taskId] },
            { operation: closing },
          );
        else {
          await gate.entered;
          resume.release();
          await expectRowLockWait(
            env,
            direct,
            publisher,
            { table: "tasks", ids: [f.scaffold.taskId] },
            { operation: writing },
          );
        }
      } finally {
        delete stageWriteHooks.afterPrepare;
        delete stageWriteHooks.beforeCommit;
        commit.release();
        resume.release();
        gate.release();
        await watched;
        await observed;
      }
      expect(await closing).toBe(true);
      await writing;
      const effects = await seed.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.scaffold.taskId),
            eq(taskEffects.effectKind, "memory_stage_publish_direct"),
          ),
        );
      expect(effects).toHaveLength(1);
      const [effect] = await claimEffects(seed.db, {
        effectIds: effects.map((e) => e.id),
        limit: 1,
      });
      if (!effect) throw new Error("Missing conversation publication");
      expect(await handleMemoryStagePublishDirect(publisher.db, effect)).toEqual({
        outcome: "succeeded",
      });
      expect(await rows(f)).toHaveLength(2);
      expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
    },
  );

  it.each(["disjoint", "overlap"] as const)(
    "(q) merges a concurrent %s same-memory direct edit through the real conversation publication effect",
    async (change) => {
      const f = await seedMemoryStageFixture(seed),
        base = await seedSharedMemory(seed, f, 1);
      await updateTaskPolicy(seed.db, f.scaffold.taskId, { kind: "collab", origin: "channel" });
      await seedMemoryHeads(seed, f, [
        {
          seq: 1,
          base,
          content:
            change === "overlap"
              ? "Conversation first fact\nMiddle fact\nConversation last fact"
              : "First fact\nMiddle fact\nConversation last fact",
        },
      ]);
      expect(await completeConversation(seed.db, f.scaffold.taskId, "conversation ended")).toBe(
        true,
      );
      const effects = await seed.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.scaffold.taskId),
            eq(taskEffects.effectKind, "memory_stage_publish_direct"),
          ),
        );
      const [effect] = await claimEffects(seed.db, {
        effectIds: effects.map((e) => e.id),
        limit: 1,
      });
      if (!effect) throw new Error("Missing publication");
      const entered = barrier(),
        release = barrier();
      stageApplyHooks.afterPhaseA = async () => {
        entered.release();
        await release.wait;
      };
      const running = handleMemoryStagePublishDirect(publisher.db, effect),
        watched = Promise.allSettled([running]);
      try {
        await entered.wait;
        await human(f).update({
          projectId: f.scaffold.projectId,
          id: base.id,
          content: "Human first fact\nMiddle fact\nLast fact",
        });
      } finally {
        delete stageApplyHooks.afterPhaseA;
        release.release();
        await watched;
      }
      expect(await running).toEqual({ outcome: "succeeded" });
      expect((await rows(f))[0]?.content).toBe(
        change === "overlap"
          ? "Conversation first fact\nMiddle fact\nConversation last fact"
          : "Human first fact\nMiddle fact\nConversation last fact",
      );
    },
  );

  // Goal Results require repository merge authority. These cases enter at the real
  // handoff and memory phase; ordinary-task cases exercise full acceptance above.
  async function goalHandoff(
    db: AppDb,
    f: MemoryStageFixture,
    r: Awaited<ReturnType<typeof seedMemoryResult>>,
  ) {
    return db.transaction(async (tx) => {
      await prelockResultMemoryOwner(tx, f.scaffold.taskId);
      return prepareProviderResultDocumentApplicationInTransaction(tx, {
        projectId: f.scaffold.projectId,
        taskId: f.scaffold.taskId,
        resultId: r.resultId,
        attemptId: r.attemptId,
        eventSource: "system",
        eventAgentId: null,
      });
    });
  }
  async function goalApplication(f: MemoryStageFixture) {
    const r = await seedMemoryResult(seed, f),
      pending = await goalHandoff(seed.db, f, r);
    const [effect] = await claimEffects(seed.db, { effectIds: [pending.id], limit: 1 });
    if (!effect) throw new Error("Missing goal application lease");
    const p = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload);
    return {
      effect,
      input: {
        projectId: p.projectId,
        taskId: p.taskId,
        resultId: p.resultId,
        attemptId: p.attemptId,
        proposalIds: p.proposalIds,
        providerProposalIds: p.providerProposalIds,
        repositoryMergeRequired: p.repositoryMergeRequired,
        startedEventId: p.startedEventId,
        memory: p.memory,
      },
    };
  }
  async function runGoalPhase(
    actor: PostgresSession,
    app: Awaited<ReturnType<typeof goalApplication>>,
  ) {
    try {
      return await runResultMemoryApplication(actor.db, app.effect, app.input);
    } catch (error) {
      if (error instanceof MemoryApplicationBusyError)
        return { outcome: "retryable" as const, error: error.message };
      throw error;
    }
  }
  async function finishGoalPhase(
    actor: PostgresSession,
    app: Awaited<ReturnType<typeof goalApplication>>,
  ) {
    const leaseToken = app.effect.leaseToken;
    if (!leaseToken) throw new Error("Missing lease");
    await actor.db.transaction(async (tx) => {
      await prelockResultMemoryOwner(tx, app.input.taskId);
      await assertResultMemoryOwner(tx, app.effect, app.input);
      await runGuardedTerminalCommand(tx, {
        taskId: app.input.taskId,
        commandId: ulid(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "assess",
          closure: { outcome: "success", cause: "agent" },
        },
      });
      expect(await completeEffect(tx, { id: app.effect.id, leaseToken })).toMatchObject({
        outcome: "applied",
      });
    });
  }
  async function goalPair() {
    const goal = await seedMemoryStageFixture(seed),
      child = await siblingMemoryStageFixture(seed, goal);
    await installLegacyTaskStatusPreset(seed.db, child.scaffold.taskId, "running");
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.scaffold.taskId));
    await seed.db
      .update(tasks)
      .set({
        goalTaskId: goal.scaffold.taskId,
        parentTaskId: goal.scaffold.taskId,
        relatedTaskId: goal.scaffold.taskId,
      })
      .where(eq(tasks.id, child.scaffold.taskId));
    return { goal, child };
  }
  /** Memory and stage rows of a project with ids, timestamps and revisions stripped. */
  async function goalOverlaySnapshot(projectId: string) {
    const ID =
      /[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
    const normalize = (value: JsonValue, key = ""): JsonValue => {
      if (typeof value === "string") return value.replace(ID, "<id>");
      if (Array.isArray(value)) return value.map((v) => normalize(v));
      if (value !== null && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== "id" && !k.endsWith("_at") && k !== "revision")
            .map(([k, v]) => [k, normalize(v, k)]),
        );
      // Agent ids are a serial shared by every test in the file.
      return key.endsWith("agent_id") && typeof value === "number" ? "<agent>" : value;
    };
    const table = async (query: string) =>
      (await env.readCommitted<{ row: JsonValue }>(query, [projectId]))
        .map(({ row }) => JSON.stringify(normalize(row)))
        .sort();
    return {
      memories: await table("SELECT row_to_json(m) AS row FROM memories m WHERE m.project_id=$1"),
      connections: await table(
        "SELECT json_build_object('c', row_to_json(c), 'from_seq', fm.seq, 'to_seq', tm.seq) AS row FROM memory_connections c JOIN memories fm ON fm.id=c.from_memory JOIN memories tm ON tm.id=c.to_memory WHERE fm.project_id=$1",
      ),
      stages: await table(
        "SELECT json_build_object('s', row_to_json(s), 'owner', CASE s.owner_task_id WHEN t.id THEN 'goal' ELSE 'child' END) AS row FROM memory_stages s JOIN tasks t ON t.project_id=s.project_id AND t.kind='goal' WHERE s.project_id=$1",
      ),
      stageChunks: await table(
        "SELECT json_build_object('c', row_to_json(c), 'seq', s.seq) AS row FROM memory_stage_chunks c JOIN memory_stages s ON s.id=c.stage_id WHERE s.project_id=$1",
      ),
      contributions: await table(
        "SELECT json_build_object('goal_seq', g.seq, 'origin_seq', o.seq) AS row FROM memory_stage_contributions c JOIN memory_stages g ON g.id=c.goal_stage_id JOIN memory_stages o ON o.id=c.origin_stage_id WHERE g.project_id=$1",
      ),
      changelog: await table(
        "SELECT row_to_json(l) AS row FROM memory_changelog l WHERE l.project_id=$1",
      ),
      graphDirty: await table(
        "SELECT json_build_object('seq', m.seq) AS row FROM memory_graph_dirty g LEFT JOIN memories m ON m.id=g.memory_id WHERE g.project_id=$1",
      ),
    };
  }
  it("writes the goal-base rows for child-to-goal contributions and a shared delete SCC", async () => {
    const { goal, child } = await goalPair();
    const updated = await seedSharedMemory(seed, goal, 1, "Shared fact\nMiddle fact"),
      removed = await seedSharedMemory(seed, goal, 2, "Overlay removal");
    await seedMemoryHeads(seed, child, [
      { seq: 1, base: updated, content: "Shared fact\nMiddle fact\nChild extension" },
      { seq: 2, base: removed, op: "delete", content: removed.content },
      { seq: 3, content: "Child created\nSee memory://1" },
    ]);
    expect(await runGoalPhase(publisher, await goalApplication(child))).toBeNull();
    const owner = await siblingMemoryStageFixture(seed, goal, 3);
    const target = await seedSharedMemory(seed, goal, 4, "Delete target"),
      source = await seedSharedMemory(seed, goal, 5, "Delete source memory://4");
    await seed.query(
      "INSERT INTO memory_connections(id,from_memory,to_memory,position) VALUES($1,$2,$3,7)",
      [ulid(), source.id, target.id],
    );
    await seedMemoryHeads(seed, owner, [
      { seq: 4, base: target, op: "delete", content: target.content },
      { seq: 5, base: source, op: "delete", content: source.content },
    ]);
    const deletion = await analyzeTaskMemoryHeads(publisher.db, {
      ownerTaskId: owner.scaffold.taskId,
      destination: "shared",
      lease: liveLease,
    });
    expect(deletion.conflicts).toEqual([]);
    expect(
      await publishTaskMemoryHeads(publisher.db, {
        ownerTaskId: owner.scaffold.taskId,
        destination: "shared",
        accepted: deletion.accepted,
        noops: deletion.noops,
        lease: liveLease,
        assertOwner: () => Promise.resolve(),
      }),
    ).toEqual({ status: "applied" });
    const snapshot = await goalOverlaySnapshot(goal.scaffold.projectId);
    const goldenPath = new URL("./result-apply-golden.json", import.meta.url);
    const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Record<string, JsonValue>;
    if (process.env.UNC_RESULT_APPLY_GOLDEN === "write")
      writeFileSync(
        goldenPath,
        `${JSON.stringify({ ...golden, "goal-overlay-shared-delete": snapshot }, null, 2)}\n`,
      );
    else expect(snapshot).toEqual(golden["goal-overlay-shared-delete"]);
  });

  /**
   * Child-to-goal publication of `edits` shared-memory edits and two deletes
   * (one update unit, one delete unit), then a second child's disjoint edits
   * of the same memories over the goal heads the first created (one update
   * unit). Every unit writes its stage, chunk, contribution and changelog rows
   * as sets, so neither phase's statements depend on `edits`.
   */
  async function goalOverlayPublication(edits: number) {
    const { goal, child } = await goalPair();
    const second = await siblingMemoryStageFixture(seed, goal, 3);
    await installLegacyTaskStatusPreset(seed.db, second.scaffold.taskId, "running");
    await seed.db
      .update(tasks)
      .set({
        goalTaskId: goal.scaffold.taskId,
        parentTaskId: goal.scaffold.taskId,
        relatedTaskId: goal.scaffold.taskId,
      })
      .where(eq(tasks.id, second.scaffold.taskId));
    const shared = [];
    for (let seq = 1; seq <= edits + 2; seq++)
      shared.push(
        await seedSharedMemory(
          seed,
          goal,
          seq,
          `First fact ${String(seq)}\nMiddle fact\nLast fact`,
        ),
      );
    const edited = shared.slice(0, edits);
    await seedMemoryHeads(seed, child, [
      ...edited.map((base) => ({
        seq: base.seq,
        base,
        content: `First fact ${String(base.seq)}\nMiddle fact\nFirst child fact`,
      })),
      ...shared
        .slice(edits)
        .map((base) => ({ seq: base.seq, base, op: "delete" as const, content: base.content })),
    ]);
    await seedMemoryHeads(
      seed,
      second,
      edited.map((base) => ({
        seq: base.seq,
        base,
        content: `Second child ${String(base.seq)}\nMiddle fact\nLast fact`,
      })),
    );
    const statements: number[] = [];
    const apps = [await goalApplication(child), await goalApplication(second)];
    for (const app of apps) {
      const queries: string[] = [];
      const tracer = await env.session(`goal overlay ${String(edits)}`, {
        onQuery: (query) => queries.push(query),
      });
      try {
        expect(await runGoalPhase(tracer, app)).toBeNull();
      } finally {
        await tracer.end();
      }
      statements.push(queries.length);
    }
    return { projectId: goal.scaffold.projectId, statements };
  }

  it("publishes child-to-goal edits with statements flat in the unit's head count", async () => {
    const small = await goalOverlayPublication(8);
    const full = await goalOverlayPublication(16);
    const snapshot = await goalOverlaySnapshot(full.projectId);
    const goldenPath = new URL("./result-apply-golden.json", import.meta.url);
    const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as Record<string, JsonValue>;
    if (process.env.UNC_RESULT_APPLY_GOLDEN === "write") {
      writeFileSync(
        goldenPath,
        `${JSON.stringify({ ...golden, "goal-overlay-16": snapshot }, null, 2)}\n`,
      );
      return;
    }
    expect(snapshot).toEqual(golden["goal-overlay-16"]);
    expect(full.statements, "8 and 16 edits publish in the same statements").toEqual(
      small.statements,
    );
    expect(full.statements).toEqual(GOAL_OVERLAY_STATEMENTS);
  });

  it.each(["writer-first", "handoff-first"] as const)(
    "(a2) fences a closed child's late write into goal heads when %s",
    async (order) => {
      // Entry: goalHandoff/prepareProviderResultDocumentApplicationInTransaction; goal Results need merge evidence.
      // Entry: goalHandoff + runResultMemoryApplication; goal Results need provider merge evidence.
      const { goal, child } = await goalPair();
      await seedMemoryHeads(seed, goal, [{ seq: 1, content: "Goal knowledge" }]);
      await claimTaskCloseTransition(seed.db, child.scaffold.taskId, {
        status: "completed",
        cause: "agent",
        commandId: ulid(),
        ingress: "browser",
      });
      const r = await seedMemoryResult(seed, goal),
        prepared = barrier(),
        resume = barrier(),
        inside = barrier(),
        commit = barrier();
      if (order === "writer-first")
        stageWriteHooks.beforeCommit = async () => {
          inside.release();
          await commit.wait;
        };
      else
        stageWriteHooks.afterPrepare = async () => {
          prepared.release();
          await resume.wait;
        };
      const writing = stagedWrite(direct, child, "save_memory", {
        kind: goal.kindName,
        description: "Late child knowledge",
        content: "Closed child contribution",
      });
      const watched = Promise.allSettled([writing]);
      const gate = gateBeforeCommit(publisher);
      let accepting: ReturnType<typeof goalHandoff> | undefined,
        observed: Promise<void> | undefined;
      try {
        await (order === "writer-first" ? inside.wait : prepared.wait);
        accepting = goalHandoff(order === "writer-first" ? publisher.db : gate.db, goal, r);
        observed = Promise.allSettled([accepting]).then(() => undefined);
        if (order === "writer-first")
          await expectRowLockWait(
            env,
            publisher,
            direct,
            { table: "tasks", ids: [goal.scaffold.taskId] },
            { operation: accepting },
          );
        else {
          await gate.entered;
          resume.release();
          await expectRowLockWait(
            env,
            direct,
            publisher,
            { table: "tasks", ids: [goal.scaffold.taskId] },
            { operation: writing },
          );
        }
      } finally {
        delete stageWriteHooks.afterPrepare;
        delete stageWriteHooks.beforeCommit;
        resume.release();
        commit.release();
        gate.release();
        await watched;
        await observed;
      }
      expect((await accepting).effectKind).toBe("result_document_apply");
      if (order === "writer-first") await writing;
      else await expect(writing).rejects.toThrow("application in progress");
      const expected = order === "writer-first" ? 2 : 1;
      expect(await statuses(goal)).toEqual([{ status: "pending", count: expected }]);
      expect(await statuses(child)).toEqual(
        order === "writer-first" ? [{ status: "applied", count: 1 }] : [],
      );
      const [effect] = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, goal.scaffold.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        );
      if (!effect) throw new Error("Missing goal effect");
      const payload = EFFECT_INTENT_SPECS.result_document_apply.payloadSchema.parse(effect.payload);
      expect(payload.memory?.manifest).toHaveLength(expected);
      expect(payload.memory?.manifest).toEqual(
        await seed.db
          .select({ stageId: memoryStages.id, revision: memoryStages.revision })
          .from(memoryStages)
          .where(eq(memoryStages.ownerTaskId, goal.scaffold.taskId))
          .orderBy(memoryStages.id),
      );
    },
  );

  it.each(["success", "conflict", "cancel"] as const)(
    "(c) retries a child behind an active goal application and handles goal %s",
    async (outcome) => {
      // Entry: goalHandoff + runResultMemoryApplication; goal Results need provider merge evidence.
      const { goal, child } = await goalPair();
      const base =
        outcome === "conflict"
          ? await seedSharedMemory(seed, goal, 1, "Base knowledge")
          : undefined;
      await seedMemoryHeads(seed, goal, [{ seq: 1, base, content: "Goal knowledge" }]);
      if (base)
        await seed.db
          .update(memories)
          .set({ content: "Human knowledge", version: 2 })
          .where(eq(memories.id, base.id));
      await seedMemoryHeads(seed, child, [{ seq: 2, content: "Child knowledge" }]);
      const goalApp = await goalApplication(goal),
        childApp = await goalApplication(child);
      const entered = barrier(),
        release = barrier();
      stageApplyHooks.afterPhaseA = async () => {
        entered.release();
        await release.wait;
      };
      const running = runGoalPhase(publisher, goalApp),
        watched = Promise.allSettled([running]);
      try {
        await entered.wait;
        delete stageApplyHooks.afterPhaseA;
        expect(await runGoalPhase(direct, childApp)).toMatchObject({
          outcome: "retryable",
        });
        expect(await statuses(child)).toEqual([{ status: "pending", count: 1 }]);
        if (outcome === "cancel") {
          await cancel(goal);
          const { cascadeGoalTerminal } = await import("@/server/engine/goal-terminal-cascade");
          await cascadeGoalTerminal(direct.db, { id: goal.scaffold.taskId }, null, "cancelled");
          await discard(goal);
          await discard(child);
        }
      } finally {
        delete stageApplyHooks.afterPhaseA;
        release.release();
        await watched;
      }
      if (outcome === "cancel") {
        expect(await statuses(child)).toEqual([{ status: "discarded", count: 1 }]);
        expect(await rows(goal)).toEqual([]);
        await expect(runGoalPhase(direct, childApp)).rejects.toBeInstanceOf(StageDriftError);
      } else {
        expect(await running).toEqual(outcome === "success" ? null : { outcome: "settled" });
        if (outcome === "success") await finishGoalPhase(publisher, goalApp);
        expect(await runGoalPhase(direct, childApp)).toBeNull();
        expect(await statuses(child)).toEqual([{ status: "applied", count: 1 }]);
        if (outcome === "success") expect((await rows(goal)).map((r) => r.seq)).toEqual([1, 2]);
        else {
          expect((await rows(goal)).map((r) => r.seq)).toEqual([1]);
          expect(await statuses(goal)).toEqual([
            { status: "conflict", count: 1 },
            { status: "pending", count: 1 },
          ]);
        }
      }
    },
  );

  it("(a2) revalidates a child prepared before the goal handoff instead of mutating the frozen goal set", async () => {
    // Entry: goalHandoff + runResultMemoryApplication; goal Results need provider merge evidence.
    const { goal, child } = await goalPair();
    await seedMemoryHeads(seed, goal, [{ seq: 1, content: "Goal knowledge" }]);
    await seedMemoryHeads(seed, child, [{ seq: 2, content: "Child knowledge" }]);
    const childApp = await goalApplication(child),
      entered = barrier(),
      release = barrier();
    stageApplyHooks.afterPhaseA = async () => {
      entered.release();
      await release.wait;
    };
    const running = runGoalPhase(publisher, childApp),
      watched = Promise.allSettled([running]);
    let goalApp: Awaited<ReturnType<typeof goalApplication>> | undefined;
    try {
      await entered.wait;
      delete stageApplyHooks.afterPhaseA;
      goalApp = await goalApplication(goal);
    } finally {
      delete stageApplyHooks.afterPhaseA;
      release.release();
      await watched;
    }
    expect(await running).toMatchObject({ outcome: "retryable" });
    expect(await statuses(goal)).toEqual([{ status: "pending", count: 1 }]);
    expect(await statuses(child)).toEqual([{ status: "pending", count: 1 }]);
    expect(await runGoalPhase(direct, goalApp)).toBeNull();
    await finishGoalPhase(direct, goalApp);
    expect(await runGoalPhase(publisher, childApp)).toBeNull();
    expect((await rows(goal)).map((r) => r.seq)).toEqual([1, 2]);
  });

  it.each(["input-first", "close-first"] as const)(
    "terminal memory repair re-close serializes with user admission (%s), never removing admitted input",
    async (order) => {
      const f = await seedMemoryStageFixture(seed),
        taskId = f.scaffold.taskId;
      const closed = await runGuardedTerminalCommand(seed.db, {
        taskId,
        commandId: `repair-race-close:${ulid()}`,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "success", cause: "user" },
        },
      });
      const opened = await runGuardedReopenCommand(seed.db, {
        taskId,
        terminalEventId: closed.eventId,
        commandId: `repair-race-reopen:${ulid()}`,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "success_followup", toPhase: "execute" },
        followupOwner: {
          agentId: f.scaffold.coordinator.id,
          executionGeneration: 0,
          branchName: "",
        },
      });
      const stageId = ulid();
      await seed.db.insert(memoryStages).values({
        id: stageId,
        projectId: f.scaffold.projectId,
        ownerTaskId: taskId,
        seq: 1,
        cycle: closed.state.cycle,
        status: "applied",
        op: "create",
        baseKind: "none",
        description: "Settled knowledge",
        content: "Durable knowledge",
        kindId: f.kindId,
      });
      const [effect] = await seed.db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId,
          effectKind: "terminal_memory_repair",
          target: closed.state.phaseChangedAt.toISOString(),
          originCycle: opened.state.cycle,
          state: "leased",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 300000),
          payload: {
            projectId: f.scaffold.projectId,
            closureStamp: { kind: "success", stamp: closed.state.phaseChangedAt.toISOString() },
            closedCycle: closed.state.cycle,
            closureCause: "user",
            heads: [{ stageId, revision: 1, seq: 1 }],
            repairCycle: opened.state.cycle,
            repairOnly: true,
          },
        })
        .returning();
      if (!effect) throw new Error("Repair lease missing");
      const entered = barrier(),
        release = barrier(),
        inputId = ulid();
      const admit = () =>
        direct.db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .for("no key update");
          const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId));
          const chat = await insertTaskEventRow(tx, {
            taskId,
            agentId: f.scaffold.coordinator.id,
            eventType: "UserChat",
            source: "user",
            payload: {
              type: "UserChat",
              userId: f.scaffold.userId,
              text: "Continue with new user work",
              ...(state?.phase === "closed"
                ? {
                    followupIntent: {
                      kind: "closed_success_followup" as const,
                      cycle: state.cycle,
                    },
                  }
                : {}),
            },
          });
          if (!chat) throw new Error("User event missing");
          await insertPendingAgentInput(
            tx,
            {
              id: inputId,
              taskId,
              targetAgentId: f.scaffold.coordinator.id,
              kind: "review_notice",
              payload: "Continue with new user work",
              notificationId: `repair-race-input:${inputId}`,
            },
            { coveredByEventId: chat.id },
          );
          if (order === "input-first") {
            entered.release();
            await release.wait;
          }
        });
      let admitting: Promise<void>, repairing: ReturnType<typeof handleTerminalMemoryRepair>;
      if (order === "close-first") {
        terminalMemoryRepairHooks.beforeReclose = async () => {
          entered.release();
          await release.wait;
        };
        repairing = handleTerminalMemoryRepair(publisher.db, effect);
        const observed = Promise.allSettled([repairing]);
        await entered.wait;
        admitting = admit();
        const inputObserved = Promise.allSettled([admitting]);
        try {
          await expectRowLockWait(
            env,
            direct,
            publisher,
            { table: "tasks", ids: [taskId] },
            { operation: admitting },
          );
        } finally {
          release.release();
          await observed;
          await inputObserved;
        }
      } else {
        admitting = admit();
        const observed = Promise.allSettled([admitting]);
        await entered.wait;
        repairing = handleTerminalMemoryRepair(publisher.db, effect);
        const repairObserved = Promise.allSettled([repairing]);
        try {
          // Admission also updates the repair lease; its renewal is the first contended row.
          await expectRowLockWait(
            env,
            publisher,
            direct,
            { table: "task_effects", ids: [effect.id] },
            { operation: repairing },
          );
        } finally {
          release.release();
          await observed;
          await repairObserved;
        }
      }
      expect(await repairing).toMatchObject({ outcome: "settled" });
      await admitting;
      // Admitted before the re-close, the input survives it. After the re-close
      // the closed task refuses it, and the user's follow-up intent stays on the
      // UserChat event for the follow-up reopen to deliver.
      expect(
        (
          await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId))
        )[0]?.payload,
      ).toBe(order === "input-first" ? "Continue with new user work" : undefined);
      expect(
        await seed.db
          .select({ followupIntent: sql`${events.payload}->'followupIntent'->>'kind'` })
          .from(events)
          .where(and(eq(events.taskId, taskId), eq(events.eventType, "UserChat"))),
      ).toEqual([{ followupIntent: order === "input-first" ? null : "closed_success_followup" }]);
      expect(
        (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0]?.phase,
      ).toBe(order === "input-first" ? "execute" : "closed");
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, taskId), eq(events.eventType, "InputDeliveryDropped"))),
      ).toEqual([]);
      expect(
        (await seed.db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
      ).toBeDefined();
    },
  );

  async function materializationFixture() {
    const f = await seedMemoryStageFixture(seed),
      base = await seedSharedMemory(seed, f, 1, "Base knowledge");
    const [head] = await seedMemoryHeads(seed, f, [
      { seq: 1, base, content: "Proposed knowledge" },
    ]);
    if (!head) throw new Error("Missing head");
    await seed.db
      .update(memories)
      .set({ content: "Current knowledge", version: 2 })
      .where(eq(memories.id, base.id));
    const analysis = await analyze(f);
    expect(analysis.conflicts).toHaveLength(1);
    await seed.db.transaction(async (tx) => {
      await lockNormalTaskCreation(tx, f.scaffold.projectId);
      return recordMemoryConflicts(tx, {
        ownerTaskId: f.scaffold.taskId,
        conflicts: analysis.conflicts,
      });
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: f.scaffold.accountId,
    });
    const incarnation = crypto.randomUUID();
    await seed.db
      .update(agents)
      .set({ runtimeId, pid: 123, executionGeneration: 2, turnIncarnationId: incarnation })
      .where(eq(agents.id, f.scaffold.coordinator.id));
    const noticeId = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: noticeId,
      taskId: f.scaffold.taskId,
      targetAgentId: f.scaffold.coordinator.id,
      kind: "review_notice",
      payload: "Immutable conflict notice",
      contentHash: "frozen-hash",
      notificationId: `memory-conflict:${head.id}`,
    });
    await seed.db.transaction((tx) =>
      armMemoryConflictMaterialize(tx, {
        taskId: f.scaffold.taskId,
        pendingInputId: noticeId,
        recipientAgentId: f.scaffold.coordinator.id,
        heads: [{ stageId: head.id, revision: 2, seq: 1 }],
      }),
    );
    async function effect() {
      const effects = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.scaffold.taskId),
            eq(taskEffects.effectKind, "memory_conflict_materialize"),
          ),
        )
        .orderBy(taskEffects.id);
      const row = effects.at(-1);
      if (!row) throw new Error("Missing materialization effect");
      const [leased] = await seed.db
        .update(taskEffects)
        .set({
          state: "leased",
          attemptState: "claimed",
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 300000),
        })
        .where(eq(taskEffects.id, row.id))
        .returning();
      if (!leased) throw new Error("Missing lease");
      return leased;
    }
    const [agent] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    if (!agent) throw new Error("Coordinator missing");
    return { ...f, head, noticeId, incarnation, effect, agent };
  }
  it.each(["missing", "parked"] as const)(
    "resumes manager-resolved Result work through its durable %s coordinator continuation",
    async (coordinatorState) => {
      const f = await seedMemoryStageFixture(seed),
        base = await seedSharedMemory(seed, f, 1, "Base knowledge");
      const [head] = await seedMemoryHeads(seed, f, [
        { seq: 1, base, content: "Proposed knowledge" },
      ]);
      if (!head) throw new Error("Missing stage");
      const secondBase = await seedSharedMemory(seed, f, 2, "Second base knowledge");
      await seedMemoryHeads(seed, f, [
        { seq: 2, base: secondBase, content: "Second proposed knowledge" },
      ]);
      const result = await seedMemoryResult(seed, f);
      if (coordinatorState === "missing")
        await seed.db
          .update(agents)
          .set({ wireName: "retired-coordinator", state: "unknown", pid: null, worktreePath: "" })
          .where(eq(agents.id, f.scaffold.coordinator.id));
      else
        await seed.db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            intentionalStopAt: new Date(),
            stopReason: DORMANCY_PARK_STOP_REASON,
          })
          .where(eq(agents.id, f.scaffold.coordinator.id));
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: f.scaffold.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { efforts: [], id: "opus" },
            ],
          },
        ],
      });
      await connectTestRuntime(seed.db, runtimeId);
      await seed.db
        .update(memories)
        .set({ content: "Second restricted knowledge", visibility: 4, version: 2 })
        .where(eq(memories.id, secondBase.id));
      await seed.db
        .update(memories)
        .set({ content: "Restricted manager knowledge", visibility: 4, version: 2 })
        .where(eq(memories.id, base.id));
      await acceptResultAttempt(seed.db, result.acceptance);
      async function apply() {
        const effects = await publisher.db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.scaffold.taskId));
        const claimed = await claimEffects(publisher.db, {
          effectIds: effects.map((e) => e.id),
          kinds: ["result_document_apply"],
          limit: 1,
        });
        expect(claimed).toHaveLength(1);
        await runEffectSweep(publisher.db, { claimedEffects: claimed });
        const [settled] = await publisher.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, claimed[0]?.id ?? ""));
        if (settled?.lastError) throw new Error(settled.lastError);
      }
      await apply();
      expect(
        await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [
          result.attemptId,
        ]),
      ).toEqual([{ state: "changes_requested" }]);
      expect(
        JSON.stringify(
          await env.readCommitted("SELECT payload FROM events WHERE task_id=$1", [
            f.scaffold.taskId,
          ]),
        ),
      ).not.toContain("Restricted manager knowledge");
      async function continueRepair() {
        const [owner] = await publisher.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.scaffold.taskId),
              eq(taskEffects.effectKind, "memory_repair_coordinator"),
            ),
          );
        if (!owner) throw new Error("Missing durable Result continuation");
        await publisher.db
          .update(taskEffects)
          .set({ availableAt: new Date(0) })
          .where(eq(taskEffects.id, owner.id));
        const [claimed] = await claimEffects(publisher.db, {
          effectIds: [owner.id],
          kinds: ["memory_repair_coordinator"],
          limit: 1,
        });
        if (!claimed) throw new Error("Result continuation was not claimable");
        return handleRepairCoordinatorObligation(publisher.db, claimed);
      }
      expect(await continueRepair()).toEqual({ outcome: "retry_scheduled" });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.scaffold.taskId)),
      ).toHaveLength(0);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.scaffold.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toHaveLength(0);
      const managerTask = await ensureManagerTask(seed.db, {
        userId: f.scaffold.userId,
        projectId: f.scaffold.projectId,
      });
      const agent = await seedClientMcpAgent(seed.db, {
        taskId: managerTask.id,
        roleId: f.scaffold.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const manager = makeMockServer();
      registerMemoryTools(
        manager.server,
        publisher.db,
        {
          ...buildMcpSession(f.scaffold, "coordinator"),
          taskId: managerTask.id,
          agentId: agent.id,
          taskKind: "manager",
          source: "client_mcp",
        },
        makeRunTool(),
        new Set(),
        undefined,
        true,
      );
      const task = `unc://${f.scaffold.projectSlug}/task/${String(f.scaffold.taskNumber)}`;
      const get = await call(manager.handlers, "repair_memory_conflict", {
        task,
        memory: 1,
        action: "get",
      });
      const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
        stage_version: string;
        destination_version: string;
      };
      expect(
        (
          await call(manager.handlers, "repair_memory_conflict", {
            task,
            memory: 1,
            action: "resolve",
            ...versions,
            content: "Restricted manager knowledge plus proposal",
          })
        ).isError,
      ).not.toBe(true);
      // One restricted head still needs the manager: no coordinator wake for a partial repair.
      expect(await continueRepair()).toEqual({ outcome: "retry_scheduled" });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.scaffold.taskId)),
      ).toHaveLength(0);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.scaffold.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toHaveLength(0);
      const secondGet = await call(manager.handlers, "repair_memory_conflict", {
        task,
        memory: 2,
        action: "get",
      });
      const secondVersions = JSON.parse(secondGet.content[0]?.text ?? "{}") as {
        stage_version: string;
        destination_version: string;
      };
      expect(
        (
          await call(manager.handlers, "repair_memory_conflict", {
            task,
            memory: 2,
            action: "resolve",
            stage_version: secondVersions.stage_version,
            destination_version: secondVersions.destination_version,
            content: "Second restricted combined knowledge",
          })
        ).isError,
      ).not.toBe(true);
      expect(await continueRepair()).toEqual({ outcome: "settled" });
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM result_attempts WHERE task_id=$1",
          [f.scaffold.taskId],
        ),
      ).toEqual([{ count: 1 }]);
      expect(
        await env.readCommitted("SELECT content,visibility FROM memories WHERE id=$1", [base.id]),
      ).toEqual([{ content: "Restricted manager knowledge", visibility: 4 }]);
      const [coordinator] = await seed.db
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, f.scaffold.taskId), eq(agents.wireName, "coordinator")));
      if (!coordinator) throw new Error("The continuation did not provision a coordinator");
      expect(JSON.stringify(coordinator.promptSnapshot)).not.toContain(
        "Restricted manager knowledge",
      );
      if (coordinatorState === "missing")
        expect(coordinator.id).not.toBe(f.scaffold.coordinator.id);
      expect(coordinator.intentionalStopAt).toBeNull();
      expect(coordinator.stopReason).toBeNull();
      const notices = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.scaffold.taskId));
      expect(notices).toHaveLength(1);
      const notice = notices[0];
      if (!notice) throw new Error("Missing continuation input");
      expect(notice.targetAgentId).toBe(coordinator.id);
      expect(notice.payload).toContain("resubmit its Result");
      expect(notice.payload).not.toContain("Restricted manager knowledge");
      expect(notice.materialization).toBeNull();
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.scaffold.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toHaveLength(1);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.scaffold.taskId),
              eq(taskEffects.effectKind, "memory_conflict_materialize"),
            ),
          ),
      ).toHaveLength(0);
      // Install the runtime process identity, then claim the real delivery row for this coordinator.
      const incarnation = crypto.randomUUID();
      await seed.db
        .update(agents)
        .set({ runtimeId, state: "working", pid: 123, turnIncarnationId: incarnation })
        .where(eq(agents.id, coordinator.id));
      expect(
        await claimPendingInputDispatchRow(publisher.db, {
          id: notice.id,
          deliveryAttemptId: crypto.randomUUID(),
          spawnIncarnationId: incarnation,
          executionGeneration: coordinator.executionGeneration,
        }),
      ).not.toBeNull();
      const replacement = await submitResult(
        direct.db,
        {
          taskId: f.scaffold.taskId,
          projectId: f.scaffold.projectId,
          coordinatorAgentId: coordinator.id,
          executionGeneration: coordinator.executionGeneration,
        },
        { commandId: ulid(), summary: "Resolved task knowledge", include: [] },
      );
      await acceptResultAttempt(seed.db, {
        ...result.acceptance,
        attemptId: replacement.attemptId,
        commandId: ulid(),
      });
      await apply();
      expect(
        await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [
          replacement.attemptId,
        ]),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await env.readCommitted("SELECT content,visibility FROM memories WHERE id=$1", [base.id]),
      ).toEqual([{ content: "Restricted manager knowledge plus proposal", visibility: 4 }]);
      expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
      expect(
        await env.readCommitted("SELECT visibility FROM memories WHERE id=$1", [secondBase.id]),
      ).toEqual([{ visibility: 4 }]);
      await createRemoteDeletion(direct.db, repositoryDeletionOwner(direct.db)).remove({
        target: {
          kind: "project",
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
        },
        actorUserId: f.scaffold.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      });
      expect(
        await env.readCommitted(
          "SELECT id FROM memory_changelog WHERE project_id=$1 OR task_id=$2",
          [f.scaffold.projectId, f.scaffold.taskId],
        ),
      ).toEqual([]);
    },
  );

  it("locks postmerge conflict audiences through reopen admission and rejects a late restriction", async () => {
    const f = await materializationFixture();
    const heads = [{ stageId: f.head.id, revision: 2, seq: 1 }];
    const entered = barrier(),
      release = barrier();
    const admission = publisher.db.transaction(async (tx) => {
      await prelockResultMemoryOwner(tx, f.scaffold.taskId);
      expect(await postmergeMemoryRepairGate(tx, heads)).toMatchObject({
        blocked: false,
        unresolved: heads,
      });
      entered.release();
      await release.wait;
    });
    const watched = Promise.allSettled([admission]);
    let restricting: Promise<void> | undefined;
    try {
      await entered.wait;
      restricting = direct.db
        .update(memories)
        .set({ visibility: 4, version: 3 })
        .where(and(eq(memories.projectId, f.scaffold.projectId), eq(memories.seq, 1)))
        .execute()
        .then(() => undefined);
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "memories", ids: [f.head.memoryId] },
        { operation: restricting },
      );
    } finally {
      release.release();
      await watched;
      await restricting;
    }
    await admission;
    expect(
      await publisher.db.transaction((tx) => postmergeMemoryRepairGate(tx, heads)),
    ).toMatchObject({ blocked: true });
    await seed.db
      .update(memoryStages)
      .set({ status: "pending", revision: 3, conflict: null })
      .where(eq(memoryStages.id, f.head.id));
    expect(
      await publisher.db.transaction((tx) =>
        postmergeMemoryRepairGate(tx, heads, [{ stageId: f.head.id, seq: 1, revision: 3 }]),
      ),
    ).toMatchObject({ blocked: false, unresolved: [], managerContinuation: true });
    expect(
      await publisher.db.transaction((tx) => postmergeMemoryRepairGate(tx, heads, heads)),
    ).toMatchObject({ blocked: true });
  });

  it.each(["project", "account"] as const)(
    "compensates queued repair at the registered dispatch fence after %s deletion admission",
    async (scope) => {
      const f = await materializationFixture(),
        effect = await f.effect();
      if (!f.agent.runtimeId) throw new Error("Missing runtime");
      const ready = await connectTestRuntime(seed.db, f.agent.runtimeId, { localReady: false });
      const entered = barrier(),
        release = barrier();
      let writes = 0;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        entered.release();
        await release.wait;
        const policy = args[6]?.policy;
        if (!policy) throw new Error("Missing registered file fence");
        try {
          await executeDispatchPolicy(
            {
              db: publisher.db,
              authority: sessionAuthority(
                ready.runtimeId,
                ready.connectionId,
                ready.activeConnectionSeq,
              ),
            },
            policy,
            () => {
              writes += 1;
            },
          );
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          const { restoreRuntimeRelayError } = await import("@/server/replica/runtime");
          throw restoreRuntimeRelayError(error);
        }
        return fileAck(args, await acceptRuntimeCommand(...args));
      });
      const running = handleMemoryConflictMaterialize(publisher.db, effect),
        watched = Promise.allSettled([running]);
      try {
        await entered.wait;
        const { requestHardDeletion } = await import("@/server/engine/hard-deletion");
        await requestHardDeletion(direct.db, {
          target:
            scope === "project"
              ? { kind: scope, accountId: f.scaffold.accountId, projectId: f.scaffold.projectId }
              : { kind: scope, accountId: f.scaffold.accountId },
          actorUserId: f.scaffold.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
      } finally {
        release.release();
        await watched;
      }
      expect(await running).toEqual({ outcome: "compensated", error: scope + "_deletion_started" });
      expect(writes).toBe(0);
    },
  );

  it.each(["project", "account"] as const)(
    "holds %s deletion behind the registered repair send and rejects its late ACK",
    async (scope) => {
      const f = await materializationFixture(),
        effect = await f.effect();
      if (!f.agent.runtimeId) throw new Error("Missing runtime");
      const ready = await connectTestRuntime(seed.db, f.agent.runtimeId, { localReady: false });
      const entered = barrier(),
        release = barrier(),
        ack = barrier();
      let writes = 0;
      const fencedDb = new Proxy(publisher.db, {
        get(source, key, receiver): AppDb[keyof AppDb] {
          if (key !== "transaction")
            return Reflect.get(source, key, receiver) as AppDb[keyof AppDb];
          return <T>(body: (tx: never) => Promise<T>) =>
            source.transaction(async (tx) => {
              const value = await body(tx as never);
              entered.release();
              await release.wait;
              return value;
            });
        },
      }) as AppDb;
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const policy = args[6]?.policy;
        if (!policy) throw new Error("Missing registered file fence");
        await executeDispatchPolicy(
          {
            db: fencedDb,
            authority: sessionAuthority(
              ready.runtimeId,
              ready.connectionId,
              ready.activeConnectionSeq,
            ),
          },
          policy,
          () => {
            writes += 1;
          },
        );
        await ack.wait;
        return fileAck(args, {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        });
      });
      const running = handleMemoryConflictMaterialize(publisher.db, effect),
        watched = Promise.allSettled([running]);
      let deleting: Promise<void> | undefined, deletionWatched: Promise<void> | undefined;
      try {
        await entered.wait;
        deleting =
          scope === "project"
            ? startProjectHardDeletion(direct.db, [f.scaffold.projectId])
            : direct.db.transaction((tx) =>
                markAccountHardDeletionStarted(tx, f.scaffold.accountId),
              );
        deletionWatched = Promise.allSettled([deleting]).then(() => undefined);
        await expectRowLockWait(
          env,
          direct,
          publisher,
          {
            table: scope === "project" ? "projects" : "accounts",
            ids: [scope === "project" ? f.scaffold.projectId : f.scaffold.accountId],
          },
          { operation: deleting },
        );
      } finally {
        release.release();
        await deletionWatched;
        ack.release();
        await watched;
      }
      await deleting;
      expect(writes).toBe(1);
      expect(await running).toEqual({ outcome: "compensated", error: scope + "_deletion_started" });
      const [notice] = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, f.noticeId));
      expect(notice?.materialization?.status).not.toBe("materialized");
      expect(notice?.materialization?.ackedBatches).toEqual([]);
    },
  );

  it("withholds a newly restricted conflict file and fences manager repair against exact-head replacement", async () => {
    const f = await materializationFixture();
    await seed.db
      .update(memories)
      .set({ visibility: 4, content: "Manager-only replacement", version: 3 })
      .where(and(eq(memories.projectId, f.scaffold.projectId), eq(memories.seq, 1)));
    expect(await handleMemoryConflictMaterialize(publisher.db, await f.effect())).toMatchObject({
      outcome: "retryable",
      error: "Manager repair required",
    });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const managerTask = await ensureManagerTask(seed.db, {
      userId: f.scaffold.userId,
      projectId: f.scaffold.projectId,
    });
    const agent = await seedClientMcpAgent(seed.db, {
      taskId: managerTask.id,
      roleId: f.scaffold.coordinatorRoleId,
      agentConfig: { type: "claude", model: "opus" },
    });
    const managerSession = {
      ...buildMcpSession(f.scaffold, "coordinator"),
      taskId: managerTask.id,
      agentId: agent.id,
      taskKind: "manager" as const,
      role: "manager" as const,
      source: "client_mcp" as const,
    };
    const manager = makeMockServer();
    registerMemoryTools(
      manager.server,
      publisher.db,
      managerSession,
      makeRunTool(),
      new Set(),
      undefined,
      true,
    );
    const task = `unc://${f.scaffold.projectSlug}/task/${String(f.scaffold.taskNumber)}`;
    const get = await call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 1,
      action: "get",
    });
    const versions = JSON.parse(get.content[0]?.text ?? "{}") as {
      stage_version: string;
      destination_version: string;
    };
    expect(versions.destination_version).toBe("3");
    await direct.query("BEGIN");
    await direct.query("SELECT id FROM memory_stages WHERE id=$1 FOR UPDATE", [f.head.id]);
    const resolving = call(manager.handlers, "repair_memory_conflict", {
      task,
      memory: 1,
      action: "resolve",
      ...versions,
      content: "Manager merged knowledge",
    });
    const watched = Promise.allSettled([resolving]);
    try {
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "memory_stages", ids: [f.head.id] },
        { operation: resolving },
      );
      await direct.query("UPDATE memory_stages SET revision=revision+1 WHERE id=$1", [f.head.id]);
    } finally {
      await direct.query("COMMIT");
      await watched;
    }
    expect(JSON.stringify(await resolving)).toMatch(/changed|reload/);
    expect(await statuses(f)).toEqual([{ status: "conflict", count: 1 }]);
    expect((await rows(f))[0]?.content).toBe("Manager-only replacement");
  });

  it.each(["project", "account"] as const)(
    "refuses manager conflict repair after %s deletion admission",
    async (scope) => {
      const f = await materializationFixture();
      await seed.db
        .update(memories)
        .set({ visibility: 4 })
        .where(and(eq(memories.projectId, f.scaffold.projectId), eq(memories.seq, 1)));
      const managerTask = await ensureManagerTask(seed.db, {
        userId: f.scaffold.userId,
        projectId: f.scaffold.projectId,
      });
      const agent = await seedClientMcpAgent(seed.db, {
        taskId: managerTask.id,
        roleId: f.scaffold.coordinatorRoleId,
        agentConfig: { type: "claude", model: "opus" },
      });
      const manager = makeMockServer();
      registerMemoryTools(
        manager.server,
        publisher.db,
        {
          ...buildMcpSession(f.scaffold, "coordinator"),
          taskId: managerTask.id,
          agentId: agent.id,
          taskKind: "manager",
          source: "client_mcp",
        },
        makeRunTool(),
        new Set(),
        undefined,
        true,
      );
      const task = `unc://${f.scaffold.projectSlug}/task/${String(f.scaffold.taskNumber)}`;
      const entered = barrier(),
        release = barrier();
      stageWriteHooks.afterPrepare = async () => {
        entered.release();
        await release.wait;
      };
      const resolving = call(manager.handlers, "repair_memory_conflict", {
        task,
        memory: 1,
        action: "resolve",
        stage_version: `s${f.head.id}.2`,
        destination_version: "2",
        content: "Manager merged knowledge",
      });
      const watched = Promise.allSettled([resolving]);
      try {
        await entered.wait;
        if (scope === "project") await startProjectHardDeletion(direct.db, [f.scaffold.projectId]);
        else
          await direct.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, f.scaffold.accountId),
          );
      } finally {
        release.release();
        await watched;
      }
      expect(JSON.stringify(await resolving)).toMatch(/delet/);
      expect(await statuses(f)).toEqual([{ status: "conflict", count: 1 }]);
      expect(
        await env.readCommitted("SELECT id FROM memory_changelog WHERE task_id=$1", [
          f.scaffold.taskId,
        ]),
      ).toEqual([]);
    },
  );

  async function repairThroughAgent(f: Awaited<ReturnType<typeof materializationFixture>>) {
    await stagedWrite(
      direct,
      f,
      "update_memory",
      {
        id: 1,
        version: `s${f.head.id}.2`,
        content: "Agent resolution",
        rationale: "Resolve reusable knowledge",
      },
      { agent: f.agent },
    );
    const a = await analyzeTaskMemoryHeads(direct.db, {
      ownerTaskId: f.scaffold.taskId,
      destination: "shared",
      lease: liveLease,
    });
    return publishTaskMemoryHeads(direct.db, {
      ownerTaskId: f.scaffold.taskId,
      destination: "shared",
      ...a,
      lease: liveLease,
      assertOwner: () => Promise.resolve(),
    });
  }
  async function deliveredConflict(f: Awaited<ReturnType<typeof materializationFixture>>) {
    const [notice] = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, f.noticeId));
    if (!notice?.materialization) throw new Error("Prerequisite missing");
    await seed.db
      .update(pendingAgentInputs)
      .set({
        materialization: { ...notice.materialization, status: "materialized" },
      })
      .where(eq(pendingAgentInputs.id, f.noticeId));
    expect(
      await claimPendingInputDispatchRow(seed.db, {
        id: f.noticeId,
        deliveryAttemptId: crypto.randomUUID(),
        spawnIncarnationId: f.incarnation,
        executionGeneration: 2,
      }),
    ).not.toBeNull();
  }
  function fileAck(
    args: Parameters<typeof sendRuntimeCommand>,
    ack: Awaited<ReturnType<typeof sendRuntimeCommand>>,
  ) {
    const cmd = args[1];
    if (cmd.type !== "WriteAgentFiles") throw new Error("Expected WriteAgentFiles");
    return {
      ...ack,
      result: {
        files: cmd.files.map((file) => ({
          relativePath: file.relativePath,
          path: `/repos/agents/${cmd.agentId}/${file.relativePath}`,
        })),
      },
    };
  }

  it("(g) a resolution-first commit fences materialization and rejects the stale conflict token", async () => {
    const f = await materializationFixture(),
      entered = barrier(),
      release = barrier(),
      effect = await f.effect();
    await deliveredConflict(f);
    stageWriteHooks.beforeCommit = async () => {
      entered.release();
      await release.wait;
    };
    const resolving = repairThroughAgent(f);
    const watched = Promise.allSettled([resolving]);
    let materializing: ReturnType<typeof handleMemoryConflictMaterialize> | undefined,
      observed: Promise<void> | undefined;
    try {
      await entered.wait;
      materializing = handleMemoryConflictMaterialize(publisher.db, effect);
      observed = Promise.allSettled([materializing]).then(() => undefined);
      await expectRowLockWait(
        env,
        publisher,
        direct,
        { table: "tasks", ids: [f.scaffold.taskId] },
        { operation: materializing },
      );
    } finally {
      delete stageWriteHooks.beforeCommit;
      release.release();
      await watched;
      await observed;
    }
    expect(await resolving).toEqual({ status: "applied" });
    expect(await materializing).toMatchObject({ outcome: "compensated" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect((await rows(f))[0]?.content).toBe("Agent resolution");
    await expect(
      stagedWrite(
        direct,
        f,
        "update_memory",
        {
          id: 1,
          version: `s${f.head.id}.2`,
          content: "Stale runtime resolution",
        },
        { agent: f.agent },
      ),
    ).rejects.toThrow("Memory changed");
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM pending_agent_inputs WHERE id=$1",
        [f.noticeId],
      ),
    ).toEqual([{ count: 0 }]);
  });

  it("(g) holds agent resolution behind the materialization send fence and requires delivered notice", async () => {
    const f = await materializationFixture(),
      entered = barrier(),
      release = barrier(),
      effect = await f.effect();
    let sending = false,
      held = false;
    const fencedDb = new Proxy(publisher.db, {
      get(source, key, receiver): AppDb[keyof AppDb] {
        if (key !== "transaction") return Reflect.get(source, key, receiver) as AppDb[keyof AppDb];
        return <T>(body: (tx: never) => Promise<T>) =>
          source.transaction(async (tx) => {
            const result = await body(tx as never);
            if (sending && !held) {
              held = true;
              entered.release();
              await release.wait;
            }
            return result;
          });
      },
    }) as AppDb;
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      sending = true;
      return fileAck(args, await acceptRuntimeCommand(...args));
    });
    const running = handleMemoryConflictMaterialize(fencedDb, effect),
      watched = Promise.allSettled([running]);
    try {
      await entered.wait;
      await expect(
        stagedWrite(
          direct,
          f,
          "update_memory",
          { id: 1, version: `s${f.head.id}.2`, content: "Undelivered resolution" },
          { agent: f.agent },
        ),
      ).rejects.toThrow("conflict notification pending");
      expect((await rows(f))[0]?.content).toBe("Current knowledge");
    } finally {
      release.release();
      await watched;
    }
    expect(await running).toMatchObject({ outcome: "succeeded" });
    await deliveredConflict(f);
    // Publication owns the head/task lock; an old-token writer must wait and then lose CAS.
    const commitEntered = barrier(),
      commitRelease = barrier();
    stageApplyHooks.beforePhaseBCommit = async () => {
      commitEntered.release();
      await commitRelease.wait;
    };
    const resolving = repairThroughAgent(f),
      observed = Promise.allSettled([resolving]);
    let stale: ReturnType<typeof stagedWrite> | undefined, staleObserved: Promise<void> | undefined;
    try {
      await commitEntered.wait;
      stale = stagedWrite(
        seed,
        f,
        "update_memory",
        { id: 1, version: `s${f.head.id}.3`, content: "Stale publication race" },
        { agent: f.agent },
      );
      staleObserved = Promise.allSettled([stale]).then(() => undefined);
      await expectRowLockWait(
        env,
        seed,
        direct,
        { table: "tasks", ids: [f.scaffold.taskId] },
        { operation: stale },
      );
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      commitRelease.release();
      await observed;
      await staleObserved;
    }
    expect(await resolving).toEqual({ status: "applied" });
    await expect(stale).rejects.toThrow("Memory changed");
    expect((await rows(f))[0]?.content).toBe("Agent resolution");
    expect(await statuses(f)).toEqual([{ status: "applied", count: 1 }]);
  });

  it("(g) rejects an old ACK after an independent incarnation reset and rebind CAS", async () => {
    const f = await materializationFixture(),
      sent = barrier(),
      ack = barrier(),
      effect = await f.effect();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const accepted = await acceptRuntimeCommand(...args);
      sent.release();
      await ack.wait;
      return fileAck(args, accepted);
    });
    const running = handleMemoryConflictMaterialize(publisher.db, effect),
      watched = Promise.allSettled([running]);
    const next = crypto.randomUUID();
    try {
      await sent.wait;
      expect(await publisher.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
      await direct.db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, f.scaffold.taskId))
          .for("no key update");
        await tx
          .update(agents)
          .set({ turnIncarnationId: next, executionGeneration: 3 })
          .where(eq(agents.id, f.scaffold.coordinator.id));
      });
      expect(
        await ensureMemoryConflictMaterialized(
          direct.db,
          f.noticeId,
          f.scaffold.coordinator.id,
          next,
          3,
        ),
      ).toBe(false);
    } finally {
      ack.release();
      await watched;
    }
    expect(await running).toMatchObject({ outcome: "retryable" });
    const [notice] = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, f.noticeId));
    expect(notice).toMatchObject({
      payload: "Immutable conflict notice",
      contentHash: "frozen-hash",
      materialization: {
        status: "materializing",
        incarnationId: next,
        executionGeneration: 3,
        ackedBatches: [],
      },
    });
    expect(
      await claimPendingInputDispatchRow(direct.db, {
        id: f.noticeId,
        deliveryAttemptId: crypto.randomUUID(),
        spawnIncarnationId: next,
        executionGeneration: 3,
      }),
    ).toBeNull();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) =>
      fileAck(args, await acceptRuntimeCommand(...args)),
    );
    expect(await handleMemoryConflictMaterialize(publisher.db, await f.effect())).toEqual({
      outcome: "succeeded",
    });
    expect(
      await claimPendingInputDispatchRow(direct.db, {
        id: f.noticeId,
        deliveryAttemptId: crypto.randomUUID(),
        spawnIncarnationId: next,
        executionGeneration: 3,
      }),
    ).not.toBeNull();
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["discard-before-ack", "ack-before-discard"] as const)(
    "(j3) cancel between WriteAgentFiles send and ACK prevents delivery and stale resolution (%s)",
    async (order) => {
      const f = await materializationFixture(),
        sent = barrier(),
        ack = barrier(),
        effect = await f.effect();
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        const accepted = await acceptRuntimeCommand(...args);
        sent.release();
        await ack.wait;
        return fileAck(args, accepted);
      });
      const running = handleMemoryConflictMaterialize(publisher.db, effect),
        watched = Promise.allSettled([running]);
      try {
        await sent.wait;
        await cancel(f);
        if (order === "discard-before-ack") await discard(f);
      } finally {
        ack.release();
        await watched;
      }
      if (order === "discard-before-ack") {
        expect(await running).toMatchObject({ outcome: "retryable" });
        expect(
          await claimPendingInputDispatchRow(direct.db, {
            id: f.noticeId,
            deliveryAttemptId: crypto.randomUUID(),
            spawnIncarnationId: f.incarnation,
            executionGeneration: 2,
          }),
        ).toBeNull();
      } else {
        // A live connected runtime cannot deliver the notice even if file ACK wins
        // before the background discard has changed the conflict head's revision.
        expect(await running).toEqual({ outcome: "succeeded" });
        const [agent] = await seed.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.scaffold.coordinator.id));
        if (!agent?.runtimeId) throw new Error("Missing runtime");
        const ready = await connectTestRuntime(seed.db, agent.runtimeId, { localReady: false });
        const dispatched: string[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const accepted = await acceptRuntimeCommand(...args);
          dispatched.push(args[1].type);
          return accepted;
        });
        const outcome = await dispatchPendingInputsForAgent(direct.db, agent.id, {
          authority: sessionAuthority(
            ready.runtimeId,
            ready.connectionId,
            ready.activeConnectionSeq,
          ),
        });
        expect(outcome).not.toBe("unavailable");
        expect(outcome).not.toBe("sent");
        expect(dispatched).not.toContain("SendInput");
        await discard(f);
      }
      expect(await statuses(f)).toEqual([{ status: "discarded", count: 1 }]);
      expect((await rows(f))[0]?.content).toBe("Current knowledge");
      await expect(
        stagedWrite(direct, f, "update_memory", {
          id: 1,
          version: `s${f.head.id}.2`,
          content: "Late resolution",
        }),
      ).rejects.toThrow("cancelled");
      // Discard retracts the obsolete notice; replay settles without a file write.
      expect(await handleMemoryConflictMaterialize(publisher.db, effect)).toEqual({
        outcome: "succeeded",
      });
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count FROM pending_agent_inputs WHERE id=$1",
          [f.noticeId],
        ),
      ).toEqual([{ count: 0 }]);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter((args) => args[1].type === "WriteAgentFiles"),
      ).toHaveLength(1);
    },
  );

  it("(n2) a Result application lease takeover after preparation prevents stale publication and accepts once", async () => {
    const f = await seedMemoryStageFixture(seed);
    await seedMemoryHeads(seed, f, [{ seq: 1, content: "Lease-owned Result knowledge" }]);
    const { r, effect } = await application(f),
      entered = barrier(),
      release = barrier();
    stageApplyHooks.afterPhaseA = async () => {
      entered.release();
      await release.wait;
    };
    const running = handleResultDocumentApplyEffect(publisher.db, effect),
      watched = Promise.allSettled([running]);
    let replacement: typeof effect | undefined;
    try {
      await entered.wait;
      await direct.db
        .update(taskEffects)
        .set({ leaseExpiresAt: sql`clock_timestamp()-interval '1 second'` })
        .where(eq(taskEffects.id, effect.id));
      expect((await sweepExpiredLeases(direct.db)).rearmed).toBeGreaterThanOrEqual(1);
      [replacement] = await claimEffects(direct.db, {
        effectIds: [effect.id],
        now: await effectRetryClock(direct.db, { effectIds: [effect.id] }),
        limit: 1,
      });
      expect(replacement?.leaseToken).not.toBe(effect.leaseToken);
    } finally {
      delete stageApplyHooks.afterPhaseA;
      release.release();
      await watched;
    }
    expect(await running).toEqual({ outcome: "lost_lease" });
    expect(await statuses(f)).toEqual([{ status: "pending", count: 1 }]);
    expect(await rows(f)).toEqual([]);
    if (!replacement) throw new Error("Missing replacement lease");
    expect(await handleResultDocumentApplyEffect(direct.db, replacement)).toEqual({
      outcome: "settled",
    });
    expect(await handleResultDocumentApplyEffect(publisher.db, effect)).toEqual({
      outcome: "lost_lease",
    });
    expect(
      await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [r.attemptId]),
    ).toEqual([{ state: "accepted" }]);
    expect(
      await env.readCommitted(
        "SELECT count(*)::int AS count FROM events WHERE task_id=$1 AND event_type='TaskCompleted'",
        [f.scaffold.taskId],
      ),
    ).toEqual([{ count: 1 }]);
    expect((await rows(f))[0]?.version).toBe(1);
  });

  it("(c) serializes two lease-owned child application phases on one goal memory and retains both contributions", async () => {
    // Entry: goalHandoff + runResultMemoryApplication; goal Results need provider merge evidence.
    const { goal, child } = await goalPair(),
      second = await siblingMemoryStageFixture(seed, goal, 3);
    await installLegacyTaskStatusPreset(seed.db, second.scaffold.taskId, "running");
    await seed.db
      .update(tasks)
      .set({
        goalTaskId: goal.scaffold.taskId,
        parentTaskId: goal.scaffold.taskId,
        relatedTaskId: goal.scaffold.taskId,
      })
      .where(eq(tasks.id, second.scaffold.taskId));
    const base = await seedSharedMemory(seed, goal, 1);
    await seedMemoryHeads(seed, child, [
      { seq: 1, base, content: "First child fact\nMiddle fact\nLast fact" },
    ]);
    await seedMemoryHeads(seed, second, [
      { seq: 1, base, content: "First fact\nMiddle fact\nSecond child fact" },
    ]);
    const a = await goalApplication(child),
      b = await goalApplication(second),
      entered = barrier(),
      release = barrier();
    stageApplyHooks.beforePhaseBCommit = async () => {
      entered.release();
      await release.wait;
    };
    const running = runGoalPhase(publisher, a),
      watched = Promise.allSettled([running]);
    let competing: ReturnType<typeof runGoalPhase> | undefined, observed: Promise<void> | undefined;
    try {
      await entered.wait;
      delete stageApplyHooks.beforePhaseBCommit;
      competing = runGoalPhase(direct, b);
      observed = Promise.allSettled([competing]).then(() => undefined);
      await expectRowLockWait(
        env,
        direct,
        publisher,
        { table: "tasks", ids: [goal.scaffold.taskId] },
        { operation: competing },
      );
    } finally {
      delete stageApplyHooks.beforePhaseBCommit;
      release.release();
      await watched;
      await observed;
    }
    expect(await running).toBeNull();
    expect(await competing).toBeNull();
    expect(
      await env.readCommitted("SELECT content,status FROM memory_stages WHERE owner_task_id=$1", [
        goal.scaffold.taskId,
      ]),
    ).toEqual([{ content: "First child fact\nMiddle fact\nSecond child fact", status: "pending" }]);
    expect(await statuses(child)).toEqual([{ status: "applied", count: 1 }]);
    expect(await statuses(second)).toEqual([{ status: "applied", count: 1 }]);
    expect(
      await env.readCommitted(
        "SELECT origin_task_id FROM memory_stage_contributions WHERE goal_stage_id=(SELECT id FROM memory_stages WHERE owner_task_id=$1) ORDER BY origin_task_id",
        [goal.scaffold.taskId],
      ),
    ).toEqual(
      [child.scaffold.taskId, second.scaffold.taskId]
        .sort()
        .map((origin_task_id) => ({ origin_task_id })),
    );
  });

  it.each(["disjoint", "overlap"] as const)(
    "(b) rechecks a %s direct edit before applying native documents or accepting the Result",
    async (change) => {
      const f = await seedMemoryStageFixture(seed),
        base = await seedSharedMemory(seed, f, 1),
        other = await seedSharedMemory(seed, f, 2, "Other base knowledge");
      const session = buildMcpSession(f.scaffold, "coordinator");
      await createDocumentProposal(
        seed.db,
        session,
        {
          title: "Native Result document",
          kind: "general",
          body: "Native content awaiting memory application",
          rationale: "Publish only after memory",
        },
        documentProposalMutationCommand(session, "create_document", 1),
      );
      const [proposal] = await seed.db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.taskId, f.scaffold.taskId));
      if (!proposal) throw new Error("Missing native proposal");
      await seedMemoryHeads(seed, f, [
        {
          seq: 1,
          base,
          content:
            change === "overlap"
              ? "Task first fact\nMiddle fact\nLast fact"
              : "First fact\nMiddle fact\nTask last fact",
        },
        { seq: 2, base: other, content: "Other proposed knowledge" },
      ]);
      const r = await seedMemoryResult(seed, f);
      await seed.db.insert(resultItems).values({
        id: ulid(),
        projectId: f.scaffold.projectId,
        attemptId: r.attemptId,
        position: 0,
        registeredType: "document_proposal",
        role: "primary",
        title: proposal.title,
        displayMetadata: {},
        documentId: proposal.documentId,
        documentProposalId: proposal.id,
      });
      expect(await acceptResultAttempt(seed.db, r.acceptance)).toMatchObject({
        kind: "document_application_pending",
      });
      const effects = await seed.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.scaffold.taskId),
            eq(taskEffects.effectKind, "result_document_apply"),
          ),
        );
      const [effect] = await claimEffects(seed.db, {
        effectIds: effects.map((e) => e.id),
        limit: 1,
      });
      if (!effect) throw new Error("Missing application");
      const entered = barrier(),
        release = barrier();
      stageApplyHooks.afterPhaseA = async () => {
        entered.release();
        await release.wait;
      };
      const running = handleResultDocumentApplyEffect(publisher.db, effect),
        watched = Promise.allSettled([running]);
      try {
        await entered.wait;
        expect(
          await env.readCommitted("SELECT state,current_revision_id FROM documents WHERE id=$1", [
            proposal.documentId,
          ]),
        ).toEqual([{ state: "reserved", current_revision_id: null }]);
        expect(
          await env.readCommitted("SELECT phase FROM task_states WHERE task_id=$1", [
            f.scaffold.taskId,
          ]),
        ).toEqual([{ phase: "assess" }]);
        await human(f).update({
          projectId: f.scaffold.projectId,
          id: base.id,
          content: "Human first fact\nMiddle fact\nLast fact",
        });
        delete stageApplyHooks.afterPhaseA;
      } finally {
        delete stageApplyHooks.afterPhaseA;
        release.release();
        await watched;
      }
      expect(await running).toEqual({ outcome: "settled" });
      const [doc] = await seed.db
        .select()
        .from(documents)
        .where(eq(documents.id, proposal.documentId));
      if (change === "disjoint") {
        expect(doc).toMatchObject({
          state: "live",
          body: "Native content awaiting memory application",
        });
        expect(await statuses(f)).toEqual([{ status: "applied", count: 2 }]);
        expect((await rows(f))[0]?.content).toBe("Human first fact\nMiddle fact\nTask last fact");
        expect(
          await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [r.attemptId]),
        ).toEqual([{ state: "accepted" }]);
      } else {
        expect(doc).toMatchObject({ state: "reserved", currentRevisionId: null });
        expect(await statuses(f)).toEqual([
          { status: "conflict", count: 1 },
          { status: "pending", count: 1 },
        ]);
        expect((await rows(f))[1]?.content).toBe("Other base knowledge");
        expect(
          await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [r.attemptId]),
        ).toEqual([{ state: "changes_requested" }]);
        expect(
          await env.readCommitted(
            "SELECT count(*)::int AS count FROM pending_agent_inputs WHERE task_id=$1 AND materialization IS NOT NULL",
            [f.scaffold.taskId],
          ),
        ).toEqual([{ count: 1 }]);
      }
    },
  );
});
