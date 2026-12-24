import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { updateTaskPolicy } from "../helpers/fixtures";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { prepareExecutionFetchCredential } from "@/server/git/remote-credentials";
import { seedTestGitPat } from "../helpers/secrets";
import {
  effectLeaseRemainingMs,
  effectRetryClock,
  shortenEffectLease,
} from "../helpers/effect-retry-clock";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * A rebased branch's commit artifacts become a view of the commits it carries.
 *
 * `WorktreeMonitor::poll` drops rebase-replayed commits by patch-id, so a clean
 * rebase reports nothing and every row keeps a sha the branch dropped. This
 * lane proves the repair: one LCS over align keys re-points what survived,
 * withdraws what did not, and inserts what is new.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createTestRuntime,
  offboardRuntimeAssignee,
  seedWorkflowWithTwoAgents,
} from "../helpers/runtime-fixtures";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { testSignalContext } from "../helpers/runtime-signal";
import { parseCommitRefData } from "@/lib/commit-artifact";
import {
  accountIntegrations,
  agents,
  artifacts,
  events,
  externalFailureCauses,
  pendingAgentInputs,
  projectGitRemotes,
  projects,
  runtimes,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import type {
  ListBranchCommitsResult,
  RuntimeSignal,
  WorktreeStatusResult,
} from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  authorityForRuntime,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { resetUiHubForTests } from "@/server/ui/hub";
import { taskStates } from "@/server/db/schema";
import { taskRouter } from "@/server/trpc/routers/task";
import type { VerifiedGitRepository } from "@/server/git/verified-repository-owner";

const STREAM_EPOCH = "00000000-0000-4000-8000-000000000862";
const BRANCH = "unc/rebase-862/coordinator";
const WORKER_BRANCH = "unc/rebase-862/worker";
const repository: VerifiedGitRepository = {
  repoUrl: "https://github.com/o/r",
  verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "1" },
};
let nextStateSequence = 10;

/**
 * What the fake runtime answers the next `ListBranchCommits` (or a Result
 * probe's `WorktreeStatus`) with.
 */
let reply: ListBranchCommitsResult | WorktreeStatusResult | null = null;
/** Per-branch answers, read before `reply`, for cases with two agents walking. */
const repliesByBranch = new Map<string, ListBranchCommitsResult>();
let replyError: Error | null = null;

const sentCommands: { type: string }[] = [];
/** Runs once, inside the next `ListBranchCommits`, before it answers. */
let beforeReply: (() => Promise<void>) | null = null;
let beforeRepoDispatch: (() => Promise<void>) | null = null;

// Keep the amendment's actual owner transaction and stub external Git I/O.
let mockAmendExternalIo = false;
const { checkAmendBranch, fetchAmend } = vi.hoisted(() => ({
  checkAmendBranch: vi.fn(),
  fetchAmend: vi.fn(),
}));
vi.mock("@/server/engine/runtime-pinning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/runtime-pinning")>();
  return {
    ...actual,
    checkSelectedBaseBranch: (...args: Parameters<typeof actual.checkSelectedBaseBranch>) => {
      if (!mockAmendExternalIo) return actual.checkSelectedBaseBranch(...args);
      checkAmendBranch(...args);
      return Promise.resolve({ exists: true });
    },
  };
});
vi.mock("@/server/engine/repo-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/repo-fetch")>();
  const ack = () => Promise.resolve({ accepted: true });
  return {
    ...actual,
    sendPinnedTaskFetchRepo: (...args: Parameters<typeof actual.sendPinnedTaskFetchRepo>) => {
      if (!mockAmendExternalIo) return actual.sendPinnedTaskFetchRepo(...args);
      fetchAmend(...args);
      return ack();
    },
  };
});

beforeEach(() => {
  const send = checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(async (...args) => {
    const command = args[1];
    const dispatchHook = beforeRepoDispatch;
    beforeRepoDispatch = null;
    await dispatchHook?.();
    await runSendBoundary(args, () => {
      sentCommands.push(command);
    });
    // Lets a test run a sibling handler to completion while this one is
    // still waiting on its reply, which is the interleaving the task lock
    // permits but a single-connection PGlite can never produce on its own.
    const hook = beforeReply;
    beforeReply = null;
    if (hook) await hook();
    if (replyError) return Promise.reject(replyError);
    const answer =
      (command.type === "ListBranchCommits" ? repliesByBranch.get(command.branch) : undefined) ??
      reply;
    return Promise.resolve({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "t",
      accepted: true,
      ...(answer ? { result: answer } : {}),
    });
  });
  return () => {
    send.mockRestore();
  };
});

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  const sessionAuthority = authorityForRuntime(runtimeId);
  if (!sessionAuthority) throw new Error("Missing runtime session");
  return testSignalContext({
    runtimeId,
    sessionAuthority,
    connectionId: sessionAuthority.connectionId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called here");
    },
  });
}

function worktreeChanged(
  agentId: number,
  spawnIncarnationId: string,
  head: string | null,
  epoch = STREAM_EPOCH,
  branch = BRANCH,
): Extract<RuntimeSignal, { type: "WorktreeChanged" }> {
  return {
    type: "WorktreeChanged",
    agentId: String(agentId),
    executionGeneration: 0,
    spawnIncarnationId,
    dirty: false,
    changedFiles: [],
    uncommittedOnly: true,
    streamEpoch: epoch,
    stateSequence: ++nextStateSequence,
    observedAt: new Date().toISOString(),
    assignedBranch: branch,
    ...(head ? { assignedBranchHead: head } : {}),
  };
}

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];

let pglite: PGlite | undefined;

/** Opens this case's database; `afterEach` destroys it. */
async function openDb() {
  const created = await createTestDatabase();
  pglite = created.pglite;
  return created.db;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

async function seed() {
  const db = await openDb();
  const { runtimeId } = await createTestRuntime(db, {
    accountId: crypto.randomUUID(),
  });
  await connectTestRuntime(db, runtimeId, { session: registerStubRuntimeSocket(runtimeId) });
  await setRuntimeStateStream(db, runtimeId, { epoch: STREAM_EPOCH, sequence: 10 });
  const seeded = await seedWorkflowWithTwoAgents(db, {
    workerRuntimeId: runtimeId,
    coordinatorRuntimeId: runtimeId,
  });
  const remote = await defaultProjectRemote(db, seeded);
  if (!remote) throw new Error("Missing Git fixture repository");
  const forgeRepoId = repository.verifiedOwner.repositoryId;
  await db
    .update(projectGitRemotes)
    .set({ forgeRepoId })
    .where(eq(projectGitRemotes.id, remote.id));
  await seedTestGitPat(db, {
    accountId: seeded.accountId,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    projectIds: [seeded.projectId],
    repositories: [{ ...remote, forgeRepoId }],
  });
  await db
    .update(agents)
    .set({
      executionRepo: {
        kind: "git",
        projectId: seeded.projectId,
        repoUrl: repository.repoUrl,
        effectiveRepoUrl: repository.repoUrl,
        verifiedOwner: repository.verifiedOwner,
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: false,
      },
    })
    .where(inArray(agents.id, [seeded.coordinatorAgentId, seeded.workerAgentId]));
  await db.update(runtimes).set({ accountId: seeded.accountId }).where(eq(runtimes.id, runtimeId));
  await db
    .update(agents)
    .set({ branchName: BRANCH })
    .where(eq(agents.id, seeded.coordinatorAgentId));
  await db.update(tasks).set({ baseBranch: "main", runtimeId }).where(eq(tasks.id, seeded.taskId));
  const [row] = await db
    .select({ incarnation: agents.turnIncarnationId })
    .from(agents)
    .where(eq(agents.id, seeded.coordinatorAgentId))
    .limit(1);
  const [state] = await db
    .select({ id: taskStates.lastLifecycleEventId })
    .from(taskStates)
    .where(eq(taskStates.taskId, seeded.taskId))
    .limit(1);
  if (!state?.id) throw new Error("task lifecycle baseline missing");
  const planning = await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId: seeded.taskId,
      dedupeKey: `t:${seeded.taskId}:planning`,
      previousLifecycleEventId: state.id,
      source: "system",
      payload: { type: "TaskPlanningStarted", cycle: 1 },
    }),
  );
  await db.transaction((tx) =>
    appendAndProjectTaskLifecycle(tx, {
      taskId: seeded.taskId,
      dedupeKey: `t:${seeded.taskId}:execute`,
      previousLifecycleEventId: planning.event.id,
      source: "system",
      payload: { type: "TaskExecutionStarted", cycle: 1, planId: null },
    }),
  );
  return { db, runtimeId, ...seeded, incarnation: row?.incarnation ?? "" };
}

async function addCommit(
  db: TestDb,
  input: {
    taskId: string;
    agentId: number;
    sha: string;
    message: string;
    branch?: string;
    alignKey?: string;
    retired?: boolean;
  },
) {
  const { insertArtifact } = await import("@/server/engine/artifacts");
  const row = await insertArtifact(db, {
    id: ulid(),
    taskId: input.taskId,
    agentId: input.agentId,
    type: "commit",
    title: input.message,
    refData: {
      sha: input.sha,
      branch: input.branch ?? BRANCH,
      message: input.message,
      changedFiles: [{ path: "a.ts" }],
      ...(input.alignKey ? { alignKey: input.alignKey } : {}),
      ...(input.retired ? { rewriteRetired: true } : {}),
    },
  });
  return row.id;
}

async function rows(db: TestDb, taskId: string, branch = BRANCH) {
  const found = await db
    .select({ id: artifacts.id, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "commit"),
        sql`${artifacts.refData}->>'branch' = ${branch}`,
      ),
    )
    .orderBy(artifacts.createdAt, artifacts.id);
  return found.map((row) => {
    const parsed = parseCommitRefData(row.refData);
    return {
      id: row.id,
      sha: parsed?.sha ?? "",
      message: parsed?.message ?? "",
      retired: parsed?.rewriteRetired === true,
    };
  });
}

/** Every live commit row on the task holding `commitSha`, on any branch. */
async function liveTaskRows(db: TestDb, taskId: string, commitSha: string) {
  const found = await db
    .select({ agentId: artifacts.agentId, refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "commit"),
        sql`lower(${artifacts.refData}->>'sha') = ${commitSha}`,
      ),
    )
    .orderBy(artifacts.createdAt, artifacts.id);
  return found.flatMap((row) => {
    const parsed = parseCommitRefData(row.refData);
    return parsed && !parsed.rewriteRetired
      ? [{ agentId: row.agentId, branch: parsed.branch }]
      : [];
  });
}

/** `seed`, with the worker on a branch of its own and its incarnation. */
async function seedWithWorkerBranch() {
  const ctx = await seed();
  await ctx.db
    .update(agents)
    .set({ branchName: WORKER_BRANCH })
    .where(eq(agents.id, ctx.workerAgentId));
  const [worker] = await ctx.db
    .select({ incarnation: agents.turnIncarnationId })
    .from(agents)
    .where(eq(agents.id, ctx.workerAgentId))
    .limit(1);
  return { ...ctx, workerIncarnation: worker?.incarnation ?? "" };
}

/** Claim and run every pending reconcile, returning the handler outcomes. */
async function runReconciles(db: TestDb) {
  const claimed = await claimEffects(db, {
    limit: 10,
    kinds: ["commit_artifact_reconcile"],
    now: await effectRetryClock(db, { kinds: ["commit_artifact_reconcile"] }),
  });
  const outcomes: string[] = [];
  for (const effect of claimed) {
    const result = await EFFECT_HANDLERS.commit_artifact_reconcile(effect, { db });
    outcomes.push(result.outcome);
  }
  return outcomes;
}

