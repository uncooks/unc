import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { RuntimeGitProvider } from "@/server/git/provider";
import { fixtureGitProbe, seedVerifiedGitTaskAgents } from "../helpers/verified-git-execution";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import {
  observeShortLockTimeout,
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { setTestDb } from "@/server/db/client";
import { testSignalContext } from "../helpers/runtime-signal";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import {
  BrowserPublications,
  browserPublications,
  installBrowserPublications,
} from "@/server/replica/browser";
import {
  currentPublicationBatch,
  publishInPublicationBatch,
} from "@/server/replica/publication-batch";
import { requestHardDeletion } from "@/server/engine/hard-deletion";
import { setGitPatAccess } from "@/server/git/pat-lifecycle";
import { dispatchSpawnFenced, executeSpawnWorker } from "@/server/engine/lifecycle";
import {
  settleAgentDataRemoval,
  wakeFailedAgentDataRemoval,
} from "@/server/engine/agent-data-removal-settlement";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { tryAutoRespawn } from "@/server/engine/lifecycle";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * One live spawn claim per agent generation, proven against real PostgreSQL.
 *
 * The claim is what owns a queued input until the agent is back, so two
 * deliveries racing for the same dead agent must not each get one: two owners
 * means two concurrent respawns of the same agent. PGlite cannot show this —
 * one backend behind one connection never blocks — so the fence
 * (`task_effects_live_agent_spawn_request_uidx`) is exercised here.
 */
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies narrow their opaque callback results */
import { and, eq, sql } from "drizzle-orm";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  projectGitRemotes,
  agentDataRemovals,
  forkSpawnAttempts,
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  taskStates,
  projects,
  events,
} from "@/server/db/schema";
import {
  armAgentSpawnRepairInTransaction,
  dispatchManualAgentSpawn,
  recoverAgentSpawn,
  settleRequestSpawnChildFailure,
} from "@/server/engine/spawn-repair";
import { agentSpawnRepairTarget } from "@/server/task-state/effects/agent-spawn-identity";
import { flushBackgroundWork } from "@/server/engine/background";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { dispatchPendingInputsForAgent, deliverOrQueueToAgent } from "@/server/engine/delivery";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { ulid } from "ulid";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { promptSnapshotFingerprint } from "@/lib/agent-rules";
import { classifyAgentAudience } from "@/server/engine/agent-rule-prompts";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { claimEffects } from "@/server/task-state/effects/claim";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import { must } from "../helpers/assert";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
vi.mock("@/server/runtime/connection", { spy: true });

import * as commands from "@/server/runtime/commands";
vi.mock("@/server/runtime/commands", { spy: true });

import { prepareParkSiblings } from "@/server/engine/legacy-park";
import { parkOrdinary, queuedWake } from "../helpers/parked-execution";
import { seedPinnedGithubCredential } from "../helpers/verified-git-execution";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { fullGitShaSchema } from "@/server/db/json-types";
import { updateTaskPolicy } from "../helpers/fixtures";
function gateFinalLaunchCas(
  db: AppDb,
  gates: {
    beforeCas: ReturnType<typeof barrier>;
    mayRunCas: ReturnType<typeof barrier>;
    afterCas?: ReturnType<typeof barrier>;
    mayFinishCas?: ReturnType<typeof barrier>;
    matches?: (values: object) => boolean;
  },
): AppDb {
  const gateQuery = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, property, receiver): unknown {
        if (property === "then") {
          return async (
            resolve: (value: unknown) => unknown,
            reject: (error: unknown) => unknown,
          ) => {
            gates.beforeCas.release();
            await gates.mayRunCas.wait;
            return Promise.resolve(target as PromiseLike<unknown>).then(async (value) => {
              gates.afterCas?.release();
              await gates.mayFinishCas?.wait;
              return resolve(value);
            }, reject);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function"
          ? (...args: unknown[]) => gateQuery(value.apply(target, args) as object)
          : value;
      },
    });
  return new Proxy(db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        db.transaction((tx) =>
          body(
            new Proxy(tx, {
              get(txSource, txProperty, txReceiver): unknown {
                if (txProperty !== "update") {
                  return Reflect.get(txSource, txProperty, txReceiver);
                }
                return (table: unknown) => {
                  const update = tx.update(table as never);
                  return new Proxy(update, {
                    get(updateSource, updateProperty, updateReceiver): unknown {
                      if (updateProperty !== "set") {
                        return Reflect.get(updateSource, updateProperty, updateReceiver);
                      }
                      return (values: Parameters<typeof update.set>[0]) => {
                        const query = update.set(values);
                        return (gates.matches?.(values) ??
                          (Object.keys(values).length === 2 &&
                            "turnIncarnationId" in values &&
                            "turnEpoch" in values))
                          ? gateQuery(query)
                          : query;
                      };
                    },
                  });
                };
              },
            }) as never,
          ),
        );
    },
  });
}