async function effectRows(db: TestDb, taskId: string) {
  return db
    .select({
      id: taskEffects.id,
      state: taskEffects.state,
      target: taskEffects.target,
      attempts: taskEffects.attempts,
      originKey: taskEffects.originKey,
      lastError: taskEffects.lastError,
    })
    .from(taskEffects)
    .where(
      and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "commit_artifact_reconcile")),
    )
    .orderBy(taskEffects.createdAt, taskEffects.id);
}

const sha = (n: string) => n.repeat(40).slice(0, 40);

/**
 * Replace the runtime's state stream, the way a reconnect does: a fresh epoch
 * and a sequence counter back at zero.
 */
async function replaceStreamEpoch(db: TestDb, runtimeId: string, epoch: string) {
  await setRuntimeStateStream(db, runtimeId, { epoch: epoch, sequence: 0 });
  nextStateSequence = 0;
}

beforeEach(async () => {
  const { RuntimeGitProvider } =
    await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider");
  vi.spyOn(RuntimeGitProvider.prototype, "probe").mockResolvedValue({
    gitProvider: "github",
    defaultBranch: "main",
    repoId: repository.verifiedOwner.repositoryId,
  });
  nextStateSequence = 10;
  reply = null;
  repliesByBranch.clear();
  replyError = null;
  sentCommands.length = 0;
  beforeReply = null;
  beforeRepoDispatch = null;
  mockAmendExternalIo = false;
  resetRuntimeConnectionsForTests();
  resetTaskStateStoreForTests();
  resetUiHubForTests();
  vi.clearAllMocks();
});

describe("commit artifact reconcile", () => {
  it.each(["monitor-first", "reconcile-first"] as const)(
    "keeps a fresh goalie merge pushable when %s records its artifact",
    async (order) => {
      const ctx = await seed();
      const mergeHead = sha("d");
      await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal", dirty: false });
      reply = {
        resolvedHead: mergeHead,
        commits: [{ sha: mergeHead, message: "Merge child Result", key: `sha:${mergeHead}` }],
        known: [],
        baseless: false,
      };
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const detect = () =>
        handleRuntimeSignal(
          {
            type: "CommitDetected",
            agentId: String(ctx.coordinatorAgentId),
            executionGeneration: 0,
            spawnIncarnationId: ctx.incarnation,
            sha: mergeHead,
            branch: BRANCH,
            message: "Merge child Result",
            changedFiles: [],
            streamEpoch: STREAM_EPOCH,
            stateSequence: ++nextStateSequence,
          },
          fakeCtx(ctx.runtimeId),
        );
      if (order === "monitor-first") await detect();
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, mergeHead),
        fakeCtx(ctx.runtimeId),
      );
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      if (order === "reconcile-first") await detect();
      expect(await rows(ctx.db, ctx.taskId)).toHaveLength(1);
      const { startCoordinatorPush } = await import("@/server/engine/git-push-requests");
      expect(
        await startCoordinatorPush(ctx.db, { taskId: ctx.taskId, origin: "auto" }),
      ).toMatchObject({
        started: true,
      });
      await detect();
      expect((await ctx.db.select().from(tasks).where(eq(tasks.id, ctx.taskId)))[0]?.dirty).toBe(
        false,
      );
    },
  );

  it.each(["monitor-first", "reconcile-first"] as const)(
    "preserves the worker integration gap when %s records its artifact",
    async (order) => {
      const ctx = await seedWithWorkerBranch();
      const head = sha("e");
      reply = {
        resolvedHead: head,
        commits: [{ sha: head, message: "Worker refill check", key: "patch-refill" }],
        known: [],
        baseless: false,
      };
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { loadWorkerIntegrationGap } =
        await import("@/server/engine/results/assessment-safety");
      const detect = () =>
        handleRuntimeSignal(
          {
            type: "CommitDetected",
            agentId: String(ctx.workerAgentId),
            executionGeneration: 0,
            spawnIncarnationId: ctx.workerIncarnation,
            sha: head,
            branch: WORKER_BRANCH,
            message: "Worker refill check",
            changedFiles: [{ path: "src/refill.ts", kind: "added", additions: 1, deletions: 0 }],
            patchId: "patch-refill",
            streamEpoch: STREAM_EPOCH,
            stateSequence: ++nextStateSequence,
          },
          fakeCtx(ctx.runtimeId),
        );
      if (order === "monitor-first") await detect();
      await handleRuntimeSignal(
        worktreeChanged(
          ctx.workerAgentId,
          ctx.workerIncarnation,
          head,
          STREAM_EPOCH,
          WORKER_BRANCH,
        ),
        fakeCtx(ctx.runtimeId),
      );
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      if (order === "reconcile-first") {
        expect(
          await loadWorkerIntegrationGap(ctx.db, ctx.taskId, ctx.coordinatorAgentId),
        ).toBeNull();
        await detect();
      }
      expect(await rows(ctx.db, ctx.taskId, WORKER_BRANCH)).toHaveLength(1);
      expect(await loadWorkerIntegrationGap(ctx.db, ctx.taskId, ctx.coordinatorAgentId)).toEqual({
        count: 1,
        oldestSha: head,
        workerAgentIds: [ctx.workerAgentId],
      });
      await detect();
      expect(await rows(ctx.db, ctx.taskId, WORKER_BRANCH)).toHaveLength(1);
    },
  );

  it.each(["agent", "branch"] as const)(
    "preserves a reconcile-only row when another %s reports its SHA",
    async (different) => {
      const ctx = await seedWithWorkerBranch();
      const head = sha("e");
      reply = {
        resolvedHead: head,
        commits: [{ sha: head, message: "Carried work", key: "patch-carried" }],
        known: [],
        baseless: false,
      };
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        worktreeChanged(
          ctx.workerAgentId,
          ctx.workerIncarnation,
          head,
          STREAM_EPOCH,
          WORKER_BRANCH,
        ),
        fakeCtx(ctx.runtimeId),
      );
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      const [before] = await ctx.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, ctx.taskId));
      expect(before?.refData.reconcileRecorded).toBe(true);
      await ctx.db.update(tasks).set({ dirty: false }).where(eq(tasks.id, ctx.taskId));
      await handleRuntimeSignal(
        {
          type: "CommitDetected",
          agentId: String(different === "agent" ? ctx.coordinatorAgentId : ctx.workerAgentId),
          executionGeneration: 0,
          spawnIncarnationId: different === "agent" ? ctx.incarnation : ctx.workerIncarnation,
          sha: head,
          branch: different === "branch" ? "detour" : WORKER_BRANCH,
          message: "Carried work",
          changedFiles: [],
          streamEpoch: STREAM_EPOCH,
          stateSequence: ++nextStateSequence,
        },
        fakeCtx(ctx.runtimeId),
      );
      const after = await ctx.db.select().from(artifacts).where(eq(artifacts.taskId, ctx.taskId));
      expect(after).toEqual([before]);
      expect((await ctx.db.select().from(tasks).where(eq(tasks.id, ctx.taskId)))[0]?.dirty).toBe(
        false,
      );
    },
  );

  it.each(["runtime", "generation", "write access"] as const)(
    "leaves the task clean when the command agent's %s changes before apply",
    async (change) => {
      const ctx = await seed();
      await ctx.db.update(tasks).set({ dirty: false }).where(eq(tasks.id, ctx.taskId));
      reply = {
        resolvedHead: sha("d"),
        commits: [{ sha: sha("d"), message: "Merge child Result", key: "merge-child" }],
        known: [],
        baseless: false,
      };
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("d")),
        fakeCtx(ctx.runtimeId),
      );
      beforeReply = async () => {
        await ctx.db
          .update(agents)
          .set(
            change === "runtime"
              ? { runtimeId: null }
              : change === "generation"
                ? { executionGeneration: 1 }
                : {
                    executionRepo: {
                      kind: "git",
                      projectId: ctx.projectId,
                      repoUrl: repository.repoUrl,
                      effectiveRepoUrl: repository.repoUrl,
                      verifiedOwner: repository.verifiedOwner,
                      defaultBranch: "main",
                      gitProvider: "github",
                      readOnly: true,
                    },
                  },
          )
          .where(eq(agents.id, ctx.coordinatorAgentId));
      };
      expect(await runReconciles(ctx.db)).toEqual(["retry_scheduled"]);
      expect(await rows(ctx.db, ctx.taskId)).toHaveLength(0);
      expect((await ctx.db.select().from(tasks).where(eq(tasks.id, ctx.taskId)))[0]?.dirty).toBe(
        false,
      );
    },
  );

  it("re-points every row after a clean rebase, adding and withdrawing nothing", async () => {
    const ctx = await seed();
    await ctx.db.update(tasks).set({ dirty: false }).where(eq(tasks.id, ctx.taskId));
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const b = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "second",
      alignKey: "patch-b",
    });
    reply = {
      resolvedHead: sha("2"),
      commits: [
        { sha: sha("1"), message: "first", key: "patch-a" },
        { sha: sha("2"), message: "second", key: "patch-b" },
      ],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    const [walk] = await effectRows(ctx.db, ctx.taskId);
    if (!walk) throw new Error("Missing branch walk");
    beforeRepoDispatch = () => shortenEffectLease(ctx.db, walk.id);
    beforeReply = async () => {
      expect(await effectLeaseRemainingMs(ctx.db, walk.id)).toBeGreaterThan(32_000);
    };
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      { id: a, sha: sha("1"), message: "first", retired: false },
      { id: b, sha: sha("2"), message: "second", retired: false },
    ]);
    // The replays' own snapshots may not exist yet; review falls back to these.
    const stored = await ctx.db
      .select({ id: artifacts.id, refData: artifacts.refData })
      .from(artifacts)
      .where(inArray(artifacts.id, [a, b]));
    expect(
      Object.fromEntries(stored.map((row) => [row.id, parseCommitRefData(row.refData)?.priorShas])),
    ).toEqual({ [a]: [sha("a")], [b]: [sha("b")] });
    expect(sentCommands.map((command) => command.type)).toContain("ListBranchCommits");
    expect((await ctx.db.select().from(tasks).where(eq(tasks.id, ctx.taskId)))[0]?.dirty).toBe(
      false,
    );
  });

  it("records a fast-forward Result's frozen head without making the attempt stale", async () => {
    // The coordinator fast-forwards onto the worker's head W and submits before
    // the reconcile runs. The reconcile then walks a branch carrying W, which
    // the worker's row already holds.
    const ctx = await seed();
    const workerHead = sha("e");
    await ctx.db
      .update(projects)
      .set({
        slug: "ff-reconcile",
      })
      .where(eq(projects.id, ctx.projectId));
    await updateTaskPolicy(ctx.db, ctx.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: workerHead,
      message: "worker work",
      branch: "unc/rebase-862/worker",
      alignKey: "patch-w",
    });

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      {
        type: "CommitDetected",
        agentId: String(ctx.coordinatorAgentId),
        executionGeneration: 0,
        spawnIncarnationId: ctx.incarnation,
        sha: workerHead,
        branch: BRANCH,
        message: "worker work",
        changedFiles: [],
        patchId: "abcdef1",
        streamEpoch: STREAM_EPOCH,
        stateSequence: ++nextStateSequence,
      },
      fakeCtx(ctx.runtimeId),
    );
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, workerHead),
      fakeCtx(ctx.runtimeId),
    );
    expect((await rows(ctx.db, ctx.taskId)).filter((row) => row.sha === workerHead)).toHaveLength(
      0,
    );

    const { submitResult } = await import("@/server/engine/results/service");
    // The submission asks the connected runtime where the branch points.
    reply = {
      gitBacked: true,
      head: workerHead,
      branch: BRANCH,
      dirty: false,
      assignedBranch: BRANCH,
      assignedBranchHead: workerHead,
    };
    const view = await submitResult(
      ctx.db,
      {
        taskId: ctx.taskId,
        projectId: ctx.projectId,
        coordinatorAgentId: ctx.coordinatorAgentId,
        executionGeneration: 0,
      },
      { commandId: "fast-forward-result", summary: "Fast-forwarded", include: [] },
    );
    expect(view.items[0]).toMatchObject({
      type: "repository_snapshot",
      displayMetadata: { branch: BRANCH, headSha: workerHead },
    });

    reply = {
      resolvedHead: workerHead,
      commits: [{ sha: workerHead, message: "worker work", key: "patch-w" }],
      known: [],
      baseless: false,
    };
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    // The worker's row holds W live, so the coordinator's branch carrying it
    // records nothing more: one artifact per sha per task.
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([
      { agentId: ctx.workerAgentId, branch: "unc/rebase-862/worker" },
    ]);

    const { hasCommitAfterResultSnapshot, resultAssessmentSafetyBlocker } =
      await import("@/server/engine/results/assessment-safety");
    expect(
      await hasCommitAfterResultSnapshot(ctx.db, {
        taskId: ctx.taskId,
        attemptId: view.attemptId,
      }),
    ).toBe(false);
    expect(
      await resultAssessmentSafetyBlocker(ctx.db, {
        taskId: ctx.taskId,
        coordinatorAgentId: ctx.coordinatorAgentId,
        attemptId: view.attemptId,
      }),
    ).not.toBe("result_snapshot_stale");
  });

  it("withdraws the commit the base absorbed and keeps the survivor's artifact id", async () => {
    const ctx = await seed();
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      // Same subject and same file as B: nothing but the key tells them apart.
      message: "shared subject",
      alignKey: "patch-a",
    });
    const b = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "shared subject",
      alignKey: "patch-b",
    });
    reply = {
      resolvedHead: sha("2"),
      commits: [{ sha: sha("2"), message: "shared subject", key: "patch-b" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    const after = await rows(ctx.db, ctx.taskId);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ id: a, sha: sha("a"), retired: true });
    expect(after[1]).toMatchObject({ id: b, sha: sha("2"), retired: false });
  });

  it("resolves a repeated patch to the latest occurrence", async () => {
    const ctx = await seed();
    const first = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "q",
      alignKey: "Q",
    });
    const third = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("c"),
      message: "p again",
      alignKey: "P",
    });
    reply = {
      resolvedHead: sha("1"),
      commits: [{ sha: sha("1"), message: "p again", key: "P" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    await runReconciles(ctx.db);

    const after = await rows(ctx.db, ctx.taskId);
    // Git drops the occurrence the base already carries, which is the earlier
    // one, so the survivor has to be the third row and not the first.
    expect(after.find((row) => row.id === first)?.retired).toBe(true);
    expect(after.find((row) => row.id === third)).toMatchObject({
      sha: sha("1"),
      retired: false,
    });
  });

  it("withdraws all three rows of a squash and inserts one manifest row", async () => {
    const ctx = await seed();
    for (const [key, message] of [
      ["k1", "one"],
      ["k2", "two"],
      ["k3", "three"],
    ] as const) {
      await addCommit(ctx.db, {
        ...ctx,
        agentId: ctx.coordinatorAgentId,
        sha: sha(key.slice(1)),
        message,
        alignKey: key,
      });
    }
    reply = {
      resolvedHead: sha("9"),
      commits: [{ sha: sha("9"), message: "one two three", key: "squashed" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("9")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    const after = await rows(ctx.db, ctx.taskId);
    expect(after.filter((row) => row.retired)).toHaveLength(3);
    const inserted = after.filter((row) => !row.retired);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ sha: sha("9") });
  });

  it("changes nothing and fails the attempt when the runtime errors", async () => {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    replyError = new Error("git exploded");

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["retryable"]);

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ sha: sha("a"), retired: false }),
    ]);
  });

  it.each([false, true])(
    "reports an exhausted current commit walk, not a superseded base (changed=%s)",
    async (changed) => {
      const ctx = await seed();
      replyError = new Error("private runtime diagnostic");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
        fakeCtx(ctx.runtimeId),
      );
      const [effect] = await effectRows(ctx.db, ctx.taskId);
      if (!effect) throw new Error("missing reconcile");
      const failures = () =>
        ctx.db
          .select({ agentId: events.agentId, payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, ctx.taskId), eq(events.eventType, "SystemExternalFailed")));
      const now = new Date();
      await runEffectSweep(ctx.db, { effectIds: [effect.id], now });
      expect(await failures()).toEqual([]);
      if (changed)
        await ctx.db.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, ctx.taskId));
      const [pending] = await ctx.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(pending?.failureNotice).toMatchObject({ stage: "commit_refresh" });
      const exhausted = new Date(await effectRetryClock(ctx.db, { effectIds: [effect.id] }));
      await ctx.db
        .update(taskEffects)
        .set({
          retryFirstFailedAt: new Date(exhausted.getTime() - RETRY_GIVE_UP_MS),
        })
        .where(eq(taskEffects.id, effect.id));
      expect(
        await claimEffects(ctx.db, { limit: 1, effectIds: [effect.id], now: exhausted }),
      ).toEqual([]);
      expect((await effectRows(ctx.db, ctx.taskId))[0]?.state).toBe("dead");
      expect(await failures()).toEqual(
        changed
          ? []
          : [
              {
                agentId: ctx.coordinatorAgentId,
                payload: {
                  type: "SystemExternalFailed",
                  operation: "commit_refresh",
                  reason:
                    "Could not refresh the branch's commit list. The outcome could not be confirmed. Check the forge for the result, then retry",
                },
              },
            ],
      );
    },
  );

  it("leaves a detour-branch row holding the same sha untouched", async () => {
    const ctx = await seed();
    const detour = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      branch: "detour",
      alignKey: "patch-a",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    reply = {
      resolvedHead: sha("1"),
      commits: [{ sha: sha("1"), message: "first", key: "patch-a" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    await runReconciles(ctx.db);

    expect(await rows(ctx.db, ctx.taskId, "detour")).toEqual([
      { id: detour, sha: sha("a"), message: "first", retired: false },
    ]);
  });
});

describe("commit artifact reconcile across agents sharing commits", () => {
  it("records a sha two agent branches share once", async () => {
    const ctx = await seedWithWorkerBranch();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: sha("b"),
      message: "worker work",
      branch: WORKER_BRANCH,
      alignKey: "patch-b",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "coordinator work",
      alignKey: "patch-a",
    });
    reply = {
      resolvedHead: sha("b"),
      commits: [
        { sha: sha("a"), message: "coordinator work", key: "patch-a" },
        { sha: sha("b"), message: "worker work", key: "patch-b" },
      ],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("b")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("b"))).toEqual([
      { agentId: ctx.workerAgentId, branch: WORKER_BRANCH },
    ]);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ sha: sha("a"), retired: false }),
    ]);
  });

  it("inserts a new sha both agents' branches carry once", async () => {
    const ctx = await seedWithWorkerBranch();
    const shared = { sha: sha("c"), message: "shared", key: "patch-c" };
    repliesByBranch.set(BRANCH, {
      resolvedHead: sha("c"),
      commits: [shared],
      known: [],
      baseless: false,
    });
    repliesByBranch.set(WORKER_BRANCH, {
      resolvedHead: sha("c"),
      commits: [shared],
      known: [],
      baseless: false,
    });

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("c")),
      fakeCtx(ctx.runtimeId),
    );
    await handleRuntimeSignal(
      worktreeChanged(
        ctx.workerAgentId,
        ctx.workerIncarnation,
        sha("c"),
        STREAM_EPOCH,
        WORKER_BRANCH,
      ),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled", "settled"]);

    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("c"))).toHaveLength(1);
  });

  it("records a sha whose only row another branch withdrew", async () => {
    const ctx = await seedWithWorkerBranch();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: sha("d"),
      message: "dropped by the worker",
      branch: WORKER_BRANCH,
      alignKey: "patch-d",
      retired: true,
    });
    reply = {
      resolvedHead: sha("d"),
      commits: [{ sha: sha("d"), message: "dropped by the worker", key: "patch-d" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("d")),
      fakeCtx(ctx.runtimeId),
    );
    await runReconciles(ctx.db);

    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("d"))).toEqual([
      { agentId: ctx.coordinatorAgentId, branch: BRANCH },
    ]);
  });

  it("withdraws a replay rather than re-point it onto a sha another row holds", async () => {
    const ctx = await seedWithWorkerBranch();
    const original = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: sha("b"),
      message: "p",
      branch: WORKER_BRANCH,
      alignKey: "P",
    });
    reply = {
      resolvedHead: sha("b"),
      commits: [{ sha: sha("b"), message: "p", key: "P" }],
      known: [],
      baseless: false,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("b")),
      fakeCtx(ctx.runtimeId),
    );
    await runReconciles(ctx.db);

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: original, sha: sha("a"), retired: true }),
    ]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("b"))).toEqual([
      { agentId: ctx.workerAgentId, branch: WORKER_BRANCH },
    ]);
  });

  it("does not revive a withdrawn row on a reset while another row holds the sha", async () => {
    const ctx = await seedWithWorkerBranch();
    const withdrawn = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("e"),
      message: "e",
      alignKey: "patch-e",
      retired: true,
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: sha("e"),
      message: "e",
      branch: WORKER_BRANCH,
      alignKey: "patch-e",
    });

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("e")),
      fakeCtx(ctx.runtimeId),
    );

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: withdrawn, retired: true }),
    ]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("e"))).toEqual([
      { agentId: ctx.workerAgentId, branch: WORKER_BRANCH },
    ]);
  });

  it("records an integrated commit when its owner rewrites it away, and keeps the rewrite unintegrated", async () => {
    const ctx = await seedWithWorkerBranch();
    const workerHead = sha("f");
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: workerHead,
      message: "worker work",
      branch: WORKER_BRANCH,
      alignKey: "patch-w",
    });
    repliesByBranch.set(WORKER_BRANCH, {
      resolvedHead: workerHead,
      commits: [{ sha: workerHead, message: "worker work", key: "patch-w" }],
      known: [],
      baseless: false,
    });
    repliesByBranch.set(BRANCH, {
      resolvedHead: workerHead,
      commits: [{ sha: workerHead, message: "worker work", key: "patch-w" }],
      known: [],
      baseless: false,
    });

    // The coordinator fast-forwards onto W: its fact is journaled, the
    // artifact insert dedupes against the worker's row.
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(
        ctx.workerAgentId,
        ctx.workerIncarnation,
        workerHead,
        STREAM_EPOCH,
        WORKER_BRANCH,
      ),
      fakeCtx(ctx.runtimeId),
    );
    await handleRuntimeSignal(
      {
        type: "CommitDetected",
        agentId: String(ctx.coordinatorAgentId),
        executionGeneration: 0,
        spawnIncarnationId: ctx.incarnation,
        sha: workerHead,
        branch: BRANCH,
        message: "worker work",
        changedFiles: [],
        patchId: "patch-w",
        streamEpoch: STREAM_EPOCH,
        stateSequence: ++nextStateSequence,
      },
      fakeCtx(ctx.runtimeId),
    );
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, workerHead),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled", "settled"]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([
      { agentId: ctx.workerAgentId, branch: WORKER_BRANCH },
    ]);

    // The worker squashes W into X, a different patch.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const rewritten = sha("9");
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: rewritten,
      message: "worker work, squashed",
      branch: WORKER_BRANCH,
      alignKey: "patch-x",
    });
    repliesByBranch.set(WORKER_BRANCH, {
      resolvedHead: rewritten,
      commits: [{ sha: rewritten, message: "worker work, squashed", key: "patch-x" }],
      known: [],
      baseless: false,
    });
    await handleRuntimeSignal(
      worktreeChanged(
        ctx.workerAgentId,
        ctx.workerIncarnation,
        rewritten,
        STREAM_EPOCH,
        WORKER_BRANCH,
      ),
      fakeCtx(ctx.runtimeId),
    );
    // The worker's walk withdraws W, which re-arms the coordinator's branch at
    // its standing head; that walk records W.
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([]);
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([
      { agentId: ctx.coordinatorAgentId, branch: BRANCH },
    ]);

    // That late row says nothing about when the coordinator integrated.
    const { loadWorkerIntegrationGap } = await import("@/server/engine/results/assessment-safety");
    expect(
      await loadWorkerIntegrationGap(ctx.db, ctx.taskId, ctx.coordinatorAgentId),
    ).toMatchObject({ count: 1, oldestSha: rewritten, workerAgentIds: [ctx.workerAgentId] });
  });

  it("keeps one live row through a reset to a repeated patch and a later rewrite", async () => {
    const ctx = await seed();
    const first = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
    });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "q",
      alignKey: "Q",
    });
    const third = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("c"),
      message: "p again",
      alignKey: "P",
    });
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const walk = async (head: string, commits: ListBranchCommitsResult["commits"]) => {
      reply = { resolvedHead: head, commits, known: [], baseless: false };
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, head),
        fakeCtx(ctx.runtimeId),
      );
      await runReconciles(ctx.db);
    };

    await walk(sha("1"), [{ sha: sha("1"), message: "p again", key: "P" }]);
    // The branch returns to the original A and adds E before its next
    // observation, so nothing restores A ahead of the walk. Two rows carry
    // patch P and one of them already names A; one A row ends up live.
    await walk(sha("e"), [
      { sha: sha("a"), message: "p", key: "P" },
      { sha: sha("e"), message: "r", key: "R" },
    ]);
    const afterReset = await rows(ctx.db, ctx.taskId);
    expect(afterReset.filter((row) => row.id === first || row.id === third)).toEqual([
      expect.objectContaining({ id: first, sha: sha("a"), retired: false }),
      expect.objectContaining({ id: third, retired: true }),
    ]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("a"))).toHaveLength(1);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("e"))).toHaveLength(1);
  });

  it("withdraws an earlier row a reset revived once the latest occurrence takes its sha", async () => {
    const ctx = await seed();
    const first = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
      retired: true,
    });
    const third = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("1"),
      message: "p again",
      alignKey: "P",
    });
    reply = {
      resolvedHead: sha("a"),
      commits: [{ sha: sha("a"), message: "p", key: "P" }],
      known: [],
      baseless: false,
    };

    // No live row names A, so the reset revives the withdrawn one at once.
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("a")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("a"))).toHaveLength(1);

    // The walk pairs P with its latest occurrence, which takes A; the revived
    // earlier row would be a second live A, so it goes back to withdrawn.
    await runReconciles(ctx.db);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: first, retired: true }),
      expect.objectContaining({ id: third, sha: sha("a"), retired: false }),
    ]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("a"))).toHaveLength(1);
  });

  it("keeps one live row when a baseless walk follows a reset to a repeated patch", async () => {
    const ctx = await seed();
    const first = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
      retired: true,
    });
    const third = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("1"),
      message: "p again",
      alignKey: "P",
    });
    reply = {
      resolvedHead: sha("a"),
      commits: [{ sha: sha("a"), message: "p", key: "P" }],
      known: [],
      baseless: true,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("a")),
      fakeCtx(ctx.runtimeId),
    );
    // A baseless walk withdraws nothing, so the revived row keeps A and the
    // latest occurrence pairs into a collision rather than a second live A.
    await runReconciles(ctx.db);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: first, sha: sha("a"), retired: false }),
      expect.objectContaining({ id: third, sha: sha("1"), retired: true }),
    ]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, sha("a"))).toHaveLength(1);
  });

  it("revives the latest of two withdrawn rows on a reset, before any reconcile runs", async () => {
    const ctx = await seed();
    const older = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p",
      alignKey: "P",
      retired: true,
    });
    const newer = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "p again",
      alignKey: "P",
      retired: true,
    });

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("a")),
      fakeCtx(ctx.runtimeId),
    );

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: older, retired: true }),
      expect.objectContaining({ id: newer, retired: false }),
    ]);
  });
});