describePostgres("agent spawn claim uniqueness", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 900;
  const tracedSql: string[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "agent_spawn_repair", schema: { kind: "app" } });
    first = await env.session("spawn claim first", {
      onQuery: (query) => {
        tracedSql.push(query);
      },
    });
    second = await env.session("spawn claim second");
  }, 180_000);

  beforeEach(async () => {
    checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
    vi.mocked(isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeHasCapability).mockReturnValue(true);
    vi.mocked(authorityForRuntime).mockImplementation((runtimeId) =>
      sessionAuthority(runtimeId, "spawn-repair-connection", 1),
    );
    const probe = vi
      .spyOn(RuntimeGitProvider.prototype, "probe")
      .mockImplementation(fixtureGitProbe);
    onTestFinished(() => {
      probe.mockRestore();
    });
    await flushBackgroundWork();
  });

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  async function fixture({
    repository = true,
  }: { repository?: boolean } = {}): Promise<ScaffoldResult> {
    taskNumber += 1;
    const task = await scaffoldTask(first.db, {
      ...(repository ? {} : { repository: false }),
      withWorker: true,
      workerState: "unknown",
      taskNumber,
      taskSlug: `agent-spawn-repair-${String(taskNumber)}`,
    });
    if (repository) await seedVerifiedGitTaskAgents(first.db, task);
    await first.db.insert(runtimes).values({
      id: `spawn-repair-runtime-${String(taskNumber)}`,
      accountId: task.accountId,
      name: `spawn-repair-runtime-${String(taskNumber)}`,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: "spawn-repair-connection",
      activeConnectionSeq: 1,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "opus" },
            { efforts: [], id: "sonnet" },
          ],
        },
      ],
    });
    await connectTestRuntime(first.db, `spawn-repair-runtime-${String(taskNumber)}`);
    await first.db
      .update(agents)
      .set({ runtimeId: null, sessionId: null, pid: null, state: "unknown" })
      .where(eq(agents.id, task.worker?.id ?? 0));
    return task;
  }

  it.each(["close", "spawn"] as const)(
    "serializes task close with the exact spawn fence (%s first)",
    async (firstOwner) => {
      const task = await fixture({ repository: false });
      const worker = task.worker;
      if (!worker) throw new Error("Missing worker");
      const runtimeId = `spawn-repair-runtime-${String(taskNumber)}`;
      const incarnation = crypto.randomUUID();
      await first.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, worker.id));
      const firstLocked = barrier();
      const release = barrier();
      const sends: string[] = [];
      const close = (session: PostgresSession, pause: boolean) =>
        claimTaskCloseTransition(session.db, task.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: `close-racing-spawn:${task.taskId}`,
          ingress: "browser",
          precondition: async () => {
            if (pause) {
              firstLocked.release();
              await release.wait;
            }
            return true;
          },
        });
      const spawn = (session: PostgresSession, pause: boolean) =>
        dispatchSpawnFenced(
          session.db,
          {
            agentId: worker.id,
            taskId: task.taskId,
            executionGeneration: 0,
            expectedRuntimeId: runtimeId,
            expectedSpawnIncarnationId: incarnation,
            authority: sessionAuthority(runtimeId, "spawn-repair-connection", 1),
            lockOwners: async () => {
              if (!pause) return;
              firstLocked.release();
              await release.wait;
            },
          },
          () => {
            sends.push("spawn");
          },
        );
      const winning = firstOwner === "close" ? close(first, true) : spawn(first, true);
      void winning.catch(() => {
        firstLocked.release();
      });
      await firstLocked.wait;
      const waiting = firstOwner === "close" ? spawn(second, false) : close(second, false);
      const outcome = waiting.then(
        () => "committed",
        (error: Error) => error.name,
      );
      try {
        expect(await env.waitUntilBlocked(second, { operation: waiting })).toContain(first.pid);
        expect(sends).toEqual([]);
      } finally {
        release.release();
        await winning;
      }
      expect(await outcome).toBe(
        firstOwner === "close" ? "AgentDataRemovalPendingError" : "committed",
      );
      expect(sends).toEqual(firstOwner === "close" ? [] : ["spawn"]);
      expect(await removalPending(second.db, runtimeId, worker.id)).toMatchObject({
        scope: "checkout",
        agentId: worker.id,
      });
    },
  );

  it("reads a sibling park consistently when the sibling commits its wake before history replay", async () => {
    const f = await fixture({ repository: false });
    const runtimeId = "spawn-repair-runtime-" + String(taskNumber);
    const other = await scaffoldTask(first.db, {
      repository: false,
      accountId: f.accountId,
      userId: f.userId,
      taskNumber: ++taskNumber,
      taskSlug: "sibling-" + String(taskNumber),
    });
    const repoUrl = "https://github.com/o/r";
    const sha = fullGitShaSchema.parse("a".repeat(40));
    async function pin(t: ScaffoldResult) {
      const remote = await first.db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId: t.accountId,
          projectId: t.projectId,
          defaultBranch: "main",
          state: "attached",
          gitProvider: "github",
          origin: "https://github.com",
          name: "park",
          repoUrl,
          forgeRepoId: "123",
        }),
      );
      const [task] = await updateTaskPolicy(first.db, t.taskId, {
        runtimeId,
        remoteId: remote.id,
        baseBranch: "main",
        deliveryCode: "required",
        codeTarget: {
          kind: "trigger_pr_head",
          branch: "feature",
          baseBranch: "main",
          initialHeadSha: sha,
          repository: { forgeRepoId: "123", repoUrl, provider: "github" },
        },
        codeTargetRemoteHeadSha: sha,
        codeTargetEpoch: 1,
      });
      if (!task) throw new Error("Missing task");
      return { remote, task };
    }
    const a = await pin(f);
    const b = await pin(other);
    await seedPinnedGithubCredential(first.db, f.accountId, [a.remote]);
    const own = await readTaskExecutionRepository(first.db, a.task);
    if (own.kind !== "pinned") throw new Error("Not pinned");
    const bucket = "/repos/worktrees/github.com-o-r/";
    const id = other.coordinator.id;
    const old = await parkOrdinary(
      first.db,
      other.taskId,
      id,
      runtimeId,
      "feature",
      bucket,
      {
        kind: "git",
        projectId: other.projectId,
        repoUrl,
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: false,
      },
      "wake",
    );
    const connection = await import("@/server/git/remote-connection");
    const original = connection.observeRemoteAutomationAnchor;
    const advance = vi
      .spyOn(connection, "observeRemoteAutomationAnchor")
      .mockImplementationOnce(async (...args) => {
        await queuedWake(second.db, other.taskId, id);
        return original(...args);
      });
    onTestFinished(() => {
      advance.mockRestore();
    });
    const prepare = () =>
      prepareParkSiblings(
        first.db,
        f.coordinator.id,
        {
          worktreePath: bucket + f.coordinator.id,
          frozenRepoUrl: repoUrl,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          publishedHeads: [],
        },
        own,
      );
    const siblings = await prepare();
    expect(advance).toHaveBeenCalled();
    expect(siblings).toMatchObject([
      { agentId: String(id), spawnIncarnationId: old, headSha: "e".repeat(40) },
    ]);
    expect((await first.db.select().from(agents).where(eq(agents.id, id)))[0]).toMatchObject({
      executionGeneration: 1,
      executionRepo: { legacyPark: { spawnIncarnationId: old } },
    });
    await second.db.update(agents).set({ workspaceCleanedAt: new Date() }).where(eq(agents.id, id));
    await second.db
      .update(projectGitRemotes)
      .set({ state: "retired", isDefault: false })
      .where(eq(projectGitRemotes.id, b.remote.id));
    expect(await prepare()).toEqual([]);
  });
  async function leasedRequest(task: ScaffoldResult) {
    const agentId = task.worker?.id ?? 0;
    await first.db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: task.taskId,
      targetAgentId: agentId,
      payload: "recover",
      kind: "review_notice",
    });
    // Recovery demand charges; a parked agent's lazy start would spend nothing.
    const armed = await first.db.transaction((tx) =>
      armAgentSpawnRepairInTransaction(tx, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 0,
        restartBudget: "charge",
      }),
    );
    if (!armed) throw new Error("request was not armed");
    const leaseToken = ulid();
    const [effect] = await first.db
      .update(taskEffects)
      .set({ state: "leased", leaseToken, leaseExpiresAt: new Date(Date.now() + 30_000) })
      .where(eq(taskEffects.id, armed.effectId))
      .returning();
    if (!effect) throw new Error("request was not leased");
    return { agentId, effect, leaseToken };
  }

  it.each(["delayed", "older due", "older held"] as const)(
    "re-arms an unsent start at the same scheduler time (%s removal)",
    async (backlog) => {
      const task = await fixture();
      const request = await leasedRequest(task);
      const converted = await recoverAgentSpawn(first.db, {
        taskId: task.taskId,
        identity: { agentId: request.agentId, executionGeneration: 0 },
        effect: request.effect,
      });
      if (converted.outcome !== "already_settled" || !converted.childEffectId)
        throw new Error("Missing repair child");
      const id = converted.childEffectId;
      const [child] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      if (!child?.runtimeId || !child.spawnIncarnationId) throw new Error("Missing child owner");
      const runtimeId = child.runtimeId;
      const readOwner = () => first.db.select().from(agents).where(eq(agents.id, request.agentId));
      const [before] = await readOwner();
      const now = new Date(Date.now() + 10_000);
      const retryAt = new Date(now.getTime() + (backlog === "delayed" ? 60 * 60_000 : -1_000));
      await first.db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, request.agentId))
          .for("update");
        await requestAgentDataRemoval(tx, [
          { agentId: request.agentId, runtimeId, scope: "checkout" },
        ]);
        await tx
          .update(agentDataRemovals)
          .set({ attemptedAt: now, retryAt })
          .where(eq(agentDataRemovals.agentId, request.agentId));
      });
      if (backlog !== "delayed") {
        const oldest = new Date(now.getTime() - 3_000);
        if (backlog === "older due") {
          await first.db.execute(sql`
          INSERT INTO agent_data_removals (runtime_id,agent_id,scope,created_at,retry_at)
          SELECT ${runtimeId}, 2000000000 + n, 'agent', ${oldest.toISOString()}::timestamptz, ${oldest.toISOString()}::timestamptz
          FROM generate_series(1,2000) n
        `);
        } else {
          await first.db.execute(sql`
          WITH inserted AS (
            INSERT INTO agents (task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name,instance_index)
            SELECT a.task_id, a.runtime_id, a.role_id, 'unknown', a.agent_config, '', '', 'held-' || n, n+1
              FROM agents a CROSS JOIN generate_series(1,250) n WHERE a.id=${request.agentId}
            RETURNING id,task_id
          ), forks AS (
            INSERT INTO fork_spawn_attempts
              (attempt_id,root_attempt_id,task_id,agent_id,runtime_id,generation,incarnation,repo_expiries,source_session_id,source_agent_id,runtime_command_id,state)
            SELECT 'held-' || id,'held-' || id,task_id,${request.agentId},${runtimeId},0,gen_random_uuid()::text,'[]', 'source',id,gen_random_uuid()::text,'waiting_slot'
            FROM inserted
          )
          INSERT INTO agent_data_removals (runtime_id,agent_id,scope,created_at,retry_at)
          SELECT ${runtimeId},id,'agent',${oldest.toISOString()}::timestamptz,${oldest.toISOString()}::timestamptz FROM inserted
        `);
        }
      }
      const commands = vi.mocked(sendRuntimeCommand);
      commands.mockClear();
      await runEffectSweep(first.db, { effectIds: [id], now });
      const [deferred] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(deferred).toMatchObject({
        state: "pending",
        attempts: child.attempts,
        availableAt: backlog === "delayed" ? retryAt : new Date(now.getTime() + 1000),
        dispatchedAt: null,
      });
      expect(
        commands.mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
      ).toHaveLength(0);
      const row = await removalPending(first.db, runtimeId, request.agentId);
      if (!row) throw new Error("Missing removal");
      if (backlog === "delayed") {
        await settleAgentDataRemoval(second.db, row, {
          done: true,
          session: { id: "old-run", resumable: true },
        });
      } else {
        expect(row.wanted).toBe(true);
        const local = {
          runtimeId,
          connectionId: "spawn-repair-connection",
          activeConnectionSeq: 1,
        };
        const [service] = await claimDueWakeups(first.db, {
          lane: "service",
          now,
          limit: 1,
          localSessions: [local],
        });
        if (!service) throw new Error("Missing removal service lease");
        const firstBatch: number[] = [];
        commands.mockImplementation(async (...args) => {
          await runSendBoundary(args);
          const [, command] = args;
          if (command.type === "RemoveAgent" || command.type === "RemoveCheckout") {
            firstBatch.push(command.agentId);
            if (command.agentId === request.agentId) {
              // Leave the large fixture queued, without running thousands of unrelated removals.
              await second.db.execute(sql`
              UPDATE agent_data_removals SET retry_at = ${new Date(now.getTime() + 60_000).toISOString()}::timestamptz
              WHERE runtime_id = ${runtimeId} AND agent_id <> ${request.agentId}
            `);
            }
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "remove",
              accepted: true,
              result: { done: true },
            };
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "spawn",
            accepted: true,
          };
        });
        await sendAgentDataRemovals(
          {
            db: first.db,
            runtimeId,
            authority: sessionAuthority(runtimeId, local.connectionId, 1),
            leaseToken: service.leaseToken,
            leaseNow: () => now,
          },
          (owner, answer) => settleAgentDataRemoval(first.db, owner, answer),
        );
        expect(firstBatch).toContain(request.agentId);
        expect(firstBatch.length).toBeLessThanOrEqual(2);
      }
      expect((await readOwner())[0]).toMatchObject({
        state: before?.state,
        turnIncarnationId: child.spawnIncarnationId,
        sessionId: before?.sessionId,
        worktreePath: "",
      });
      const [ready] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(ready?.availableAt.getTime()).toBeLessThanOrEqual(now.getTime());
      await runEffectSweep(first.db, { effectIds: [id], now });
      expect(
        commands.mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
      ).toHaveLength(1);
    },
  );

  it("delivers an input unclaimed by removal only once to the successor run", async () => {
    const task = await fixture();
    const agentId = task.worker?.id ?? 0;
    const runtimeId = `spawn-repair-runtime-${String(taskNumber)}`;
    const predecessor = crypto.randomUUID();
    const successor = crypto.randomUUID();
    const inputId = ulid();
    const oldDelivery = crypto.randomUUID();
    await first.db
      .update(agents)
      .set({
        runtimeId,
        state: "working",
        pid: 432,
        turnIncarnationId: predecessor,
      })
      .where(eq(agents.id, agentId));
    await first.db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: task.taskId,
      targetAgentId: agentId,
      payload: "carry forward",
      kind: "review_notice",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId: oldDelivery,
      sentSpawnIncarnationId: predecessor,
    });
    await first.db.transaction((tx) =>
      requestAgentDataRemoval(tx, [{ runtimeId, agentId, scope: "checkout" }]),
    );
    const removal = await removalPending(first.db, runtimeId, agentId);
    if (!removal) throw new Error("Missing removal");
    await settleAgentDataRemoval(second.db, removal, { done: true });
    const readInput = async () =>
      (
        await first.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId))
      )[0];
    expect(await readInput()).toMatchObject({
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
    await first.db
      .update(agents)
      .set({
        state: "idle",
        pid: 433,
        turnIncarnationId: successor,
      })
      .where(eq(agents.id, agentId));
    const commands = vi.mocked(sendRuntimeCommand);
    commands.mockClear();
    const drain = () =>
      dispatchPendingInputsForAgent(first.db, agentId, { permitSocketAuthorityFallback: true });
    await drain();
    await drain();
    const sent = commands.mock.calls
      .map(([, command]) => command)
      .filter((command) => command.type === "SendInput");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ expectedSpawnIncarnationId: successor });
    const claimed = await readInput();
    expect(claimed?.deliveryAttemptId).not.toBe(oldDelivery);
    expect(claimed?.sentSpawnIncarnationId).toBe(successor);
  });

  it("defers an unsent start when removal commits while the socket fence waits for its agent", async () => {
    const task = await fixture();
    const request = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId: request.agentId, executionGeneration: 0 },
      effect: request.effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId)
      throw new Error("Missing repair child");
    const id = converted.childEffectId;
    const [child] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
    if (!child?.runtimeId) throw new Error("Missing child runtime");
    const runtimeId = child.runtimeId;
    const [owner] = await first.db
      .select({ autoStartCount: agents.autoStartCount })
      .from(agents)
      .where(eq(agents.id, request.agentId));
    if (!owner) throw new Error("Missing start owner");
    const marked = barrier();
    const removalWritten = barrier();
    const allowCommit = barrier();
    const outbound = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        if (args[1].type === "SpawnAgent") outbound();
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
      };
    });
    const removal = (async () => {
      await marked.wait;
      await second.db.transaction(async (tx) => {
        await tx
          .select({ id: agents.id })
          .from(agents)
          .where(eq(agents.id, request.agentId))
          .for("update");
        await requestAgentDataRemoval(tx, [
          { agentId: request.agentId, runtimeId, scope: "checkout" },
        ]);
        removalWritten.release();
        await allowCommit.wait;
      });
    })();
    const sweep = runEffectSweep(first.db, {
      effectIds: [id],
      afterRuntimeDispatchMarked: async (effect) => {
        expect(effect).toMatchObject({ id, attemptState: "dispatched" });
        marked.release();
        await Promise.race([removalWritten.wait, removal]);
      },
    });
    const drained = Promise.allSettled([sweep, removal]);
    try {
      expect(await env.waitUntilBlocked(first, { operation: sweep })).toContain(second.pid);
      allowCommit.release();
      await removal;
      await expect(sweep).resolves.toMatchObject({ claimed: 1, failed: 0, ambiguous: 0 });
      expect(outbound).not.toHaveBeenCalled();
      expect(
        (await first.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0],
      ).toMatchObject({
        state: "pending",
        attempts: child.attempts,
        attemptState: "claimed",
        dispatchedAt: null,
        dispatchConnectionSeq: null,
        dispatchInstanceId: null,
        autoStartChargedAt: null,
      });
      expect(await removalPending(first.db, runtimeId, request.agentId)).toMatchObject({
        wanted: true,
      });
      expect(
        (await first.db.select().from(agents).where(eq(agents.id, request.agentId)))[0],
      ).toMatchObject({ autoStartCount: owner.autoStartCount, pid: null });
    } finally {
      marked.release();
      allowCommit.release();
      await drained;
    }
  });

  it("reports a hard removal refusal without charging a send or losing queued input", async () => {
    const task = await fixture();
    const request = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId: request.agentId, executionGeneration: 0 },
      effect: request.effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId)
      throw new Error("Missing repair child");
    const id = converted.childEffectId;
    const [child] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
    if (!child?.runtimeId) throw new Error("Missing child owner");
    const runtimeId = child.runtimeId;
    const now = new Date(Date.now() + 10_000);
    const retryAt = new Date(now.getTime() + 60 * 60_000);
    await first.db.transaction(async (tx) => {
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, request.agentId))
        .for("update");
      await requestAgentDataRemoval(tx, [
        { agentId: request.agentId, runtimeId, scope: "checkout" },
      ]);
      await tx
        .update(agentDataRemovals)
        .set({ attemptedAt: now, retryAt })
        .where(eq(agentDataRemovals.agentId, request.agentId));
    });
    vi.mocked(sendRuntimeCommand).mockClear();
    await runEffectSweep(first.db, { effectIds: [id], now });
    const row = await removalPending(first.db, runtimeId, request.agentId);
    if (!row) throw new Error("Missing removal");
    await first.db
      .update(agentDataRemovals)
      .set({ lastError: "permission denied" })
      .where(eq(agentDataRemovals.id, row.id));
    await wakeFailedAgentDataRemoval(second.db, row);
    await runEffectSweep(first.db, { effectIds: [id], now });
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter(([, wire]) => wire.type === "SpawnAgent"),
    ).toHaveLength(0);
    expect(
      (await first.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0],
    ).toMatchObject({
      state: "dead",
      lastError: "permission denied",
      attempts: child.attempts,
      dispatchedAt: null,
    });
    expect(
      (await first.db.select().from(agents).where(eq(agents.id, request.agentId)))[0],
    ).toMatchObject({
      state: "errored",
      lastErrorMessage: "permission denied",
      autoStartCount: 0,
    });
    const queued = () =>
      first.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, request.agentId));
    expect(await queued()).toMatchObject([{ payload: "recover" }]);
    await settleAgentDataRemoval(second.db, row, { done: true });
    expect(
      (await first.db.select().from(agents).where(eq(agents.id, request.agentId)))[0]
        ?.lastErrorMessage,
    ).toBeNull();
    expect(await queued()).toMatchObject([{ payload: "recover" }]);
  });

  it("preserves and wakes a waiting fork while clearing the predecessor checkout", async () => {
    const task = await fixture();
    if (!task.worker) throw new Error("Missing worker");
    const agentId = task.worker.id;
    const runtimeId = `spawn-repair-runtime-${String(taskNumber)}`;
    const incarnation = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const dueAt = new Date(Date.now() + 60 * 60_000);
    await first.db.transaction(async (tx) => {
      await tx
        .update(agents)
        .set({
          turnIncarnationId: incarnation,
          worktreePath: "/checkout",
          runtimeId,
          forkCleanupAttemptId: attemptId,
        })
        .where(eq(agents.id, agentId));
      await tx.insert(forkSpawnAttempts).values({
        attemptId,
        rootAttemptId: attemptId,
        demandOrderId: attemptId,
        repoExpiries: [],
        taskId: task.taskId,
        agentId,
        runtimeId,
        generation: 0,
        incarnation,
        runtimeCommandId: crypto.randomUUID(),
        sourceAgentId: task.coordinator.id,
        sourceSessionId: "source-session",
        state: "waiting_slot",
        dueAt,
      });
      await requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope: "checkout" }]);
    });
    const row = await removalPending(first.db, runtimeId, agentId);
    if (!row) throw new Error("Missing removal");
    await settleAgentDataRemoval(second.db, row, { done: true });
    const [owner] = await first.db.select().from(agents).where(eq(agents.id, agentId));
    expect(owner).toMatchObject({
      state: "unknown",
      forkCleanupAttemptId: attemptId,
      turnIncarnationId: incarnation,
      worktreePath: "",
    });
    const [fork] = await first.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    expect(fork).toMatchObject({ state: "waiting_slot", incarnation });
    expect(fork?.dueAt?.getTime()).toBeLessThan(dueAt.getTime());
  });

  it("retries the same recoveryRequestId child after runtime-owner lock timeout without another restart charge", async () => {
    const task = await fixture();
    const request = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId: request.agentId, executionGeneration: 0 },
      effect: request.effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId)
      throw new Error("missing repair child");
    const id = converted.childEffectId;
    const [before] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
    if (!before?.runtimeId) throw new Error("missing child runtime");
    expect(before.payload).toMatchObject({ recoveryRequestId: request.effect.id });
    const worker = await env.session("contended repair worker");
    const holder = await env.session("contended repair holder");
    const audit = await installAgentErrorAudit(first, task.taskId, request.agentId);
    const observed = await observeShortLockTimeout(worker.db.$client);
    const baseline = await contentionAccounting(first, id, request.agentId);
    let sends = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args);
      if (args[1].type === "SpawnAgent") sends += 1;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "repair",
        accepted: true,
      };
    });
    let sweep: ReturnType<typeof runEffectSweep> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR UPDATE", [before.runtimeId]);
      sweep = runEffectSweep(worker.db, { effectIds: [id] });
      const drained = Promise.allSettled([sweep]);
      await env.waitUntilBlocked(worker, { operation: sweep });
      expect(await sweep).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0 });
      await drained;
      expect(observed.timeouts().some((query) => query.sql.includes("runtimes"))).toBe(true);
      const [pending] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(pending).toMatchObject({
        state: "pending",
        dispatchedAt: null,
        payload: { recoveryRequestId: request.effect.id },
      });
      expect(pending?.availableAt.getTime()).toBeGreaterThan(before.availableAt.getTime());
      expect(await contentionAccounting(first, id, request.agentId)).toEqual(baseline);
      expect(sends).toBe(0);
      await audit.assertClean(env);
      await holder.query("ROLLBACK");
      await runEffectSweep(worker.db, {
        effectIds: [id],
        now: await contentionRetryTime(first, id),
      });
      const [sent] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      if (!sent?.spawnIncarnationId || sent.executionGeneration === null)
        throw new Error("missing retried repair child");
      const runtimeId = before.runtimeId;
      expect(sends).toBe(1);
      const epoch = crypto.randomUUID();
      await setRuntimeStateStream(worker.db, runtimeId, { epoch, sequence: 0 });
      setTestDb(worker.db);
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(request.agentId),
          executionGeneration: sent.executionGeneration,
          spawnIncarnationId: sent.spawnIncarnationId,
          streamEpoch: epoch,
          stateSequence: 1,
          pid: 4343,
          turnEpoch: 0,
        },
        testSignalContext({
          runtimeId,
          connectionId: "spawn-repair-connection",
          signalId: crypto.randomUUID(),
          sessionAuthority: sessionAuthority(runtimeId, "spawn-repair-connection", 1),
        }),
      );
      const [done] = await first.db.select().from(taskEffects).where(eq(taskEffects.id, id));
      expect(done).toMatchObject({
        state: "succeeded",
        payload: { recoveryRequestId: request.effect.id },
      });
      await audit.assertClean(env);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([sweep]);
      await observed.restore();
      await audit.drop();
      setTestDb(null);
      await Promise.all([worker.end(), holder.end()]);
    }
  });

  async function sendFixture(scope: "account" | "project") {
    const task = await fixture();
    if (scope === "account")
      await first.query("UPDATE members SET role='owner' WHERE id=$1", [task.membershipId]);
    return task;
  }
  async function workerGit(agentId: number) {
    const { resolveStoredAgentExecutionTarget, buildExecutionSpawnGitConfig } =
      await import("@/server/engine/agent-execution-repo");
    const [agent] = await first.db.select().from(agents).where(eq(agents.id, agentId));
    if (!agent) throw new Error("missing spawn worker");
    const spawnIncarnationId = crypto.randomUUID();
    await first.db
      .update(agents)
      .set({
        turnIncarnationId: spawnIncarnationId,
        runtimeId: `spawn-repair-runtime-${taskNumber}`,
      })
      .where(eq(agents.id, agentId));
    const gitConfig = await buildExecutionSpawnGitConfig(
      first.db,
      await resolveStoredAgentExecutionTarget(first.db, agent),
      {
        worktree: (repo) => ({
          type: "Branch",
          parentBranch: repo.defaultBranch,
          branch: agent.branchName,
        }),
        user: undefined,
        wireName: agent.wireName,
      },
    );
    return { spawnIncarnationId, gitConfig };
  }
  it.each([
    ["narrows", { mode: "selected_projects", projectIds: [] }],
    ["widens", { mode: "all_projects" }],
  ] as const)(
    "refuses a prepared direct spawn when the access of its credential %s",
    async (_change, access) => {
      const task = await sendFixture("account");
      const agentId = must(task.worker, "spawn worker").id;
      const [credential] = await first.db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.accountId, task.accountId));
      const { id, lifecycleRevision, accessRevision } = must(credential, "account credential");
      let sends = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await setGitPatAccess(second.db, {
          accountId: task.accountId,
          actorUserId: task.userId,
          integrationId: id,
          lifecycleRevision,
          accessRevision,
          access,
        });
        await runSendBoundary(args, () => {
          sends += 1;
        });
        return acceptRuntimeCommand(...args);
      });
      await expect(
        executeSpawnWorker({
          ...(await workerGit(agentId)),
          db: first.db,
          coordinatorRuntimeId: `spawn-repair-runtime-${taskNumber}`,
          workerAgentId: agentId,
          executionGeneration: 0,
          initialPrompt: "direct spawn",
          mcpSessionToken: "test-jwt",
          adapterType: "claude",
          model: "sonnet",
          autoResumeOnQuota: false,
          authority: sessionAuthority(
            `spawn-repair-runtime-${taskNumber}`,
            "spawn-repair-connection",
            1,
          ),
        }),
      ).rejects.toMatchObject({ name: "CoverageChangedError" });
      expect(sends).toBe(0);
    },
  );

  for (const scope of ["account", "project"] as const) {
    for (const mode of ["generic", "durable"] as const) {
      it(`${scope} deletion admitted before ${mode} send refuses prompt publication and completes`, async () => {
        const task = await sendFixture(scope);
        // Both scaffold worktrees require an exact cleanup owner even when launch loses the fence.
        await first.db
          .update(agents)
          .set({
            runtimeId: `spawn-repair-runtime-${taskNumber}`,
            turnIncarnationId: sql`gen_random_uuid()::text`,
          })
          .where(eq(agents.taskId, task.taskId));
        const deletion = {
          target:
            scope === "account"
              ? { kind: "account" as const, accountId: task.accountId }
              : { kind: "project" as const, accountId: task.accountId, projectId: task.projectId },
          actorUserId: task.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        };
        let childId: string | undefined;
        const agentId = task.worker?.id ?? 0;
        if (mode === "durable") {
          const request = await leasedRequest(task);
          const converted = await recoverAgentSpawn(first.db, {
            taskId: task.taskId,
            identity: { agentId, executionGeneration: 0 },
            effect: request.effect,
          });
          if (converted.outcome !== "already_settled" || !converted.childEffectId)
            throw new Error("missing child");
          childId = converted.childEffectId;
        }
        const prepared = barrier();
        const maySend = barrier();
        let sends = 0;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "SpawnAgent") {
            prepared.release();
            await maySend.wait;
          }
          await runSendBoundary(args, () => {
            if (args[1].type === "SpawnAgent") sends += 1;
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? ulid(),
            accepted: true,
          };
        });
        const dispatch = childId
          ? dispatchRuntimeSpawnEffectById(first.db, childId)
          : executeSpawnWorker({
              ...(await workerGit(agentId)),
              db: first.db,
              coordinatorRuntimeId: `spawn-repair-runtime-${taskNumber}`,
              workerAgentId: agentId,
              executionGeneration: 0,
              initialPrompt: "private memory body",
              mcpSessionToken: "test-jwt",
              adapterType: "claude",
              model: "sonnet",
              autoResumeOnQuota: false,
              authority: sessionAuthority(
                `spawn-repair-runtime-${taskNumber}`,
                "spawn-repair-connection",
                1,
              ),
            });
        // Install rejection observer before the barrier is released.
        const observed = dispatch.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        try {
          await prepared.wait;
          await requestHardDeletion(second.db, deletion);
        } finally {
          maySend.release();
        }
        const result = await observed;
        if (mode === "durable") expect(result).toEqual({ value: "settled" });
        else
          expect(result).toMatchObject({
            error: {
              name:
                scope === "account" ? "AccountDeletionStartedError" : "ProjectDeletionStartedError",
            },
          });
        expect(sends).toBe(0);
        if (childId) {
          expect(
            (await first.db.select().from(taskEffects).where(eq(taskEffects.id, childId)))[0],
          ).toMatchObject({ state: "dead", leaseToken: null, leaseExpiresAt: null });
          const active = await env.readCommitted<{ count: number }>(
            `select count(*)::int as count from task_effects
            where task_id = $1 and effect_kind in ('agent_spawn_request','runtime_spawn','runtime_wake')
              and state in ('pending','leased','ambiguous')`,
            [task.taskId],
          );
          expect(active).toEqual([{ count: 0 }]);
        }
        expect(
          await createRemoteDeletion(second.db, repositoryDeletionOwner(second.db)).remove(
            deletion,
          ),
        ).toEqual({
          status: "deleted",
        });
        expect(
          await first.db.select().from(projects).where(eq(projects.id, task.projectId)),
        ).toEqual([]);
      });

      it(`${mode} send retains ${scope} deletion authority until its transaction commits`, async () => {
        const task = await sendFixture(scope);
        const agentId = task.worker?.id ?? 0;
        let childId: string | undefined;
        if (mode === "durable") {
          const request = await leasedRequest(task);
          const converted = await recoverAgentSpawn(first.db, {
            taskId: task.taskId,
            identity: { agentId, executionGeneration: 0 },
            effect: request.effect,
          });
          if (converted.outcome !== "already_settled" || !converted.childEffectId)
            throw new Error("missing child");
          childId = converted.childEffectId;
        }
        const sent = barrier();
        const commit = barrier();
        let sentInTransaction = false;
        let sends = 0;
        const heldDb = new Proxy(first.db, {
          get(source, property, receiver): unknown {
            if (property !== "transaction") return Reflect.get(source, property, receiver);
            return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
              first.db.transaction(async (tx) => {
                const result = await body(tx as never);
                if (sentInTransaction) {
                  sentInTransaction = false;
                  sent.release();
                  await commit.wait;
                }
                return result;
              });
          },
        });
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args, () => {
            if (args[1].type === "SpawnAgent") {
              sends += 1;
              sentInTransaction = true;
            }
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? ulid(),
            accepted: true,
          };
        });
        const dispatch = childId
          ? dispatchRuntimeSpawnEffectById(heldDb, childId)
          : executeSpawnWorker({
              ...(await workerGit(agentId)),
              db: heldDb,
              coordinatorRuntimeId: `spawn-repair-runtime-${taskNumber}`,
              workerAgentId: agentId,
              executionGeneration: 0,
              initialPrompt: "private memory body",
              mcpSessionToken: "test-jwt",
              adapterType: "claude",
              model: "sonnet",
              autoResumeOnQuota: false,
              authority: sessionAuthority(
                `spawn-repair-runtime-${taskNumber}`,
                "spawn-repair-connection",
                1,
              ),
            });
        const observedDispatch = dispatch.then(
          () => ({ kind: "settled" as const }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        );
        let deletion: Promise<unknown> | undefined;
        try {
          await Promise.race([
            sent.wait,
            observedDispatch.then((result) => {
              if (result.kind === "failed") throw result.error;
              throw new Error("Spawn dispatch settled before reaching its send boundary");
            }),
          ]);
          deletion = requestHardDeletion(second.db, {
            target:
              scope === "account"
                ? { kind: "account", accountId: task.accountId }
                : { kind: "project", accountId: task.accountId, projectId: task.projectId },
            actorUserId: task.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
          expect(await env.waitUntilBlocked(second)).toContain(first.pid);
          expect(sends).toBe(1);
        } finally {
          commit.release();
          await observedDispatch;
          await deletion;
        }
        await dispatch;
        await deletion;
        expect(sends).toBe(1);
      });
    }
  }

  it("charges one shared restart owner behind the agent lock and durably refuses an exhausted recovery", async () => {
    const wireCommands: Parameters<typeof sendRuntimeCommand>[1][] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        wireCommands.push(args[1]);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? ulid(),
        accepted: true,
      };
    });
    const erroredRecovery = async (attempts: number) => {
      const task = await fixture();
      const agentId = task.worker?.id ?? 0;
      const [before] = await first.db.select().from(agents).where(eq(agents.id, agentId));
      if (!before) throw new Error("restart-cap fixture agent missing");
      await first.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.taskId,
          agentId,
          previousLifecycleEventId: before.lastLifecycleEventId,
          dedupeKey: `restart-cap-error:${agentId}`,
          source: "system",
          payload: {
            type: "AgentLifecycleStateChanged",
            agentId,
            runtimeId: before.runtimeId,
            executionGeneration: before.executionGeneration,
            spawnIncarnationId: before.turnIncarnationId,
            state: "errored",
            stateSource: "control_plane",
            turnEpoch: before.turnEpoch,
          },
        }),
      );
      await first.db.update(agents).set({ autoStartCount: attempts }).where(eq(agents.id, agentId));
      return { task, agentId };
    };
    const { task, agentId } = await erroredRecovery(AUTO_START_MAX - 1);
    const holder = await env.session("restart cap holder");
    const locked = barrier();
    const release = barrier();
    const hold = holder.db.transaction(async (tx) => {
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
      locked.release();
      await release.wait;
    });
    let a: ReturnType<typeof tryAutoRespawn> | undefined;
    let b: ReturnType<typeof tryAutoRespawn> | undefined;
    try {
      await locked.wait;
      a = tryAutoRespawn(first.db, agentId);
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      b = tryAutoRespawn(second.db, agentId);
      expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
      expect(
        await env.readCommitted<{ auto_start_count: number }>(
          "select auto_start_count from agents where id = $1",
          [agentId],
        ),
      ).toEqual([{ auto_start_count: AUTO_START_MAX - 1 }]);
      release.release();
      await hold;
      // Both callers adopt durable ownership; the child alone charges at send.
      expect(await Promise.all([a, b])).toEqual([{ ok: true }, { ok: true }]);
      const effects = await first.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, task.taskId));
      const parents = effects.filter((effect) => effect.effectKind === "agent_spawn_request");
      const children = effects.filter((effect) => effect.effectKind === "runtime_spawn");
      expect(parents).toMatchObject([{ state: "succeeded", payload: { restartBudget: "charge" } }]);
      expect(children).toMatchObject([
        {
          state: "ambiguous",
          attemptState: "dispatched",
          payload: { recoveryRequestId: parents[0]?.id, restartBudget: "charge" },
        },
      ]);
      expect(children[0]?.autoStartChargedAt).toBeInstanceOf(Date);
      expect(
        effects
          .filter((effect) => ["pending", "leased", "ambiguous"].includes(effect.state))
          .map((effect) => effect.id),
      ).toEqual([children[0]?.id]);
      const acceptedSends = wireCommands.filter(
        (command) => command.type === "SpawnAgent" && command.agentId === String(agentId),
      );
      expect(acceptedSends).toMatchObject([
        {
          type: "SpawnAgent",
          agentId: String(agentId),
          executionGeneration: children[0]?.executionGeneration,
          spawnIncarnationId: children[0]?.spawnIncarnationId,
        },
      ]);
      expect(
        await env.readCommitted<{ auto_start_count: number }>(
          "select auto_start_count from agents where id = $1",
          [agentId],
        ),
      ).toEqual([{ auto_start_count: AUTO_START_MAX }]);

      const exhausted = await erroredRecovery(AUTO_START_MAX);
      // A distinct recovery has no accepted child to adopt: its send must be refused.
      expect(await tryAutoRespawn(first.db, exhausted.agentId)).toEqual({ ok: true });
      const refusedEffects = await first.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, exhausted.task.taskId));
      const refusedChildren = refusedEffects.filter(
        (effect) => effect.effectKind === "runtime_spawn",
      );
      expect(
        refusedEffects.filter((effect) => effect.effectKind === "agent_spawn_request"),
      ).toMatchObject([{ state: "succeeded" }]);
      expect(refusedChildren).toMatchObject([
        {
          state: "dead",
          autoStartChargedAt: null,
        },
      ]);
      expect(refusedChildren[0]?.lastError).toContain("AutoRespawnRefused:");
      expect(
        refusedEffects.filter((effect) =>
          ["pending", "leased", "ambiguous"].includes(effect.state),
        ),
      ).toEqual([]);
      expect(
        await first.db
          .select({ payload: events.payload })
          .from(events)
          .where(
            and(
              eq(events.taskId, exhausted.task.taskId),
              eq(events.eventType, "AutoRespawnRefused"),
            ),
          ),
      ).toMatchObject([{ payload: { attempts: AUTO_START_MAX } }]);
      expect(
        await first.db
          .select({ autoStartCount: agents.autoStartCount, state: agents.state })
          .from(agents)
          .where(eq(agents.id, exhausted.agentId)),
      ).toEqual([{ autoStartCount: AUTO_START_MAX, state: "errored" }]);
      expect(
        wireCommands.filter(
          (command) =>
            command.type === "SpawnAgent" &&
            [String(agentId), String(exhausted.agentId)].includes(command.agentId),
        ),
      ).toEqual(acceptedSends);
    } finally {
      release.release();
      await hold;
      await Promise.allSettled([a, b]);
      await flushBackgroundWork();
      await holder.end();
    }
  });

  it("admits one claim when two deliveries arm the same generation concurrently", async () => {
    const task = await fixture();
    const agentId = task.worker?.id ?? 0;
    const input = { taskId: task.taskId, agentId, executionGeneration: 0 };
    const gate = barrier();

    const arm = async (session: PostgresSession) =>
      session.db.transaction(async (tx) => {
        await gate.wait;
        return armAgentSpawnRepairInTransaction(tx, input);
      });

    const race = Promise.all([arm(first), arm(second)]);
    gate.release();
    const [a, b] = await race;

    // Both callers leave with an owner, and it is the same one: the loser
    // adopts the winner's claim rather than queueing behind nothing.
    expect(a?.effectId).toBeTypeOf("string");
    expect(b?.effectId).toBe(a?.effectId);

    const live = await first.db
      .select({ id: taskEffects.id, state: taskEffects.state, target: taskEffects.target })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      );
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      state: "pending",
      target: agentSpawnRepairTarget({ agentId, executionGeneration: 0 }),
    });
  });

  it("lets a newer execution generation arm beside a live older claim", async () => {
    const task = await fixture();
    const agentId = task.worker?.id ?? 0;

    const older = await first.db.transaction((tx) =>
      armAgentSpawnRepairInTransaction(tx, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 0,
      }),
    );
    expect(older?.effectId).toBeTypeOf("string");

    const aheadOfOwner = await second.db.transaction((tx) =>
      armAgentSpawnRepairInTransaction(tx, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 1,
      }),
    );
    expect(aheadOfOwner).toBeNull();

    const newer = await second.db.transaction(async (tx) => {
      await tx.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, agentId));
      return armAgentSpawnRepairInTransaction(tx, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 1,
      });
    });
    expect(newer?.effectId).toBeTypeOf("string");
    expect(newer?.effectId).not.toBe(older?.effectId);

    const live = await first.db
      .select({ target: taskEffects.target })
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, task.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      );
    expect(live.map((row) => row.target).sort()).toEqual([
      `${String(agentId)}:0`,
      `${String(agentId)}:1`,
    ]);
  });

  it("does not expose an owner until the task-locked arm commits", async () => {
    const task = await fixture();
    const agentId = task.worker?.id ?? 0;
    await first.query("begin");
    try {
      await first.query("select id from tasks where id = $1 for update", [task.taskId]);
      const arm = second.db.transaction((tx) =>
        armAgentSpawnRepairInTransaction(tx, {
          taskId: task.taskId,
          agentId,
          executionGeneration: 0,
        }),
      );
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(
        await env.readCommitted<{ count: string }>(
          "select count(*)::text as count from task_effects where task_id = $1 and effect_kind = 'agent_spawn_request'",
          [task.taskId],
        ),
      ).toEqual([{ count: "0" }]);
      await first.query("commit");
      const armed = await arm;
      expect(armed?.effectId).toBeTypeOf("string");
      await env.assertNotBlocked(second);
      expect(
        await env.readCommitted<{ count: string }>(
          "select count(*)::text as count from task_effects where task_id = $1 and effect_kind = 'agent_spawn_request'",
          [task.taskId],
        ),
      ).toEqual([{ count: "1" }]);
    } finally {
      await first.query("rollback");
    }
  });

  it.each(["runtime_spawn", "runtime_wake"] as const)(
    "concurrent delivery adopts an existing %s wire owner",
    async (effectKind) => {
      const task = await fixture();
      const agentId = task.worker?.id ?? 0;
      const [runtime] = await first.db
        .select({ id: runtimes.id })
        .from(runtimes)
        .where(eq(runtimes.accountId, task.accountId))
        .limit(1);
      const [state] = await first.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, task.taskId))
        .limit(1);
      if (!runtime || !state) throw new Error("missing fixture owner rows");
      const ownerId = crypto.randomUUID().replaceAll("-", "").slice(0, 26).toUpperCase();
      await first.db.insert(taskEffects).values({
        id: ownerId,
        taskId: task.taskId,
        effectKind,
        target: String(agentId),
        runtimeId: runtime.id,
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
        originCycle: state.cycle,
        payload: effectKind === "runtime_spawn" ? { requestId: ownerId } : { reason: "test" },
      });

      const adopted = await second.db.transaction((tx) =>
        armAgentSpawnRepairInTransaction(tx, {
          taskId: task.taskId,
          agentId,
          executionGeneration: 0,
        }),
      );
      // The adopting commit's publication group carries the owner's publication.
      expect(adopted).toMatchObject({ effectId: ownerId, publish: null });
      const committed = await env.readCommitted<{ effect_kind: string; state: string }>(
        "select effect_kind, state from task_effects where id = $1",
        [ownerId],
      );
      expect(committed).toEqual([{ effect_kind: effectKind, state: "pending" }]);
      await env.assertNotBlocked(second);
    },
  );

  // Both callers queue on the task row lock, and Postgres grants it in queue
  // order. Each case launches its second caller only after the first one is
  // observed blocked, so the order is fixed. Either order ends with one child
  // that owns the generation; a child manual Start dispatched is `ambiguous`.
  it.each([
    {
      order: "manual Start queued first",
      firstWaiter: "manual",
      // Manual Start sees the conversion's leased request and leaves it alone.
      child: { state: "pending", attempt_state: null },
      spawnSends: 0,
    },
    {
      order: "conversion queued first",
      firstWaiter: "conversion",
      // Manual Start's adopt read the agent before the lock, so its first
      // owner CAS loses (`cas_lost` on stderr). The one retry reads after the
      // conversion committed, adopts its child and dispatches it. The runtime
      // acks without process evidence, so the child stays the live owner as
      // `ambiguous`.
      child: { state: "ambiguous", attempt_state: "dispatched" },
      spawnSends: 1,
    },
  ] as const)(
    "converts a request racing manual Start into one child identity ($order)",
    async ({ firstWaiter, child, spawnSends }) => {
      const task = await fixture();
      const { agentId, effect } = await leasedRequest(task);
      const holder = await env.session("conversion gate");
      await holder.query("begin");
      await holder.query("select id from tasks where id = $1 for update", [task.taskId]);
      vi.mocked(sendRuntimeCommand).mockClear();
      try {
        const convert = () =>
          recoverAgentSpawn(first.db, {
            taskId: task.taskId,
            identity: { agentId, executionGeneration: 0 },
            effect,
          });
        const start = () =>
          dispatchManualAgentSpawn(second.db, {
            taskId: task.taskId,
            agentId,
            executionGeneration: 0,
          });
        let conversion: ReturnType<typeof convert>;
        let manual: ReturnType<typeof start>;
        if (firstWaiter === "conversion") {
          conversion = convert();
          expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
          manual = start();
        } else {
          manual = start();
          expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
          conversion = convert();
        }
        await env.waitUntilBlockedBy([first, second], holder);
        await holder.query("commit");
        const [converted] = await Promise.all([conversion, manual]);
        expect(converted.outcome).toBe("already_settled");

        const owners = await env.readCommitted<{
          id: string;
          effect_kind: string;
          state: string;
          attempt_state: string | null;
          recovery_request_id: string | null;
        }>(
          `select id, effect_kind, state, attempt_state, payload->>'recoveryRequestId' as recovery_request_id
             from task_effects
            where task_id = $1
              and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')
            order by id`,
          [task.taskId],
        );
        // Live means what `task_effects_live_agent_spawn_request_uidx` and
        // owner adoption count: pending, leased or ambiguous.
        const live = owners.filter((row) => ["pending", "leased", "ambiguous"].includes(row.state));
        expect(live.map(({ id: _id, ...owner }) => owner)).toEqual([
          { effect_kind: "runtime_spawn", ...child, recovery_request_id: effect.id },
        ]);
        expect(owners.filter((row) => row.effect_kind === "runtime_spawn")).toHaveLength(1);
        if (converted.outcome !== "already_settled") throw new Error("conversion did not settle");
        expect(converted.childEffectId).toBe(live[0]?.id);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
        ).toHaveLength(spawnSends);
      } finally {
        await holder.query("rollback");
        await holder.end();
      }
    },
  );

  it("re-reads the agent when its row changes while manual Start waits to adopt", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const holder = await env.session("adopt gate");
    await holder.query("begin");
    try {
      await holder.query("select id from tasks where id = $1 for update", [task.taskId]);
      // The live request routes manual Start to adoption, which reads the agent
      // before the task lock and then waits on it.
      const manual = dispatchManualAgentSpawn(second.db, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 0,
      });
      expect(await env.waitUntilBlocked(second)).toContain(holder.pid);
      // A writer commits an owner change under the lock, as a settling
      // conversion does, so the adopt's first read is stale.
      await holder.query("update agents set pid = 4343 where id = $1", [agentId]);
      await holder.query("commit");
      await expect(manual).resolves.toBeUndefined();
      await env.assertNotBlocked(second);

      const live = await env.readCommitted<{ id: string; effect_kind: string; state: string }>(
        `select id, effect_kind, state
           from task_effects
          where task_id = $1
            and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')
            and state in ('pending', 'leased')`,
        [task.taskId],
      );
      expect(live).toEqual([
        { id: effect.id, effect_kind: "agent_spawn_request", state: "leased" },
      ]);
    } finally {
      await holder.query("rollback");
      await holder.end();
    }
  });

  it("does not mint a child when the task closes before the conversion transaction", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const conversionReady = barrier();
    const mayConvert = barrier();
    const delayedDb = new Proxy(first.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
          conversionReady.release();
          await mayConvert.wait;
          return first.db.transaction((tx) => body(tx as never));
        };
      },
    }) as AppDb;

    const conversion = recoverAgentSpawn(delayedDb, {
      taskId: task.taskId,
      identity: { agentId, executionGeneration: 0 },
      effect,
    });
    await conversionReady.wait;
    await claimTaskCloseTransition(second.db, task.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: `close-before-spawn-conversion:${task.taskId}`,
      ingress: "browser",
    });
    mayConvert.release();

    await expect(conversion).resolves.toEqual({ outcome: "already_settled" });
    expect(
      await env.readCommitted<{ phase: string }>(
        "select phase from task_states where task_id = $1",
        [task.taskId],
      ),
    ).toEqual([{ phase: "closed" }]);
    expect(
      await env.readCommitted<{ count: string }>(
        "select count(*)::text as count from task_effects where task_id = $1 and effect_kind = 'runtime_spawn'",
        [task.taskId],
      ),
    ).toEqual([{ count: "0" }]);
    expect(
      await env.readCommitted<{ runtime_id: string | null; incarnation: string | null }>(
        "select runtime_id, turn_incarnation_id as incarnation from agents where id = $1",
        [agentId],
      ),
    ).toEqual([{ runtime_id: null, incarnation: null }]);
  });

  it("prepares conversion publication in its owner commit and retains its marker after a failed flush", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const previous = browserPublications();
    const batches = new Set<string>();
    const markersBefore = await env.readCommitted<{ id: string }>(
      "select id from replica_publication_recoveries",
    );
    const beforeIds = new Set(markersBefore.map((row) => row.id));
    tracedSql.length = 0;
    installBrowserPublications({
      ...previous,
      enabled: true,
      publish: async (db) =>
        publishInPublicationBatch(db, () => {
          for (const id of currentPublicationBatch()?.markerIds ?? []) batches.add(id);
          return Promise.reject(new Error("forced conversion publication failure"));
        }),
    });
    try {
      await recoverAgentSpawn(first.db, {
        taskId: task.taskId,
        identity: { agentId, executionGeneration: 0 },
        effect,
      });
      await flushBackgroundWork();
      const inserts = tracedSql
        .map((query, index) => ({ query, index }))
        .filter(({ query }) => /insert into "replica_publication_recoveries"/i.test(query));
      expect(inserts).toHaveLength(1);
      const insert = inserts[0];
      if (!insert) throw new Error("conversion publication marker missing");
      const previousControl = tracedSql
        .slice(0, insert.index)
        .findLast((query) => /^(begin|commit|rollback)$/i.test(query));
      expect(previousControl).toBe("begin");
      expect(batches.size).toBe(1);
      const remaining = await env.readCommitted<{ id: string }>(
        "select id from replica_publication_recoveries",
      );
      expect(remaining.filter((row) => !beforeIds.has(row.id)).map((row) => row.id)).toEqual([
        ...batches,
      ]);
      installBrowserPublications(previous);
      const markerId = [...batches][0];
      if (!markerId) throw new Error("conversion publication marker missing");
      await first.query(
        "update replica_publication_recoveries set deadline = now() - interval '1 second' where id = $1",
        [markerId],
      );
      const transport = new ReplicaTransport(replicaTestNetwork().endpoint().io);
      await transport.start();
      const recovery = new BrowserPublications(first.db, transport, {
        deliver: () => Promise.resolve(),
        pty: () => undefined,
        reconnect: () => undefined,
        localPtyViewers: () => [],
      });
      try {
        await recovery.recover();
        const recovered = await env.readCommitted<{ id: string }>(
          "select id from replica_publication_recoveries",
        );
        expect(recovered.some((row) => batches.has(row.id))).toBe(false);
      } finally {
        await recovery.close();
        await transport.close();
      }
    } finally {
      installBrowserPublications(previous);
    }
  });

  it("keeps parent, child and owner invisible together and rolls all three back", async () => {
    const task = await fixture();
    const { agentId, effect, leaseToken } = await leasedRequest(task);
    const transactionReady = barrier();
    const mayRollback = barrier();
    const failing = new Proxy(first.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
          first.db.transaction(async (tx) => {
            await body(tx as never);
            transactionReady.release();
            await mayRollback.wait;
            throw new Error("forced conversion rollback");
          });
      },
    }) as AppDb;

    const conversion = recoverAgentSpawn(failing, {
      taskId: task.taskId,
      identity: { agentId, executionGeneration: 0 },
      effect,
    });
    await transactionReady.wait;
    expect(
      await env.readCommitted<{ kind: string; state: string }>(
        "select effect_kind as kind, state from task_effects where task_id = $1",
        [task.taskId],
      ),
    ).toEqual([{ kind: "agent_spawn_request", state: "leased" }]);
    expect(
      await env.readCommitted<{ runtime_id: string | null; incarnation: string | null }>(
        "select runtime_id, turn_incarnation_id as incarnation from agents where id = $1",
        [agentId],
      ),
    ).toEqual([{ runtime_id: null, incarnation: null }]);

    mayRollback.release();
    await expect(conversion).rejects.toThrow("forced conversion rollback");
    expect(
      await env.readCommitted<{ kind: string; state: string }>(
        "select effect_kind as kind, state from task_effects where task_id = $1",
        [task.taskId],
      ),
    ).toEqual([{ kind: "agent_spawn_request", state: "leased" }]);
    expect(
      await env.readCommitted<{ runtime_id: string | null; incarnation: string | null }>(
        "select runtime_id, turn_incarnation_id as incarnation from agents where id = $1",
        [agentId],
      ),
    ).toEqual([{ runtime_id: null, incarnation: null }]);
    const liveOwnerCount = await env.readCommitted<{ count: string }>(
      `select count(*)::text as count from task_effects
        where task_id = $1 and state in ('pending', 'leased', 'ambiguous')
          and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')`,
      [task.taskId],
    );
    expect(liveOwnerCount).toEqual([{ count: "1" }]);
    expect(leaseToken).toBe(effect.leaseToken);
  });

  it("rolls parent terminalization back when the child insert fails", async () => {
    const task = await fixture();
    const { agentId, effect, leaseToken } = await leasedRequest(task);
    await first.query(`
      create or replace function reject_spawn_child_for_test() returns trigger language plpgsql as $$
      begin
        if new.effect_kind = 'runtime_spawn' then
          raise exception 'forced child insert failure';
        end if;
        return new;
      end $$;
      create trigger reject_spawn_child_for_test
        before insert on task_effects for each row execute function reject_spawn_child_for_test();
    `);
    try {
      await expect(
        recoverAgentSpawn(first.db, {
          taskId: task.taskId,
          identity: { agentId, executionGeneration: 0 },
          effect,
        }),
      ).rejects.toMatchObject({ cause: { message: "forced child insert failure" } });
      expect(
        await env.readCommitted<{ kind: string; state: string; lease_token: string | null }>(
          "select effect_kind as kind, state, lease_token from task_effects where task_id = $1",
          [task.taskId],
        ),
      ).toEqual([{ kind: "agent_spawn_request", state: "leased", lease_token: leaseToken }]);
      expect(
        await env.readCommitted<{ runtime_id: string | null; incarnation: string | null }>(
          "select runtime_id, turn_incarnation_id as incarnation from agents where id = $1",
          [agentId],
        ),
      ).toEqual([{ runtime_id: null, incarnation: null }]);
    } finally {
      await first.query("drop trigger if exists reject_spawn_child_for_test on task_effects");
      await first.query("drop function if exists reject_spawn_child_for_test()");
    }
  });

  it("hands failed child ownership to a delivery that commits while failure waits", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId, executionGeneration: 0 },
      effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId) {
      throw new Error("request did not mint a child");
    }
    await first.db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, agentId));
    await first.db.update(agents).set({ state: "errored" }).where(eq(agents.id, agentId));
    const childLease = ulid();
    const [child] = await first.db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken: childLease,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        attemptState: "claimed",
        dispatchedAt: null,
      })
      .where(eq(taskEffects.id, converted.childEffectId))
      .returning();
    if (!child) throw new Error("child missing");

    const deliveryWritten = barrier();
    const deliveryMayCommit = barrier();
    const heldDeliveryDb = new Proxy(first.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
          first.db.transaction(async (tx) => {
            const result = await body(tx as never);
            deliveryWritten.release();
            await deliveryMayCommit.wait;
            return result;
          });
      },
    }) as AppDb;
    const delivery = deliverOrQueueToAgent(heldDeliveryDb, {
      taskId: task.taskId,
      targetAgentId: agentId,
      payload: "arrived during definitive failure",
      interruptAfterInput: false,
      kind: "review_notice",
    });
    await deliveryWritten.wait;
    const failure = settleRequestSpawnChildFailure(second.db, {
      effect: child,
      leaseToken: childLease,
      error: "definitive runtime refusal",
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(
      await env.readCommitted<{ count: string }>(
        `select count(*)::text as count from task_effects
          where task_id = $1 and state in ('pending', 'leased', 'ambiguous')
            and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')`,
        [task.taskId],
      ),
    ).toEqual([{ count: "1" }]);
    deliveryMayCommit.release();
    await delivery;
    await expect(failure).resolves.toBe("applied");
    const finalOwners = await env.readCommitted<{ id: string; effect_kind: string; state: string }>(
      `select id, effect_kind, state from task_effects
        where task_id = $1 and state in ('pending', 'leased', 'ambiguous')
          and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')`,
      [task.taskId],
    );
    expect(finalOwners).toHaveLength(1);
    expect(finalOwners[0]?.id).not.toBe(child.id);
    expect(["agent_spawn_request", "runtime_spawn"]).toContain(finalOwners[0]?.effect_kind);
  });

  it.each(["retained", "replaced"] as const)(
    "fences moved-owner spawn settlement (%s child lease)",
    async (ownership) => {
      const task = await fixture();
      const { agentId, effect } = await leasedRequest(task);
      const converted = await recoverAgentSpawn(first.db, {
        taskId: task.taskId,
        identity: { agentId, executionGeneration: 0 },
        effect,
      });
      if (converted.outcome !== "already_settled" || !converted.childEffectId) {
        throw new Error("request did not mint a child");
      }
      const childId = converted.childEffectId;
      const [child] = await claimEffects(first.db, { effectIds: [childId], limit: 1 });
      if (!child) throw new Error("child was not claimed");
      const replacementToken = ulid();
      const nextIncarnation = crypto.randomUUID();

      await first.query("BEGIN");
      let failure: ReturnType<typeof settleRequestSpawnChildFailure> | undefined;
      try {
        await first.query(
          "UPDATE agents SET execution_generation = 1, turn_incarnation_id = $1 WHERE id = $2",
          [nextIncarnation, agentId],
        );
        failure = settleRequestSpawnChildFailure(second.db, {
          effect: child,
          leaseToken: child.leaseToken,
          error: "superseded unsent child",
        });
        expect(await env.waitUntilBlocked(second, { operation: failure })).toContain(first.pid);
        if (ownership === "replaced") {
          await first.query(
            `UPDATE task_effects SET lease_token = $1, lease_expires_at = now() + interval '30 seconds'
             WHERE id = $2 AND lease_token = $3`,
            [replacementToken, childId, child.leaseToken],
          );
        }
      } finally {
        await first.query("COMMIT");
        await Promise.allSettled([failure]);
      }
      await expect(failure).resolves.toBe(ownership === "retained" ? "applied" : "lost_lease");
      const [settled] = await env.readCommitted(
        "SELECT state, attempt_state, dispatched_at, lease_token, attempts FROM task_effects WHERE id = $1",
        [childId],
      );
      expect(settled).toEqual({
        state: ownership === "retained" ? "dead" : "leased",
        lease_token: ownership === "retained" ? null : replacementToken,
        attempt_state: "claimed",
        dispatched_at: null,
        attempts: child.attempts,
      });
      expect(
        await env.readCommitted(
          "SELECT execution_generation, turn_incarnation_id FROM agents WHERE id = $1",
          [agentId],
        ),
      ).toEqual([{ execution_generation: 1, turn_incarnation_id: nextIncarnation }]);
      expect(await childCount(task.taskId)).toBe(1);
    },
  );

  it("reprepares the same provisional child as required when promotion locks first", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId, executionGeneration: 0 },
      effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId) {
      throw new Error("request did not mint a child");
    }
    const [childBefore] = await first.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, converted.childEffectId));
    if (!childBefore) throw new Error("request child is missing");
    const [owner] = await first.db
      .select({
        agentConfig: agents.agentConfig,
        autoStartCount: agents.autoStartCount,
      })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) throw new Error("agent missing");
    const fingerprint = promptSnapshotFingerprint(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: false,
        isValidator: false,
        taskKind: "regular",
      }),
      owner.agentConfig,
    );
    await first.db
      .update(agents)
      .set({
        state: "errored",
        sessionId: "provisional-session",
        sessionProvisional: true,
        promptSnapshot: "saved prompt",
        promptSnapshotFingerprint: fingerprint,
      })
      .where(eq(agents.id, agentId));
    vi.mocked(sendRuntimeCommand).mockClear();
    const outbound: unknown[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        outbound.push(args[1]);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: typeof args[4] === "string" ? args[4] : "test",
        accepted: true,
      };
    });

    const promoter = await env.session("session promoter");
    try {
      await promoter.query("begin");
      await promoter.query(
        "update agents set session_provisional = false where id = $1 and session_id = $2 and session_provisional = true",
        [agentId, "provisional-session"],
      );
      const dispatch = dispatchRuntimeSpawnEffectById(first.db, converted.childEffectId);
      expect(await env.waitUntilBlocked(first)).toContain(promoter.pid);
      expect(outbound).toHaveLength(0);
      await promoter.query("commit");
      await expect(dispatch).resolves.toBe("accepted_unsettled");
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.[1]).toMatchObject({
        type: "SpawnAgent",
        sessionId: "provisional-session",
        sessionResumePolicy: "required",
      });
      expect(sends[0]?.[4]).toBe((childBefore.payload as { requestId?: string }).requestId);
      // The owed assignment waits for AgentSpawned; the accepted ACK sends no input.
      expect(outbound).toEqual([expect.objectContaining({ type: "SpawnAgent" })]);
      const [sameChild] = await first.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, converted.childEffectId));
      expect(sameChild).toMatchObject({
        id: converted.childEffectId,
        state: "ambiguous",
        payload: childBefore.payload,
        executionGeneration: childBefore.executionGeneration,
        spawnIncarnationId: childBefore.spawnIncarnationId,
      });
      expect(
        await env.readCommitted<{ count: string }>(
          `select count(*)::text as count from task_effects
            where task_id = $1 and state in ('pending', 'leased', 'ambiguous')
              and effect_kind in ('agent_spawn_request', 'runtime_spawn', 'runtime_wake')`,
          [task.taskId],
        ),
      ).toEqual([{ count: "1" }]);
      const [charged] = await first.db
        .select({ autoStartCount: agents.autoStartCount })
        .from(agents)
        .where(eq(agents.id, agentId));
      expect(charged?.autoStartCount).toBe(owner.autoStartCount + 1);
    } finally {
      await promoter.query("rollback");
      await promoter.end();
    }
  });

  it("commits promotion after the provisional dispatch that already holds the agent lock", async () => {
    const task = await fixture();
    const { agentId, effect } = await leasedRequest(task);
    const converted = await recoverAgentSpawn(first.db, {
      taskId: task.taskId,
      identity: { agentId, executionGeneration: 0 },
      effect,
    });
    if (converted.outcome !== "already_settled" || !converted.childEffectId) {
      throw new Error("request did not mint a child");
    }
    const [owner] = await first.db
      .select({ agentConfig: agents.agentConfig })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!owner) throw new Error("agent missing");
    await first.db
      .update(agents)
      .set({
        state: "errored",
        sessionId: "dispatch-first-session",
        sessionProvisional: true,
        promptSnapshot: "saved prompt",
        promptSnapshotFingerprint: promptSnapshotFingerprint(
          classifyAgentAudience({
            isManager: false,
            isCoordinator: false,
            isValidator: false,
            taskKind: "regular",
          }),
          owner.agentConfig,
        ),
      })
      .where(eq(agents.id, agentId));
    vi.mocked(sendRuntimeCommand).mockClear();
    const outbound: unknown[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        outbound.push(args[1]);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: typeof args[4] === "string" ? args[4] : "test",
        accepted: true,
      };
    });

    const beforeCas = barrier();
    const mayRunCas = barrier();
    const afterCas = barrier();
    const mayFinishCas = barrier();
    const racedDb = gateFinalLaunchCas(first.db, {
      beforeCas,
      mayRunCas,
      afterCas,
      mayFinishCas,
      matches: (values) =>
        "attemptState" in values &&
        (values as { attemptState?: string }).attemptState === "dispatched",
    });
    const promoter = await env.session("dispatch-loser promotion");
    try {
      const dispatch = dispatchRuntimeSpawnEffectById(racedDb, converted.childEffectId);
      await beforeCas.wait;
      mayRunCas.release();
      await afterCas.wait;

      let promotionCommitted = false;
      const promotion = promoter
        .query(
          "update agents set session_provisional = false where id = $1 and session_id = $2 and session_provisional = true returning id",
          [agentId, "dispatch-first-session"],
        )
        .then((rows) => {
          promotionCommitted = true;
          return rows;
        });
      expect(await env.waitUntilBlocked(promoter)).toContain(first.pid);
      expect(promotionCommitted).toBe(false);
      expect(outbound).toHaveLength(0);

      mayFinishCas.release();
      await expect(dispatch).resolves.toBe("accepted_unsettled");
      const sends = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(sends).toHaveLength(1);
      expect(sends[0]?.[1]).toMatchObject({
        type: "SpawnAgent",
        sessionId: "dispatch-first-session",
        sessionResumePolicy: "provisional",
      });
      await expect(promotion).resolves.toHaveLength(1);
      expect(promotionCommitted).toBe(true);
      expect(
        await env.readCommitted<{ session_provisional: boolean }>(
          "select session_provisional from agents where id = $1",
          [agentId],
        ),
      ).toEqual([{ session_provisional: false }]);
      // The owed assignment waits for AgentSpawned; the accepted ACK sends no input.
      expect(outbound).toEqual([expect.objectContaining({ type: "SpawnAgent" })]);
    } finally {
      mayRunCas.release();
      mayFinishCas.release();
      await promoter.end();
    }
  });
  /** An armed, unleased request: the dispatcher leases it and runs the fenced handler. */
  async function pendingRequest(task: ScaffoldResult): Promise<string> {
    const agentId = task.worker?.id ?? 0;
    await first.db.insert(pendingAgentInputs).values({
      id: ulid(),
      taskId: task.taskId,
      targetAgentId: agentId,
      payload: "recover",
      kind: "review_notice",
    });
    const armed = await first.db.transaction((tx) =>
      armAgentSpawnRepairInTransaction(tx, {
        taskId: task.taskId,
        agentId,
        executionGeneration: 0,
        restartBudget: "charge",
      }),
    );
    if (!armed) throw new Error("request was not armed");
    return armed.effectId;
  }

  async function requestRow(effectId: string) {
    const [row] = await env.readCommitted<{
      state: string;
      attempt_state: string | null;
      dispatched_at: Date | null;
    }>("select state, attempt_state, dispatched_at from task_effects where id = $1", [effectId]);
    return row;
  }

  async function childCount(taskId: string): Promise<number> {
    const [row] = await env.readCommitted<{ count: number }>(
      `select count(*)::int as count from task_effects
        where task_id = $1 and effect_kind = 'runtime_spawn'`,
      [taskId],
    );
    return row?.count ?? -1;
  }

  async function sweepRequest(db: AppDb, effectId: string) {
    return runEffectSweep(db, {
      effectIds: [effectId],
      kinds: ["agent_spawn_request"],
      now: await effectRetryClock(first.db, { effectIds: [effectId] }),
    });
  }

  it("re-arms a fenced request whose handler transaction dies after its recheck, then completes once", async () => {
    const task = await fixture();
    const effectId = await pendingRequest(task);
    let crashed = false;
    const crashing = new Proxy(first.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> =>
          first.db.transaction(async (tx) => {
            const result = await body(tx as never);
            if (!crashed) {
              crashed = true;
              throw new Error("handler process died before commit");
            }
            return result;
          });
      },
    }) as AppDb;

    const died = await sweepRequest(crashing, effectId);
    expect(crashed).toBe(true);
    expect(died).toMatchObject({ claimed: 1, completed: 0 });
    // Nothing the handler wrote survived, the dispatch stamp included.
    expect(await requestRow(effectId)).toMatchObject({
      state: "pending",
      attempt_state: "claimed",
      dispatched_at: null,
    });
    expect(await childCount(task.taskId)).toBe(0);

    const retried = await sweepRequest(first.db, effectId);
    expect(retried).toMatchObject({ claimed: 1, completed: 1 });
    expect(await requestRow(effectId)).toMatchObject({ state: "succeeded" });
    expect(await childCount(task.taskId)).toBe(1);
  });

  it("recovers a fenced request whose holder died holding the lease, then completes once", async () => {
    const task = await fixture();
    const effectId = await pendingRequest(task);
    const [leased] = await claimEffects(first.db, {
      limit: 1,
      effectIds: [effectId],
      kinds: ["agent_spawn_request"],
    });
    expect(leased?.id).toBe(effectId);
    await first.query(
      "update task_effects set lease_expires_at = now() - interval '1 second' where id = $1",
      [effectId],
    );

    expect(await sweepExpiredLeases(second.db, { limit: 10 })).toMatchObject({ rearmed: 1 });
    expect(await requestRow(effectId)).toMatchObject({ state: "pending", dispatched_at: null });

    const recovered = await sweepRequest(second.db, effectId);
    expect(recovered).toMatchObject({ claimed: 1, completed: 1 });
    expect(await requestRow(effectId)).toMatchObject({ state: "succeeded" });
    expect(await childCount(task.taskId)).toBe(1);
  });

  it("rolls back a stale holder's conversion after recovery hands its lease to another sweeper", async () => {
    const task = await fixture();
    const effectId = await pendingRequest(task);
    const entered = barrier();
    const mayConvert = barrier();
    const stalled = new Proxy(first.db, {
      get(source, property, receiver): unknown {
        if (property !== "transaction") return Reflect.get(source, property, receiver);
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
          entered.release();
          await mayConvert.wait;
          return first.db.transaction((tx) => body(tx as never));
        };
      },
    }) as AppDb;

    const stale = sweepRequest(stalled, effectId);
    await entered.wait;
    await first.query(
      "update task_effects set lease_expires_at = now() - interval '1 second' where id = $1",
      [effectId],
    );
    expect(await sweepExpiredLeases(second.db, { limit: 10 })).toMatchObject({ rearmed: 1 });
    expect(await sweepRequest(second.db, effectId)).toMatchObject({ claimed: 1, completed: 1 });
    expect(await childCount(task.taskId)).toBe(1);

    mayConvert.release();
    expect(await stale).toMatchObject({ claimed: 1, completed: 0 });
    expect(await requestRow(effectId)).toMatchObject({ state: "succeeded" });
    expect(await childCount(task.taskId)).toBe(1);
  });
});