describe("commit artifact reconcile release under a superseded walk", () => {
  it("records a released sha after an older leased walk is superseded", async () => {
    const ctx = await seedWithWorkerBranch();
    const workerHead = sha("f");
    const rewritten = sha("9");
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: workerHead,
      message: "worker W",
      branch: WORKER_BRANCH,
      alignKey: "W",
    });
    const walkOf = (head: string, key: string, message: string): ListBranchCommitsResult => ({
      resolvedHead: head,
      commits: [{ sha: head, message, key }],
      known: [],
      baseless: false,
    });
    repliesByBranch.set(WORKER_BRANCH, walkOf(workerHead, "W", "worker W"));
    repliesByBranch.set(BRANCH, walkOf(workerHead, "W", "worker W"));
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(
        ctx.workerAgentId,
        ctx.workerIncarnation,
        workerHead,
        STREAM_EPOCH,
        WORKER_BRANCH,
      ),
      fakeCtx(ctx.runtimeId),
    );
    await runReconciles(ctx.db);
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, workerHead),
      fakeCtx(ctx.runtimeId),
    );
    const claimed = await claimEffects(ctx.db, {
      limit: 10,
      kinds: ["commit_artifact_reconcile"],
      now: await effectRetryClock(ctx.db, { kinds: ["commit_artifact_reconcile"] }),
    });
    const [older] = claimed;
    if (!older || claimed.length !== 1) throw new Error("expected the coordinator's walk");

    // While the coordinator's walk is out at the runtime: a fetch re-arms its
    // target and the newer walk settles clean, skipping W the worker holds.
    // Then the worker rewrites W into X and its walk releases W.
    beforeReply = async () => {
      const { rearmPartialCommitArtifactReconciles } =
        await import("@/server/task-state/effects/commit-artifact-reconcile");
      expect(await rearmPartialCommitArtifactReconciles(ctx.db, ctx.taskId)).toBe(1);
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      await addCommit(ctx.db, {
        ...ctx,
        agentId: ctx.workerAgentId,
        sha: rewritten,
        message: "worker X",
        branch: WORKER_BRANCH,
        alignKey: "X",
      });
      repliesByBranch.set(WORKER_BRANCH, walkOf(rewritten, "X", "worker X"));
      await handleRuntimeSignal(
        worktreeChanged(
          ctx.workerAgentId,
          ctx.workerIncarnation,
          rewritten,
          STREAM_EPOCH,
          WORKER_BRANCH,
        ),
        fakeCtx(ctx.runtimeId),
      );
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    };
    // The older walk applies nothing: a newer one for its target settled clean.
    await EFFECT_HANDLERS.commit_artifact_reconcile(older, { db: ctx.db });
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([]);

    // The release armed a fresh walk regardless, and it records W.
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(await liveTaskRows(ctx.db, ctx.taskId, workerHead)).toEqual([
      { agentId: ctx.coordinatorAgentId, branch: BRANCH },
    ]);
  });
});

describe("commit artifact reconcile arming", () => {
  it("arms on a moved head, and again when the branch returns to one it left", async () => {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    for (const head of [sha("1"), sha("2"), sha("1")]) {
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, head),
        fakeCtx(ctx.runtimeId),
      );
    }

    const armed = await effectRows(ctx.db, ctx.taskId);
    // A branch can return to a sha it left, so the target is keyed on the
    // observation, not on the head.
    expect(armed).toHaveLength(3);
    expect(new Set(armed.map((row) => row.originKey))).toHaveLength(3);
    expect(armed.filter((row) => row.target === `${BRANCH}@${sha("1")}`)).toHaveLength(2);
  });

  it("arms once at a standing head and re-arms only past a dead row", async () => {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const head = sha("1");
    for (let i = 0; i < 4; i += 1) {
      await handleRuntimeSignal(
        worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, head),
        fakeCtx(ctx.runtimeId),
      );
    }
    // The first observation has no predecessor and arms; the three that follow
    // find a live row for the same target and do not.
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(1);

    await ctx.db
      .update(taskEffects)
      .set({ state: "dead" })
      .where(eq(taskEffects.taskId, ctx.taskId));
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, head),
      fakeCtx(ctx.runtimeId),
    );
    // `dead` is deliberately not one of the states that suppress arming: a
    // buried row is exactly the case that needs another go.
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(2);
  });

  it("clears the withdrawn flag the moment the head returns, before any effect runs", async () => {
    const ctx = await seed();
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    await ctx.db
      .update(artifacts)
      .set({
        refData: sql`jsonb_set(${artifacts.refData}, '{rewriteRetired}', 'true'::jsonb, true)`,
      })
      .where(eq(artifacts.id, a));

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("a")),
      fakeCtx(ctx.runtimeId),
    );

    // No reconcile has run. The head IS that sha, so nothing needs asking.
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: a, retired: false }),
    ]);
  });

  it("counts no-progress retry when the runtime cannot serve the command", async () => {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );

    // Claim on the ready session, then lose it before dispatch.
    const [claimed] = await claimEffects(ctx.db, {
      kinds: ["commit_artifact_reconcile"],
      limit: 1,
      now: await effectRetryClock(ctx.db, { kinds: ["commit_artifact_reconcile"] }),
    });
    if (!claimed) throw new Error("Missing reconcile claim");
    resetRuntimeConnectionsForTests();
    expect(await EFFECT_HANDLERS.commit_artifact_reconcile(claimed, { db: ctx.db })).toEqual({
      outcome: "retry_scheduled",
    });
    const [deferred] = await effectRows(ctx.db, ctx.taskId);
    expect(deferred).toMatchObject({ state: "pending", attempts: 1 });
    expect(sentCommands).toHaveLength(0);

    // A runtime that answers and fails is a different thing, and it counts.
    await connectTestRuntime(ctx.db, ctx.runtimeId, {
      session: registerStubRuntimeSocket(ctx.runtimeId),
    });
    replyError = new Error("nope");
    await ctx.db
      .update(taskEffects)
      .set({ availableAt: new Date(Date.now() - 1000) })
      .where(eq(taskEffects.taskId, ctx.taskId));
    expect(await runReconciles(ctx.db)).toEqual(["retryable"]);
    const [attempted] = await effectRows(ctx.db, ctx.taskId);
    expect(attempted?.attempts).toBe(2);
  });
});

type ReconcileFixture = Awaited<ReturnType<typeof seed>>;

async function observeReconcileHead(ctx: ReconcileFixture, head: string) {
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  await handleRuntimeSignal(
    worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, head),
    fakeCtx(ctx.runtimeId),
  );
}

async function claimReconcile(db: TestDb, effectId?: string, now?: Date) {
  const [effect] = await claimEffects(db, {
    limit: 1,
    kinds: ["commit_artifact_reconcile"],
    ...(effectId && { effectIds: [effectId] }),
    now: now ?? (await effectRetryClock(db, { kinds: ["commit_artifact_reconcile"] })),
  });
  if (!effect) throw new Error("expected a branch walk");
  return effect;
}

const supersededNote = "superseded by a newer branch walk";

function replyAt(head: string): ListBranchCommitsResult {
  return {
    resolvedHead: head,
    commits: [{ sha: head, message: "first", key: "patch-a" }],
    known: [],
    baseless: false,
  };
}

describe("commit artifact reconcile ordering", () => {
  it("writes nothing when the reply describes a head the journal has moved past", async () => {
    const ctx = await seed();
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    await observeReconcileHead(ctx, sha("1"));
    reply = replyAt(sha("1"));
    beforeReply = () => observeReconcileHead(ctx, sha("2"));

    expect(await runReconciles(ctx.db)).toEqual(["retry_scheduled"]);
    expect(sentCommands).toEqual([expect.objectContaining({ type: "ListBranchCommits" })]);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: a, sha: sha("a") }),
    ]);
  });

  it("supersedes a previously leased walk on its next claim", async () => {
    const ctx = await seed();
    await observeReconcileHead(ctx, sha("1"));
    const older = await claimReconcile(ctx.db);
    await observeReconcileHead(ctx, sha("2"));

    const { deferEffectForContention } = await import("@/server/task-state/effects/lease");
    const deferred = await deferEffectForContention(ctx.db, older, { site: "test busy" });
    if (deferred.outcome !== "applied") throw new Error("expected the busy walk to re-arm");
    expect(deferred.effect.state).toBe("pending");

    const retried = await claimReconcile(ctx.db, older.id, deferred.effect.availableAt);
    expect(await EFFECT_HANDLERS.commit_artifact_reconcile(retried, { db: ctx.db })).toEqual({
      outcome: "completed_in_handler",
    });
    expect(sentCommands).toEqual([]);
    expect(await effectRows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: older.id, state: "succeeded", lastError: supersededNote }),
      expect.objectContaining({ target: `${BRANCH}@${sha("2")}`, state: "pending" }),
    ]);
  });

  it("sends one command for three queued walks without another head move", async () => {
    const ctx = await seed();
    for (const head of [sha("1"), sha("2"), sha("3")]) await observeReconcileHead(ctx, head);
    const queued = await effectRows(ctx.db, ctx.taskId);
    expect(queued).toHaveLength(3);
    expect(queued.every((row) => row.state === "pending")).toBe(true);
    reply = replyAt(sha("3"));

    expect(await runReconciles(ctx.db)).toEqual([
      "completed_in_handler",
      "completed_in_handler",
      "settled",
    ]);
    expect(sentCommands).toEqual([expect.objectContaining({ type: "ListBranchCommits" })]);
    expect(await effectRows(ctx.db, ctx.taskId)).toMatchObject([
      { state: "succeeded", lastError: supersededNote },
      { state: "succeeded", lastError: supersededNote },
      { state: "succeeded", lastError: null, target: `${BRANCH}@${sha("3")}` },
    ]);
  });

  it.each(["pending", "succeeded"] as const)(
    "prefers the current head even if the older head's %s walk sorts later",
    async (state) => {
      const ctx = await seed();
      await observeReconcileHead(ctx, sha("1"));
      await observeReconcileHead(ctx, sha("2"));
      const [old, current] = await effectRows(ctx.db, ctx.taskId);
      if (!old || !current) throw new Error("expected both walks");
      await ctx.db
        .update(taskEffects)
        .set({ createdAt: new Date("2099-01-01"), state })
        .where(eq(taskEffects.id, old.id));
      reply = replyAt(sha("2"));

      const claimed = await claimReconcile(ctx.db, current.id);
      expect(await EFFECT_HANDLERS.commit_artifact_reconcile(claimed, { db: ctx.db })).toEqual({
        outcome: "settled",
      });
      if (state === "pending")
        expect(await runReconciles(ctx.db)).toEqual(["completed_in_handler"]);
      expect(sentCommands).toEqual([expect.objectContaining({ type: "ListBranchCommits" })]);
      const rows = await effectRows(ctx.db, ctx.taskId);
      expect(rows.find(({ id }) => id === current.id)).toMatchObject({
        state: "succeeded",
        target: `${BRANCH}@${sha("2")}`,
        lastError: null,
      });
    },
  );

  it("does not retire a walk because a different non-current head finished", async () => {
    const ctx = await seed();
    await observeReconcileHead(ctx, sha("1"));
    await observeReconcileHead(ctx, sha("2"));
    const [older, newer] = await effectRows(ctx.db, ctx.taskId);
    if (!older || !newer) throw new Error("expected both walks");
    await ctx.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(eq(taskEffects.id, newer.id));
    await observeReconcileHead(ctx, sha("3"));
    const newest = (await effectRows(ctx.db, ctx.taskId)).at(-1);
    if (!newest) throw new Error("missing the current target");
    await ctx.db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, newest.id));
    reply = replyAt(sha("3"));

    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(sentCommands).toEqual([expect.objectContaining({ type: "ListBranchCommits" })]);
    expect((await effectRows(ctx.db, ctx.taskId))[0]).toMatchObject({
      id: older.id,
      state: "succeeded",
      lastError: null,
    });
  });

  it.each(["before head read", "before send", "before refresh"] as const)(
    "rechecks for a newer walk armed %s",
    async (stage) => {
      const ctx = await seed();
      await observeReconcileHead(ctx, sha("1"));
      if (stage === "before refresh")
        await ctx.db
          .update(taskEffects)
          .set({ payload: sql`${taskEffects.payload} - 'pinned'` })
          .where(eq(taskEffects.taskId, ctx.taskId));
      const older = await claimReconcile(ctx.db);
      const armNewer = () => observeReconcileHead(ctx, sha("2"));
      if (stage === "before send") {
        beforeRepoDispatch = armNewer;
      } else {
        const original = ctx.db.transaction.bind(ctx.db);
        vi.spyOn(ctx.db, "transaction").mockImplementationOnce(async (fn, config) => {
          const value = await original(fn, config);
          // The early check has committed without finding a newer walk.
          expect(value).toBeNull();
          await armNewer();
          return value;
        });
      }
      reply = replyAt(sha("2"));
      expect(await EFFECT_HANDLERS.commit_artifact_reconcile(older, { db: ctx.db })).toEqual({
        outcome: "completed_in_handler",
      });
      expect(sentCommands).toEqual([]);
      expect(await effectRows(ctx.db, ctx.taskId)).toMatchObject([
        { id: older.id, state: "succeeded", lastError: supersededNote },
        { state: "pending", target: `${BRANCH}@${sha("2")}` },
      ]);
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      expect(sentCommands).toEqual([expect.objectContaining({ type: "ListBranchCommits" })]);
    },
  );
});

describe("commit artifact reconcile across a replaced runtime stream", () => {
  it("reads the reconnected runtime's head, whose sequence counter restarted", async () => {
    const ctx = await seed();
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    // The old stream got far into its counter before the connection died.
    nextStateSequence = 100;
    await setRuntimeStateStream(ctx.db, ctx.runtimeId, { sequence: 100 });
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );

    const secondEpoch = "00000000-0000-4000-8000-000000000999";
    await replaceStreamEpoch(ctx.db, ctx.runtimeId, secondEpoch);
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2"), secondEpoch),
      fakeCtx(ctx.runtimeId),
    );
    // Same head again. The previous observation IS this head, so nothing new
    // is armed — unless the journal read still thinks the branch sits at the
    // first epoch's sha.
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2"), secondEpoch),
      fakeCtx(ctx.runtimeId),
    );
    expect((await effectRows(ctx.db, ctx.taskId)).map((row) => row.target)).toEqual([
      `${BRANCH}@${sha("1")}`,
      `${BRANCH}@${sha("2")}`,
    ]);

    reply = {
      resolvedHead: sha("2"),
      commits: [{ sha: sha("2"), message: "first", key: "patch-a" }],
      known: [],
      baseless: false,
    };
    expect(await runReconciles(ctx.db)).toEqual(["completed_in_handler", "settled"]);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: a, sha: sha("2"), retired: false }),
    ]);
  });

  it("ignores an obsolete head even when it is the newest journal row", async () => {
    const ctx = await seed();
    const { latestJournaledBranchHead } =
      await import("@/server/task-state/effects/commit-artifact-reconcile");
    const base = Date.now();
    await ctx.db.insert(events).values([
      {
        id: ulid(),
        taskId: ctx.taskId,
        agentId: ctx.coordinatorAgentId,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: { assignedBranch: BRANCH, assignedBranchHead: sha("1") },
        createdAt: new Date(base),
      },
      {
        id: ulid(),
        taskId: ctx.taskId,
        agentId: ctx.coordinatorAgentId,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          assignedBranch: BRANCH,
          assignedBranchHead: sha("2"),
          streamEpoch: STREAM_EPOCH,
          stateSequence: 1,
        },
        createdAt: new Date(base + 1000),
      },
      {
        id: ulid(),
        taskId: ctx.taskId,
        agentId: ctx.coordinatorAgentId,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          assignedBranch: BRANCH,
          assignedBranchHead: sha("3"),
          streamObsoleteReason: "stale_incarnation",
        },
        createdAt: new Date(base + 2000),
      },
    ] as never);
    expect(
      await latestJournaledBranchHead(ctx.db, {
        taskId: ctx.taskId,
        agentId: ctx.coordinatorAgentId,
        branch: BRANCH,
      }),
    ).toBe(sha("2"));
  });
});

describe("commit artifact reconcile without a base ref", () => {
  it("re-points matched rows and withdraws nothing", async () => {
    const ctx = await seed();
    const a = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const b = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "second",
      alignKey: "patch-b",
    });
    reply = {
      resolvedHead: sha("2"),
      commits: [
        { sha: sha("1"), message: "first", key: "patch-a" },
        { sha: sha("2"), message: "second", key: "patch-b" },
      ],
      known: [],
      baseless: true,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: a, sha: sha("1"), retired: false }),
      expect.objectContaining({ id: b, sha: sha("2"), retired: false }),
    ]);
  });

  it("settles with a note when the window did not reach every row, and does not retry", async () => {
    const ctx = await seed();
    const old = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "too old for the window",
      alignKey: "patch-a",
    });
    const b = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "second",
      alignKey: "patch-b",
    });
    reply = {
      resolvedHead: sha("2"),
      commits: [{ sha: sha("2"), message: "second", key: "patch-b" }],
      known: [],
      baseless: true,
    };

    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    // The same head and rows give the same baseless answer, so a retry
    // would only repeat it.
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    const [settled] = await effectRows(ctx.db, ctx.taskId);
    expect(settled).toMatchObject({ state: "succeeded", attempts: 1 });
    expect(settled?.lastError).toContain("1 artifact(s) stayed unpaired");

    const after = await rows(ctx.db, ctx.taskId);
    // What it COULD repair is repaired; what it could not is left alone, not
    // withdrawn.
    expect(after.find((row) => row.id === b)).toMatchObject({ sha: sha("2"), retired: false });
    expect(after.find((row) => row.id === old)).toMatchObject({ sha: sha("a"), retired: false });

    // A later observation at the same head arms nothing.
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(1);
  });
});

describe("commit artifact reconcile base resolution", () => {
  async function seedWithCommit() {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    reply = {
      resolvedHead: sha("1"),
      commits: [{ sha: sha("1"), message: "first", key: "patch-a" }],
      known: [],
      baseless: false,
    };
    return ctx;
  }

  function sentBases() {
    return sentCommands
      .filter((command) => command.type === "ListBranchCommits")
      .map((command) => (command as { baseBranch?: string }).baseBranch ?? null);
  }

  it("does not infer a base at reconcile time when the persisted pin is incomplete", async () => {
    const ctx = await seedWithCommit();
    await ctx.db.update(tasks).set({ baseBranch: null }).where(eq(tasks.id, ctx.taskId));
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    const [armed] = await ctx.db
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(eq(taskEffects.taskId, ctx.taskId));
    expect(armed).toBeUndefined();

    expect(await runReconciles(ctx.db)).toEqual([]);
    expect(sentBases()).toEqual([]);
  });

  it("walks a row armed with a null base against the task's current base", async () => {
    const ctx = await seedWithCommit();
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    await ctx.db
      .update(taskEffects)
      .set({ payload: sql`jsonb_set(${taskEffects.payload}, '{baseBranch}', 'null'::jsonb)` })
      .where(eq(taskEffects.taskId, ctx.taskId));
    await ctx.db.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, ctx.taskId));

    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(sentBases()).toEqual(["release"]);
  });

  it("writes nothing when the base is amended mid-walk with the head unchanged", async () => {
    const ctx = await seedWithCommit();
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    // A goal's base amended while the main-based listing is in flight.
    beforeReply = async () => {
      await ctx.db.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, ctx.taskId));
    };

    expect(await runReconciles(ctx.db)).toEqual(["retry_scheduled"]);
    const [pending] = await effectRows(ctx.db, ctx.taskId);
    expect(pending).toMatchObject({ state: "pending", attempts: 1 });
    expect(pending?.lastError).toContain("the base changed");
    const [retry] = await ctx.db
      .select({ notice: taskEffects.failureNotice })
      .from(taskEffects)
      .where(eq(taskEffects.taskId, ctx.taskId));
    expect(retry?.notice).toBeNull();
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ sha: sha("a"), retired: false }),
    ]);

    await ctx.db
      .update(taskEffects)
      .set({ availableAt: new Date(Date.now() - 1000) })
      .where(eq(taskEffects.taskId, ctx.taskId));
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(sentBases()).toEqual(["main", "release"]);
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ sha: sha("1"), retired: false }),
    ]);
  });
});

describe("commit artifact reconcile for a deliberately stopped agent", () => {
  /** Arm one reconcile while the coordinator is live, the only way one arms. */
  async function armed() {
    const ctx = await seed();
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    reply = {
      resolvedHead: sha("1"),
      commits: [{ sha: sha("1"), message: "first", key: "patch-a" }],
      known: [],
      baseless: false,
    };
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("1")),
      fakeCtx(ctx.runtimeId),
    );
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(1);
    return ctx;
  }

  it.each(["fence_proof", "preparation"] as const)(
    "preserves retry accounting before any send (%s)",
    async (mode) => {
      const ctx = await armed();
      await ctx.db
        .update(taskEffects)
        .set({ attempts: 2, retryAttempts: 1, retryFirstFailedAt: new Date(Date.now() - 1000) })
        .where(eq(taskEffects.taskId, ctx.taskId));
      const [before] = await ctx.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, ctx.taskId));
      if (!before) throw new Error("reconcile missing");
      const [claimed] = await claimEffects(ctx.db, {
        limit: 1,
        kinds: ["commit_artifact_reconcile"],
        now: await effectRetryClock(ctx.db, { kinds: ["commit_artifact_reconcile"] }),
      });
      if (!claimed) throw new Error("claim missing");
      const site =
        mode === "fence_proof"
          ? "runtime authority test gate"
          : "commit reconciliation preparation";
      if (mode === "fence_proof")
        beforeRepoDispatch = () => Promise.reject(new UnsentDispatchContentionError(site, "55P03"));
      else
        vi.spyOn(ctx.db, "select").mockImplementationOnce(() => {
          throw Object.assign(new Error("busy"), { code: "55P03" });
        });
      const outcome = await EFFECT_HANDLERS.commit_artifact_reconcile(claimed, { db: ctx.db });
      expect(outcome).toEqual({ outcome: "contention_waiting", site });
      const counts = await runEffectSweep(ctx.db, {
        claimedEffects: [claimed],
        handlers: { ...EFFECT_HANDLERS, commit_artifact_reconcile: () => Promise.resolve(outcome) },
      });
      expect(counts.failed).toBe(0);
      expect(sentCommands).toHaveLength(0);
      const [after] = await ctx.db.select().from(taskEffects).where(eq(taskEffects.id, before.id));
      expect(after).toMatchObject({
        state: "pending",
        attempts: before.attempts,
        retryAttempts: before.retryAttempts,
        retryFirstFailedAt: before.retryFirstFailedAt,
        retryNotBefore: before.retryNotBefore,
      });
    },
  );

  it("keeps a post-dispatch SQLSTATE failure on the charged retry path", async () => {
    const ctx = await armed();
    replyError = Object.assign(new Error("busy after dispatch"), { code: "55P03" });
    const counts = await runEffectSweep(ctx.db, { kinds: ["commit_artifact_reconcile"] });
    expect(counts.failed).toBe(1);
    expect(sentCommands).toHaveLength(1);
    const [after] = await ctx.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, ctx.taskId));
    expect(after).toMatchObject({ state: "pending", attempts: 1, retryAttempts: 1 });
    expect(after?.retryFirstFailedAt).toBeInstanceOf(Date);
  });

  it("refuses an armed walk without the agent's execution evidence", async () => {
    const ctx = await armed();
    const before = await rows(ctx.db, ctx.taskId);
    await ctx.db
      .update(agents)
      .set({ executionRepo: null })
      .where(eq(agents.id, ctx.coordinatorAgentId));
    expect(await runReconciles(ctx.db)).toEqual(["failed"]);
    expect(sentCommands).toEqual([]);
    expect(await rows(ctx.db, ctx.taskId)).toEqual(before);
  });

  it("does not send an armed branch walk to a replacement repository at the same URL", async () => {
    const ctx = await armed();
    beforeRepoDispatch = async () => {
      await ctx.db
        .update(projectGitRemotes)
        .set({ forgeRepoId: "2" })
        .where(eq(projectGitRemotes.projectId, ctx.projectId));
    };
    expect(await runReconciles(ctx.db)).toEqual(["failed"]);
    expect(sentCommands).toEqual([]);
  });

  it.each(["dormancy_park", "idle_ttl"] as const)(
    "lists commits while the coordinator is parked with %s",
    async (stopReason) => {
      const ctx = await armed();
      await ctx.db.update(tasks).set({ runtimeId: ctx.runtimeId }).where(eq(tasks.id, ctx.taskId));
      await ctx.db
        .update(agents)
        .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason })
        .where(eq(agents.id, ctx.coordinatorAgentId));
      await runEffectSweep(ctx.db, { kinds: ["commit_artifact_reconcile"] });
      expect(sentCommands).toEqual([
        expect.objectContaining({ type: "ListBranchCommits", ...repository }),
      ]);
      expect(await effectRows(ctx.db, ctx.taskId)).toEqual([
        expect.objectContaining({ state: "succeeded" }),
      ]);
    },
  );

  it.each(["before_resolution", "before_dispatch"] as const)(
    "defers without sending when offboarding retires a Dedicated runtime %s",
    async (offboarding) => {
      const ctx = await armed();
      await ctx.db.update(tasks).set({ runtimeId: ctx.runtimeId }).where(eq(tasks.id, ctx.taskId));
      await ctx.db
        .update(runtimes)
        .set({ accountId: ctx.accountId, assigneeUserId: ctx.userId })
        .where(eq(runtimes.id, ctx.runtimeId));
      const offboard = async () => {
        await offboardRuntimeAssignee(ctx.db, ctx);
      };
      if (offboarding === "before_resolution") await offboard();
      else beforeRepoDispatch = offboard;
      await runEffectSweep(ctx.db, { kinds: ["commit_artifact_reconcile"] });
      expect(sentCommands).toHaveLength(0);
      expect(await effectRows(ctx.db, ctx.taskId)).toEqual([
        expect.objectContaining({ state: "pending", attempts: 1 }),
      ]);
    },
  );
});

describe("commit artifact reconcile after a base change at a standing head", () => {
  async function seedWithTwoCommits() {
    const ctx = await seed();
    const old = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("a"),
      message: "first",
      alignKey: "patch-a",
    });
    const b = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("b"),
      message: "second",
      alignKey: "patch-b",
    });
    return { ...ctx, old, b };
  }

  const fullReply: ListBranchCommitsResult = {
    resolvedHead: sha("2"),
    commits: [
      { sha: sha("1"), message: "first", key: "patch-a" },
      { sha: sha("2"), message: "second", key: "patch-b" },
    ],
    known: [],
    baseless: false,
  };
  const baselessReply: ListBranchCommitsResult = {
    resolvedHead: sha("2"),
    commits: [{ sha: sha("2"), message: "second", key: "patch-b" }],
    known: [],
    baseless: true,
  };

  async function observeHead(ctx: Awaited<ReturnType<typeof seed>>) {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(ctx.coordinatorAgentId, ctx.incarnation, sha("2")),
      fakeCtx(ctx.runtimeId),
    );
  }

  async function amendPinnedBase(ctx: Awaited<ReturnType<typeof seed>>) {
    const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
    const mint = vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockResolvedValue({
      token: "fixture-fetch-token",
      expiresAt: new Date(Date.now() + 3_600_000),
      permissions: { contents: "read", metadata: "read" },
      repositoryIds: [2],
      repositorySelection: "selected",
    });
    try {
      await gitCaller(ctx).amendGoalBase({
        projectId: ctx.projectId,
        taskId: ctx.taskId,
        baseBranch: "release",
      });
    } finally {
      mint.mockRestore();
    }
  }
  async function pinSecondRepository(ctx: Awaited<ReturnType<typeof seed>>) {
    const { insertProjectRemote } = await import("@/server/git/project-remotes");
    const second = await ctx.db.transaction(async (tx) => {
      const owner = {
        accountId: ctx.accountId,
        projectId: ctx.projectId,
        origin: "https://github.com",
        gitProvider: "github",
        state: "attached",
        defaultBranch: "main",
      } as const;
      return insertProjectRemote(tx, {
        ...owner,
        name: "second",
        repoUrl: "https://github.com/o/second",
        forgeRepoId: "2",
      });
    });
    const checkout = {
      repoUrl: second.repoUrl,
      verifiedOwner: { ...repository.verifiedOwner, repositoryId: "2" },
    };
    await ctx.db
      .update(tasks)
      .set({
        remoteId: second.id,
        deliveryCode: "required",
        runtimeId: ctx.runtimeId,
      })
      .where(eq(tasks.id, ctx.taskId));
    await ctx.db
      .update(agents)
      .set({
        executionRepo: {
          ...checkout,
          kind: "git",
          projectId: ctx.projectId,
          effectiveRepoUrl: checkout.repoUrl,
          gitProvider: "github",
          defaultBranch: "main",
          readOnly: false,
        },
      })
      .where(inArray(agents.id, [ctx.coordinatorAgentId, ctx.workerAgentId]));
    const appId = ulid();
    const checkedAt = new Date().toISOString();
    await ctx.db.insert(accountIntegrations).values({
      id: appId,
      accountId: ctx.accountId,
      provider: "github_app",
      externalId: "42",
      displayName: "Second repository App",
      accessMode: "all_projects",
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: checkedAt,
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: { contents: "write", workflows: "write", metadata: "read" },
          checkedAt,
        },
      },
      coverage: [{ repoId: "2", fullName: "o/second", key: "o/second" }],
    });
    return { checkout, credentialKey: `app:${appId}` };
  }

  async function blockReconcile(
    ctx: Awaited<ReturnType<typeof seed>>,
    repoId: "1" | "2",
    credentialKey: string,
  ) {
    await ctx.db.insert(externalFailureCauses).values({
      id: ulid(),
      accountId: ctx.accountId,
      system: "git",
      scopeKey: `repo:github:github.com:${repoId}`,
      workKind: "commit_artifact_reconcile:ListBranchCommits",
      credentialKey,
      blockedAt: new Date(),
      disposition: "access",
    });
  }

  it("reconciles an amended stable head only on the task's pinned repository", async () => {
    const ctx = await seedWithTwoCommits();
    const { checkout, credentialKey } = await pinSecondRepository(ctx);
    await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal" });
    await blockReconcile(ctx, "1", credentialKey);

    await observeHead(ctx);
    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    await amendPinnedBase(ctx);
    expect(checkAmendBranch).toHaveBeenCalledWith(ctx.db, expect.objectContaining(checkout), {
      branch: "release",
    });
    expect(fetchAmend).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({ runtimeId: ctx.runtimeId }),
      expect.objectContaining({ repository: checkout, branch: "release" }),
      expect.any(Object),
    );
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(sentCommands.filter(({ type }) => type === "ListBranchCommits")).toMatchObject([
      { ...checkout, baseBranch: "main" },
      { ...checkout, baseBranch: "release" },
    ]);
  });

  it("blocks the pinned walk on its own credential's denial", async () => {
    const ctx = await seedWithTwoCommits();
    const { credentialKey } = await pinSecondRepository(ctx);
    await observeHead(ctx);
    await blockReconcile(ctx, "2", credentialKey);
    await runEffectSweep(ctx.db, { kinds: ["commit_artifact_reconcile"] });
    expect(sentCommands).toEqual([]);
    expect(await effectRows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ state: "dead" }),
    ]);
  });

  it.each(["execution generation", "saved base"] as const)(
    "does not apply a pinned reply after the %s changes",
    async (changed) => {
      const ctx = await seedWithTwoCommits();
      await pinSecondRepository(ctx);
      await observeHead(ctx);
      reply = fullReply;
      beforeReply = async () => {
        if (changed === "execution generation") {
          await ctx.db
            .update(agents)
            .set({ executionGeneration: sql`${agents.executionGeneration} + 1` })
            .where(eq(agents.id, ctx.coordinatorAgentId));
        } else {
          await ctx.db.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, ctx.taskId));
        }
      };
      expect(await runReconciles(ctx.db)).toEqual(["retry_scheduled"]);
      expect(await rows(ctx.db, ctx.taskId)).toEqual([
        expect.objectContaining({ sha: sha("a"), retired: false }),
        expect.objectContaining({ sha: sha("b"), retired: false }),
      ]);
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      expect(sentBases()).toEqual(["main", changed === "saved base" ? "release" : "main"]);
    },
  );

  /** Arm at the head and settle on a baseless walk that leaves `old` unpaired. */
  async function settlePartial(ctx: Awaited<ReturnType<typeof seed>>) {
    await observeHead(ctx);
    reply = baselessReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    const [partial] = await effectRows(ctx.db, ctx.taskId);
    expect(partial).toMatchObject({ state: "succeeded" });
    expect(partial?.lastError).toContain("stayed unpaired");
  }

  async function fetchTarget(ctx: Awaited<ReturnType<typeof seed>>) {
    const { resolveRepoRuntimeTarget } = await import("@/server/engine/repo-runtime");
    const [task] = await ctx.db.select().from(tasks).where(eq(tasks.id, ctx.taskId)).limit(1);
    const [agent] = await ctx.db
      .select()
      .from(agents)
      .where(eq(agents.id, ctx.coordinatorAgentId))
      .limit(1);
    if (!task || !agent) throw new Error("seed rows missing");
    const resolution = await resolveRepoRuntimeTarget(ctx.db, task, agent);
    if (resolution.outcome !== "available") throw new Error(resolution.reason);
    const selected = await readTaskExecutionRepository(ctx.db, task);
    if (selected.kind !== "pinned") throw new Error("Missing exact fixture repository");
    const credential = await prepareExecutionFetchCredential(ctx.db, selected);
    return { task, agent, target: resolution.target, selected, credential };
  }

  async function fetch(ctx: Awaited<ReturnType<typeof seed>>) {
    const { sendPinnedTaskFetchRepo } = await import("@/server/engine/repo-fetch");
    const { target, selected, credential } = await fetchTarget(ctx);
    await sendPinnedTaskFetchRepo(
      ctx.db,
      target,
      {
        agentId: String(ctx.coordinatorAgentId),
        repository,
        selected,
        credential,
      },
      {},
    );
  }

  function gitCaller(ctx: Awaited<ReturnType<typeof seed>>) {
    mockAmendExternalIo = true;
    return taskRouter.createCaller({
      db: ctx.db,
      session: {
        session: {
          id: "sess-test",
          userId: ctx.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: ctx.accountId,
        },
        user: {
          id: ctx.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    });
  }

  function sentBases() {
    return sentCommands
      .filter((command) => command.type === "ListBranchCommits")
      .map((command) => (command as { baseBranch?: string }).baseBranch ?? null);
  }

  async function payloads(db: TestDb, taskId: string) {
    const found = await db
      .select({ payload: taskEffects.payload })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, taskId),
          eq(taskEffects.effectKind, "commit_artifact_reconcile"),
        ),
      )
      .orderBy(taskEffects.createdAt, taskEffects.id);
    return found.map((row) => row.payload as { baseBranch: string | null });
  }

  it("walks once against an amended goal base when the head did not move", async () => {
    const ctx = await seedWithTwoCommits();
    await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal" });
    await observeHead(ctx);
    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    await gitCaller(ctx).amendGoalBase({
      projectId: ctx.projectId,
      taskId: ctx.taskId,
      baseBranch: "release",
    });
    const armed = await effectRows(ctx.db, ctx.taskId);
    expect(armed).toHaveLength(2);
    expect(armed[1]).toMatchObject({ state: "pending", target: `${BRANCH}@${sha("2")}` });
    expect((await payloads(ctx.db, ctx.taskId))[1]).toMatchObject({ baseBranch: "release" });

    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    expect(sentBases()).toEqual(["main", "release"]);

    // An ordinary observation at the same head still arms nothing.
    await observeHead(ctx);
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(2);
  });

  it("repairs a worker's partial stable-head walk as part of a pinned goal amendment", async () => {
    const ctx = await seedWithWorkerBranch();
    await pinSecondRepository(ctx);
    await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal" });
    await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.coordinatorAgentId,
      sha: sha("1"),
      message: "first",
      alignKey: "patch-a",
    });
    const workerOld = await addCommit(ctx.db, {
      ...ctx,
      agentId: ctx.workerAgentId,
      sha: sha("e"),
      message: "first worker commit",
      branch: WORKER_BRANCH,
      alignKey: "worker-patch",
    });
    const workerHead = sha("f");
    const workerWalk: ListBranchCommitsResult = {
      resolvedHead: workerHead,
      commits: [
        { sha: sha("e"), message: "first worker commit", key: "worker-patch" },
        { sha: workerHead, message: "second worker commit", key: "worker-second-patch" },
      ],
      known: [],
      baseless: false,
    };
    const coordinatorTarget = `${BRANCH}@${sha("2")}`;
    const workerTarget = `${WORKER_BRANCH}@${workerHead}`;
    reply = baselessReply;
    await observeHead(ctx);
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    await handleRuntimeSignal(
      worktreeChanged(
        ctx.workerAgentId,
        ctx.workerIncarnation,
        workerHead,
        STREAM_EPOCH,
        WORKER_BRANCH,
      ),
      fakeCtx(ctx.runtimeId),
    );
    repliesByBranch.set(WORKER_BRANCH, {
      ...workerWalk,
      commits: workerWalk.commits.slice(1),
      baseless: true,
    });
    expect(await runReconciles(ctx.db)).toEqual(["settled", "settled"]);
    const initial = await effectRows(ctx.db, ctx.taskId);
    expect(initial.find(({ target }) => target === coordinatorTarget)?.lastError).toContain(
      "stayed unpaired",
    );
    expect(initial.find(({ target }) => target === workerTarget)?.lastError).toContain(
      "stayed unpaired",
    );

    await amendPinnedBase(ctx);
    const armed = await effectRows(ctx.db, ctx.taskId);
    expect(
      armed
        .filter(({ state }) => state === "pending")
        .map(({ target }) => target)
        .sort(),
    ).toEqual([coordinatorTarget, workerTarget].sort());

    reply = fullReply;
    repliesByBranch.set(WORKER_BRANCH, workerWalk);
    expect(await runReconciles(ctx.db)).toEqual(["settled", "settled"]);
    const settled = await effectRows(ctx.db, ctx.taskId);
    expect(settled).toHaveLength(4);
    expect(settled).toContainEqual(
      expect.objectContaining({ target: workerTarget, state: "succeeded", lastError: null }),
    );
    expect(await rows(ctx.db, ctx.taskId, WORKER_BRANCH)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: workerOld, sha: sha("e"), retired: false }),
        expect.objectContaining({ sha: workerHead, retired: false }),
      ]),
    );
    expect(sentBases()).toEqual(["main", "main", "release", "release"]);
  });

  it.each(["gitRebase", "gitMerge"] as const)(
    "repairs a partial stable head in %s even if publication is interrupted after commit",
    async (operation) => {
      const ctx = await seedWithTwoCommits();
      await settlePartial(ctx);
      const caller = gitCaller(ctx);
      const requestId = crypto.randomUUID();
      const request = { projectId: ctx.projectId, taskId: ctx.taskId, requestId };
      const eventModule = await import("@/server/engine/events");
      const publish = vi
        .spyOn(eventModule, "publishInsertedTaskEvent")
        .mockRejectedValueOnce(new Error("publication interrupted"));
      try {
        await expect(caller[operation](request)).rejects.toThrow("publication interrupted");
        const armed = await effectRows(ctx.db, ctx.taskId);
        expect(armed).toHaveLength(2);
        expect(armed[1]).toMatchObject({ state: "pending", target: `${BRANCH}@${sha("2")}` });

        await expect(caller[operation](request)).resolves.toMatchObject({ baseBranch: "main" });
        expect(publish).toHaveBeenCalledTimes(1);
        expect(fetchAmend).toHaveBeenCalledTimes(1);
        const key = `git-sync:${ctx.taskId}:${requestId}`;
        expect(await ctx.db.select().from(events).where(eq(events.dedupeKey, key))).toHaveLength(1);
        expect(
          await ctx.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.notificationId, key)),
        ).toHaveLength(1);
        expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(2);

        reply = fullReply;
        expect(await runReconciles(ctx.db)).toEqual(["settled"]);
        const settled = await effectRows(ctx.db, ctx.taskId);
        expect(settled[1]).toMatchObject({ state: "succeeded", lastError: null });
        expect((await rows(ctx.db, ctx.taskId)).find(({ id }) => id === ctx.old)).toMatchObject({
          sha: sha("1"),
          retired: false,
        });
      } finally {
        publish.mockRestore();
      }
    },
  );

  it("arms nothing on an amend while a reconcile for the head is pending", async () => {
    const ctx = await seedWithTwoCommits();
    await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal" });
    await observeHead(ctx);

    await gitCaller(ctx).amendGoalBase({
      projectId: ctx.projectId,
      taskId: ctx.taskId,
      baseBranch: "release",
    });
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(1);

    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    // The pending row reads the base when it runs.
    expect(sentBases()).toEqual(["release"]);
  });

  it.each([false, true])(
    "can amend a stable head behind an older leased walk (old walk retired first=%s)",
    async (retireOld) => {
      const ctx = await seedWithTwoCommits();
      await updateTaskPolicy(ctx.db, ctx.taskId, { kind: "goal" });
      await observeHead(ctx);
      const older = await claimReconcile(ctx.db);
      await fetch(ctx);
      reply = fullReply;
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      expect(sentBases()).toEqual(["main"]);
      if (retireOld) {
        expect(await EFFECT_HANDLERS.commit_artifact_reconcile(older, { db: ctx.db })).toEqual({
          outcome: "completed_in_handler",
        });
        expect(sentBases()).toEqual(["main"]);
      }

      await gitCaller(ctx).amendGoalBase({
        projectId: ctx.projectId,
        taskId: ctx.taskId,
        baseBranch: "release",
      });
      const armed = await effectRows(ctx.db, ctx.taskId);
      expect(armed).toHaveLength(3);
      expect(armed[2]).toMatchObject({ state: "pending", target: older.target });
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      expect(sentBases()).toEqual(["main", "release"]);
    },
  );

  it("re-arms the unmoved head when its newest walk died beside a retired one", async () => {
    const ctx = await seedWithTwoCommits();
    await observeHead(ctx);
    const older = await claimReconcile(ctx.db);
    await fetch(ctx);
    expect(await EFFECT_HANDLERS.commit_artifact_reconcile(older, { db: ctx.db })).toEqual({
      outcome: "completed_in_handler",
    });
    const [retired, newest] = await effectRows(ctx.db, ctx.taskId);
    expect(retired).toMatchObject({ state: "succeeded", lastError: supersededNote });
    if (!newest) throw new Error("expected the newer walk");
    await ctx.db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, newest.id));

    await observeHead(ctx);
    expect(await effectRows(ctx.db, ctx.taskId)).toMatchObject([
      { state: "succeeded", lastError: supersededNote },
      { state: "dead" },
      { state: "pending", target: older.target },
    ]);
    expect(sentBases()).toEqual([]);
  });

  it("re-runs a partial settle after a fetch, once, and settles it clean", async () => {
    const ctx = await seedWithTwoCommits();
    await settlePartial(ctx);

    await fetch(ctx);
    await fetch(ctx);
    const armed = await effectRows(ctx.db, ctx.taskId);
    // The second fetch finds the re-run pending and stacks nothing.
    expect(armed).toHaveLength(2);
    expect(armed[1]).toMatchObject({ state: "pending", target: `${BRANCH}@${sha("2")}` });

    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    const [, rerun] = await effectRows(ctx.db, ctx.taskId);
    expect(rerun).toMatchObject({ state: "succeeded", lastError: null });
    expect(await rows(ctx.db, ctx.taskId)).toEqual([
      expect.objectContaining({ id: ctx.old, sha: sha("1"), retired: false }),
      expect.objectContaining({ id: ctx.b, sha: sha("2"), retired: false }),
    ]);
  });

  it("arms nothing on a fetch when the head's reconcile settled clean", async () => {
    const ctx = await seedWithTwoCommits();
    await observeHead(ctx);
    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    await fetch(ctx);
    expect(await effectRows(ctx.db, ctx.taskId)).toHaveLength(1);
  });

  it("re-arms when the restoring fetch lands while a baseless walk is leased", async () => {
    const ctx = await seedWithTwoCommits();
    await observeHead(ctx);
    reply = baselessReply;
    // The walk went out before the base came back; the fetch completes while
    // its reply is still on the way.
    beforeReply = () => fetch(ctx);
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);

    const [late, rerun] = await effectRows(ctx.db, ctx.taskId);
    expect(late?.lastError).toContain("stayed unpaired");
    expect(rerun).toMatchObject({ state: "pending" });

    reply = fullReply;
    expect(await runReconciles(ctx.db)).toEqual(["settled"]);
    const after = await effectRows(ctx.db, ctx.taskId);
    expect(after).toHaveLength(2);
    expect(after[1]).toMatchObject({ state: "succeeded", lastError: null });
  });

  describe("an older baseless reply and the post-fetch re-run, in either order", () => {
    // The base absorbed A. The older walk ran without the base and still
    // lists it; the re-run walks the restored base and does not.
    const olderBaseless: ListBranchCommitsResult = { ...fullReply, baseless: true };
    const restoredBase: ListBranchCommitsResult = {
      ...fullReply,
      commits: fullReply.commits.slice(1),
      baseless: false,
    };

    it("discards the older reply when the re-run applied first", async () => {
      const ctx = await seedWithTwoCommits();
      await observeHead(ctx);
      reply = olderBaseless;
      beforeReply = async () => {
        await fetch(ctx);
        reply = restoredBase;
        expect(await runReconciles(ctx.db)).toEqual(["settled"]);
        reply = olderBaseless;
      };
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);

      const effects = await effectRows(ctx.db, ctx.taskId);
      expect(effects).toHaveLength(2);
      expect(effects[1]).toMatchObject({ state: "succeeded", lastError: null });
      expect(effects[0]).toMatchObject({ state: "succeeded" });
      expect((await rows(ctx.db, ctx.taskId)).find((row) => row.id === ctx.old)).toMatchObject({
        retired: true,
      });
    });

    it("lets the re-run overwrite the older reply when it applies last", async () => {
      const ctx = await seedWithTwoCommits();
      await observeHead(ctx);
      reply = olderBaseless;
      beforeReply = () => fetch(ctx);
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      expect((await rows(ctx.db, ctx.taskId)).find((row) => row.id === ctx.old)).toMatchObject({
        retired: false,
      });

      reply = restoredBase;
      expect(await runReconciles(ctx.db)).toEqual(["settled"]);
      const effects = await effectRows(ctx.db, ctx.taskId);
      expect(effects).toHaveLength(2);
      expect(effects[1]).toMatchObject({ state: "succeeded", lastError: null });
      expect((await rows(ctx.db, ctx.taskId)).find((row) => row.id === ctx.old)).toMatchObject({
        retired: true,
      });
    });
  });

  it("leaves a partial settle unchanged until the lineage owner commits evidence", async () => {
    const ctx = await seedWithTwoCommits();
    await settlePartial(ctx);
    const { inspectRepositoryMergeLineage } =
      await import("@/server/engine/results/repository-evidence");
    const { task, agent, selected, credential } = await fetchTarget(ctx);
    const connection = await import("@/server/runtime/connection");
    vi.spyOn(connection, "runtimeHasCapability").mockImplementation(
      (_id, capability) => capability === "pinned-lineage-v1",
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The runtime has no lineage verdict. Fetch alone must not release the pinned owner.
    await expect(
      inspectRepositoryMergeLineage({
        db: ctx.db,
        task,
        agent,
        agentId: ctx.coordinatorAgentId,
        repository,
        selected,
        credential,
        lockOwners: () => Promise.resolve(),
        submittedSha: sha("2"),
        acceptedHeadSha: sha("2"),
        mergeSha: sha("3"),
        context: {
          projectId: ctx.projectId,
          taskId: ctx.taskId,
          attemptId: "attempt",
          provider: "github",
          prNumber: 1,
        },
      }),
    ).rejects.toThrow();
    expect(sentCommands.map((command) => command.type)).toContain("FetchRepo");
    const armed = await effectRows(ctx.db, ctx.taskId);
    expect(armed).toHaveLength(1);
    expect(armed[0]).toMatchObject({ state: "succeeded" });
  });
});

describe("commit artifact reconcile knownShas", () => {
  const hex = (n: number) => n.toString(16).padStart(40, "0");
  const row = (n: number, keyed: boolean, upper = false) => ({
    refData: {
      sha: upper ? hex(n).toUpperCase() : hex(n),
      branch: "b",
      message: `m${String(n)}`,
      ...(keyed ? { alignKey: `patch-${String(n)}` } : {}),
    },
  });

  it("sends each sha once, in creation order, while under the cap", async () => {
    const { reconcileKnownShas } =
      await import("@/server/task-state/effects/commit-artifact-reconcile");
    expect(
      reconcileKnownShas([
        row(1, true),
        row(2, false),
        row(1, true, true),
        { refData: { not: "a commit" } },
      ]),
    ).toEqual([hex(1), hex(2)]);
  });

  it("caps at the command limit, keeping keyless shas first and then the oldest", async () => {
    const { reconcileKnownShas } =
      await import("@/server/task-state/effects/commit-artifact-reconcile");
    const { MAX_BRANCH_COMMITS } = await import("@/server/runtime/protocol");
    const rows = Array.from({ length: MAX_BRANCH_COMMITS + 500 }, (_, i) =>
      row(i + 1, i + 1 !== MAX_BRANCH_COMMITS + 400),
    );
    // A duplicate sha only counts once against the cap.
    rows.push(row(1, true));
    const sent = reconcileKnownShas(rows);
    expect(sent).toHaveLength(MAX_BRANCH_COMMITS);
    expect(new Set(sent).size).toBe(MAX_BRANCH_COMMITS);
    const keyless = hex(MAX_BRANCH_COMMITS + 400);
    expect(sent).toContain(keyless);
    expect(sent.slice(0, MAX_BRANCH_COMMITS - 1)).toEqual(
      Array.from({ length: MAX_BRANCH_COMMITS - 1 }, (_, i) => hex(i + 1)),
    );
    expect(sent[MAX_BRANCH_COMMITS - 1]).toBe(keyless);
  });
});

describe("commit artifact reconcile priorShas", () => {
  it("appends the sha a row leaves, keeps one copy, drops the one it returns to, and caps", async () => {
    const { nextPriorShas } = await import("@/server/task-state/effects/commit-artifact-reconcile");
    expect(nextPriorShas([], "a", "b")).toEqual(["a"]);
    expect(nextPriorShas(["a", "b"], "c", "b")).toEqual(["a", "c"]);
    expect(nextPriorShas(["a"], "b", "a")).toEqual(["b"]);
    const many = Array.from({ length: 25 }, (_, i) => `s${String(i)}`);
    const capped = nextPriorShas(many, "x", "y");
    expect(capped).toHaveLength(20);
    expect(capped.at(-1)).toBe("x");
  });
});
