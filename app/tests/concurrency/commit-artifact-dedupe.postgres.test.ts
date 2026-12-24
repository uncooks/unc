import {
  connectTestRuntime,
  seedRuntimeAuthorityGates,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
/**
 * The commit-artifact dedupe under contention.
 *
 * A coordinator that merges a worker branch reports every commit the worker's
 * monitor already reported, under identical shas. The handler skips the second
 * report by looking for an existing `type='commit'` artifact with that sha —
 * The lifecycle/card boundary locks the shared task before either agent row.
 * The holder session parks on that task row, writes the sibling artifact, and
 * commits. The handler must then see the committed row and skip its insert.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { WebSocket } from "ws";
import { agents, events, runtimes, taskCardChanges, taskEffects, tasks } from "@/server/db/schema";
import { setTestDb } from "@/server/db/client";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import type { JsonValue } from "@/lib/json-value";
import { taskEntityLazySliceEnum } from "@/lib/task-entity-frame";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import * as runtimeCommands from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import {
  armCommitArtifactReconcileForBaseChange,
  rearmPartialCommitArtifactReconcilesInTransaction,
} from "@/server/task-state/effects/commit-artifact-reconcile";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { TASK_ENTITY_FIELDS } from "@/server/task-state/entity-dependencies";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { testSignalContext } from "../helpers/runtime-signal";
import { contentionAccounting, contentionRetryTime } from "../helpers/postgres-task-state";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

interface CountRow {
  n: string;
  [key: string]: string;
}

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

function taskEntityFrames(socket: MockWebSocket): {
  fromVersion: number | null | undefined;
  toVersion: number;
  entity: Record<string, JsonValue>;
  lazySlices: string[];
  actions: string[];
}[] {
  return socket.sentMessages
    .map(
      (message) =>
        JSON.parse(message) as {
          type?: string;
          fromVersion?: number | null;
          toVersion?: number;
          entity?: Record<string, JsonValue>;
          lazySlices?: string[];
          actions?: string[];
        },
    )
    .filter((message) => message.type === "TaskEntityChanged")
    .map((message) => ({
      fromVersion: message.fromVersion,
      toVersion: Number(message.toVersion),
      entity: message.entity ?? {},
      lazySlices: message.lazySlices ?? [],
      actions: message.actions ?? [],
    }));
}

const waitForPush = () => new Promise<void>((resolve) => setTimeout(resolve, 300));

function errorChainMessages(error: Error | null): string[] {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    messages.push(current.message);
    current = current.cause instanceof Error ? current.cause : null;
  }
  return messages;
}

describePostgres("commit artifact dedupe under a concurrent sibling report", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let holder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "commit-dedupe", schema: { kind: "app" } });
    session = await env.session("commit signal handler");
    holder = await env.session("sibling agent");
    setTestDb(session.db);
  }, 120_000);

  beforeEach(() => {
    resetUiHubForTests();
  });

  afterAll(async () => {
    resetUiHubForTests();
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const scaffold = await scaffoldTask(session.db, {
      freezeGitExecution: true,
      withWorker: true,
      taskStatus: "running",
      taskSlug: `commit-dedupe-${crypto.randomUUID().slice(0, 8)}`,
    });
    const runtimeId = `runtime-${crypto.randomUUID()}`;
    await session.db.insert(runtimes).values({
      id: runtimeId,
      accountId: scaffold.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
    });
    await seedRuntimeAuthorityGates(session.db);
    const connectionId = crypto.randomUUID();
    const spawnIncarnationId = crypto.randomUUID();
    await session.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        lastUsageProbeAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(session.db, runtimeId, { epoch: crypto.randomUUID(), sequence: 0 });
    await session.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
    await session.db
      .update(agents)
      .set({ runtimeId, executionGeneration: 0, turnIncarnationId: spawnIncarnationId })
      .where(eq(agents.id, scaffold.coordinator.id));
    if (scaffold.worker) {
      await session.db
        .update(agents)
        .set({ runtimeId, executionGeneration: 0, turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, scaffold.worker.id));
    }
    await seedAgentLifecycleProjection(session.db, scaffold.coordinator.id);
    if (scaffold.worker) await seedAgentLifecycleProjection(session.db, scaffold.worker.id);
    return {
      scaffold,
      runtimeId,
      connectionId,
      spawnIncarnationId,
      authority: sessionAuthority(runtimeId, connectionId, 1),
    };
  }

  function commitSignal(agentId: number, sha: string, spawnIncarnationId: string) {
    return {
      type: "CommitDetected" as const,
      agentId: String(agentId),
      executionGeneration: 0,
      spawnIncarnationId,
      sha,
      branch: "unc/commit-dedupe-1/coordinator",
      message: "shared work",
      changedFiles: [],
      observedAt: new Date().toISOString(),
    };
  }

  async function commitArtifactCount(taskId: string, sha: string): Promise<number> {
    const rows = await env.readCommitted<CountRow>(
      `SELECT count(*)::text AS n FROM artifacts
        WHERE task_id = $1 AND type = 'commit' AND ref_data->>'sha' = $2`,
      [taskId, sha],
    );
    return Number(rows[0]?.n ?? "0");
  }

  async function cardState(taskId: string) {
    const [task] = await session.db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    const journal = await session.db
      .select({ cardChangeSeq: taskCardChanges.cardChangeSeq })
      .from(taskCardChanges)
      .where(eq(taskCardChanges.taskId, taskId));
    return { cardChangeSeq: task?.cardChangeSeq ?? 0, journalCount: journal.length };
  }

  async function reducerProjection(taskId: string): Promise<Record<string, JsonValue>> {
    const projection = await session.db.transaction((tx) =>
      recomputeTaskEntityFields(tx, taskId, {
        entityFields: TASK_ENTITY_FIELDS,
        internalFields: [],
      }),
    );
    if (!projection) throw new Error("task entity projection missing");
    const entity = { ...projection.entity };
    delete entity.version;
    return JSON.parse(JSON.stringify(entity)) as Record<string, JsonValue>;
  }

  function observeTask(f: Awaited<ReturnType<typeof fixture>>): MockWebSocket {
    const socket = new MockWebSocket();
    registerUiTaskSubscriber(f.scaffold.taskId, asWs(socket), "verbose", {
      membershipId: f.scaffold.membershipId,
      accountId: f.scaffold.accountId,
      userId: f.scaffold.userId,
      projectId: f.scaffold.projectId,
    });
    return socket;
  }

  async function walkFixture() {
    const f = await fixture();
    const { taskId, coordinator } = f.scaffold;
    const branch = "unc/commit-dedupe-1/coordinator";
    const epoch = crypto.randomUUID();
    const authority = registerStubRuntimeSocket(f.runtimeId, []);
    await connectTestRuntime(session.db, f.runtimeId, { session: authority });
    await setRuntimeStateStream(session.db, f.runtimeId, { epoch, sequence: 0 });
    await session.db.update(tasks).set({ baseBranch: "main" }).where(eq(tasks.id, taskId));
    await session.db
      .update(agents)
      .set({ branchName: branch })
      .where(eq(agents.id, coordinator.id));
    const walks = (reader: PostgresSession = session) =>
      reader.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, taskId),
            eq(taskEffects.effectKind, "commit_artifact_reconcile"),
          ),
        );
    const observeHead = (head: string, sequence = 1) =>
      handleRuntimeSignal(
        {
          type: "WorktreeChanged",
          agentId: String(coordinator.id),
          executionGeneration: 0,
          spawnIncarnationId: f.spawnIncarnationId,
          dirty: false,
          changedFiles: [],
          uncommittedOnly: true,
          streamEpoch: epoch,
          stateSequence: sequence,
          observedAt: new Date().toISOString(),
          assignedBranch: branch,
          assignedBranchHead: head,
        },
        testSignalContext({
          runtimeId: f.runtimeId,
          connectionId: authority.connectionId,
          sessionAuthority: authority,
          signalId: crypto.randomUUID(),
        }),
      );
    return { taskId, coordinator, projectId: f.scaffold.projectId, branch, observeHead, walks };
  }

  it.each(["project", "task"] as const)(
    "re-arms an unsent commit walk before its %s lock is released and applies a fresh reply",
    async (heldOwner) => {
      const { taskId, projectId, coordinator, branch, observeHead, walks } = await walkFixture();
      const head = "b".repeat(40);
      await observeHead(head);
      const effect = must((await walks())[0], "missing commit reconcile intent");
      const accounting = await contentionAccounting(session, effect.id, coordinator.id);
      const denied = barrier();
      const observed = instrumentPostgresPool(session.db.$client);
      let refusal: Error | undefined;
      let sends = 0;
      const mock = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
        async (...args) => {
          expect(args[1]).toMatchObject({ type: "ListBranchCommits", branch });
          try {
            await runSendBoundary(args, () => {
              sends += 1;
            });
          } catch (error) {
            if (error instanceof Error) refusal = error;
            denied.release();
            throw error;
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: ulid(),
            accepted: true,
            result: {
              resolvedHead: head,
              commits: [{ sha: head, message: "reconciled head", key: "patch-key" }],
              known: [],
              baseless: false,
            },
          };
        },
      );
      let sweep: ReturnType<typeof runEffectSweep> | undefined;
      try {
        await holder.query("BEGIN");
        if (heldOwner === "project")
          await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
            projectId,
          ]);
        else await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [taskId]);
        observed.start();
        sweep = runEffectSweep(session.db, { effectIds: [effect.id] });
        const drained = Promise.allSettled([sweep]);
        await Promise.race([
          denied.wait,
          sweep.then(() => {
            throw new Error("commit reconcile settled before certifying refusal");
          }),
        ]);
        expect(refusal).toBeInstanceOf(UnsentDispatchContentionError);
        expect(refusal).toMatchObject({
          cause: {
            code: "55P03",
            site: heldOwner === "project" ? "project row" : "repository runtime task",
          },
        });
        expect(refusal?.cause).toBeInstanceOf(RowLockBusyError);
        expect(
          rolledBackSkip(observed.queries, (sql) =>
            heldOwner === "project"
              ? /from "projects".*for share skip locked/i.test(sql)
              : /from "tasks".*for (?:share|no key update) skip locked/i.test(sql),
          ),
        ).toBeDefined();
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        expect(sends).toBe(0);
        expect(await commitArtifactCount(taskId, head)).toBe(0);
        expect(await completeWhileHeld(sweep)).toMatchObject({ claimed: 1, failed: 0 });
        await drained;
        await holder.query("ROLLBACK");
        expect(await contentionAccounting(session, effect.id, coordinator.id)).toEqual(accounting);
        const [pending] = await session.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id));
        expect(pending).toMatchObject({
          state: "pending",
          target: effect.target,
          payload: effect.payload,
        });
        expect(
          await runEffectSweep(session.db, {
            effectIds: [effect.id],
            now: await contentionRetryTime(session, effect.id),
          }),
        ).toMatchObject({ claimed: 1, completed: 1, failed: 0 });
        const [settled] = await session.db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id));
        expect(settled?.state).toBe("succeeded");
        expect(sends).toBe(1);
        expect(await commitArtifactCount(taskId, head)).toBe(1);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        await Promise.allSettled([sweep]);
        mock.mockRestore();
        observed.restore();
      }
    },
  );

  async function completeWhileHeld<T>(operation: Promise<T>) {
    const blocked = env.waitUntilBlocked(session, { operation }).then(
      (pids) => {
        throw new Error(`commit walk waited on held owner: ${pids.join(", ")}`);
      },
      () => operation,
    );
    return Promise.race([operation, blocked]);
  }

  function acknowledgeWalk(head: string, sha = head) {
    return {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck" as const,
      commandId: ulid(),
      accepted: true,
      result: {
        resolvedHead: head,
        commits: [{ sha, message: "reconciled commit", key: sha }],
        known: [],
        baseless: false,
      },
    };
  }

  it("closes a superseded commit walk before the task lock is released", async () => {
    const f = await walkFixture();
    await f.observeHead("a".repeat(40));
    const old = must((await f.walks())[0], "missing old walk");
    await f.observeHead("b".repeat(40), 2);
    const newer = must(
      (await f.walks()).find((walk) => walk.id !== old.id),
      "missing newer walk",
    );
    const mock = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
      async (...args) => {
        await runSendBoundary(args);
        return acknowledgeWalk("b".repeat(40));
      },
    );
    let sweep: ReturnType<typeof runEffectSweep> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.taskId]);
      sweep = runEffectSweep(session.db, { effectIds: [old.id] });
      expect(await completeWhileHeld(sweep)).toMatchObject({ claimed: 1, completed: 1 });
      expect(
        (
          await env.readCommitted("SELECT state, last_error FROM task_effects WHERE id = $1", [
            old.id,
          ])
        )[0],
      ).toEqual({
        state: "succeeded",
        last_error: "superseded by a newer branch walk",
      });
      expect(mock).not.toHaveBeenCalled();
      expect(
        (await env.readCommitted("SELECT state FROM task_effects WHERE id = $1", [newer.id]))[0],
      ).toEqual({ state: "pending" });
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([sweep]);
      mock.mockRestore();
    }
  });

  async function fetchWalk(f: Awaited<ReturnType<typeof walkFixture>>) {
    return holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id = ${f.taskId} FOR NO KEY UPDATE`);
      return rearmPartialCommitArtifactReconcilesInTransaction(tx, f.taskId);
    });
  }

  it("refuses a commit walk if a newer same-head walk is armed between the early check and send", async () => {
    const f = await walkFixture();
    const head = "a".repeat(40);
    await f.observeHead(head);
    const old = must((await f.walks())[0], "missing leased walk");
    const reached = barrier();
    const proceed = barrier();
    const sent =
      vi.fn<(command: Parameters<typeof runtimeCommands.sendRuntimeCommand>[1]) => void>();
    const mock = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(
      async (...args) => {
        reached.release();
        await proceed.wait;
        await runSendBoundary(args, () => {
          sent(args[1]);
        });
        return acknowledgeWalk(head);
      },
    );
    const sweep = runEffectSweep(session.db, { effectIds: [old.id] });
    const drained = Promise.allSettled([sweep]);
    try {
      await Promise.race([
        reached.wait,
        sweep.then(() => {
          throw new Error("walk settled before the send fence");
        }),
      ]);
      expect(await fetchWalk(f)).toBe(1);
      const newer = must(
        (await f.walks(holder)).find((walk) => walk.id !== old.id),
        "missing fetch walk",
      );
      expect(newer).toMatchObject({ state: "pending", target: old.target });
      proceed.release();
      expect(await sweep).toMatchObject({ claimed: 1, completed: 1 });
      expect(sent).not.toHaveBeenCalled();
      expect((await f.walks()).find((walk) => walk.id === old.id)).toMatchObject({
        state: "succeeded",
        lastError: "superseded by a newer branch walk",
      });
      expect(await runEffectSweep(session.db, { effectIds: [newer.id] })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(sent).toHaveBeenCalledOnce();
      expect(await commitArtifactCount(f.taskId, head)).toBe(1);
    } finally {
      proceed.release();
      await drained;
      mock.mockRestore();
    }
  });

  it.each(["base change", "fetch"] as const)(
    "orders a same-head %s walk by arming order, not transaction start",
    async (kind) => {
      const f = await walkFixture();
      const head = "a".repeat(40);
      const freshSha = "c".repeat(40);
      const begun = barrier();
      const arm = barrier();
      const reached = barrier();
      const proceed = barrier();
      const sent =
        vi.fn<(command: Parameters<typeof runtimeCommands.sendRuntimeCommand>[1]) => void>();
      const arming = holder.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT now()`);
        begun.release();
        await arm.wait;
        await tx.execute(sql`SELECT id FROM tasks WHERE id = ${f.taskId} FOR NO KEY UPDATE`);
        if (kind === "fetch")
          return rearmPartialCommitArtifactReconcilesInTransaction(tx, f.taskId);
        await tx.update(tasks).set({ baseBranch: "release" }).where(eq(tasks.id, f.taskId));
        return Number(
          await armCommitArtifactReconcileForBaseChange(tx, {
            taskId: f.taskId,
            baseBranch: "release",
          }),
        );
      });
      const armed = Promise.allSettled([arming]);
      let firstSweep: ReturnType<typeof runEffectSweep> | undefined;
      const mock = checkedSpyOn(runtimeCommands, "sendRuntimeCommand")
        .mockImplementationOnce(async (...args) => {
          if (kind === "fetch") {
            reached.release();
            await proceed.wait;
          }
          await runSendBoundary(args, () => {
            sent(args[1]);
          });
          return acknowledgeWalk(head);
        })
        .mockImplementation(async (...args) => {
          await runSendBoundary(args, () => {
            sent(args[1]);
          });
          return acknowledgeWalk(head, freshSha);
        });
      try {
        await begun.wait;
        await f.observeHead(head);
        const first = must((await f.walks())[0], "missing original head walk");
        firstSweep = runEffectSweep(session.db, { effectIds: [first.id] });
        void Promise.allSettled([firstSweep]);
        if (kind === "base change") {
          expect(await firstSweep).toMatchObject({ completed: 1 });
          expect(sent).toHaveBeenCalledOnce();
        } else {
          await Promise.race([
            reached.wait,
            firstSweep.then(() => {
              throw new Error("original walk missed its send gate");
            }),
          ]);
          expect(sent).not.toHaveBeenCalled();
        }
        arm.release();
        expect(await arming).toBe(1);
        const later = must(
          (await f.walks(holder)).find((walk) => walk.id !== first.id),
          "missing later walk",
        );
        expect(later).toMatchObject({ state: "pending", target: first.target });
        expect(await runEffectSweep(holder.db, { effectIds: [later.id] })).toMatchObject({
          claimed: 1,
          completed: 1,
        });
        expect((await f.walks(holder)).find((walk) => walk.id === later.id)).toMatchObject({
          state: "succeeded",
          lastError: null,
        });
        expect(await commitArtifactCount(f.taskId, freshSha)).toBe(1);
        expect(sent).toHaveBeenCalledTimes(kind === "base change" ? 2 : 1);
        proceed.release();
        await firstSweep;
        expect(sent).toHaveBeenCalledTimes(kind === "base change" ? 2 : 1);
      } finally {
        arm.release();
        proceed.release();
        await armed;
        await Promise.allSettled([firstSweep]);
        mock.mockRestore();
      }
    },
  );

  it("blocks on the shared task row and then skips the commit a sibling wrote", async () => {
    const f = await fixture();
    const sha = "d".repeat(40);
    const taskId = f.scaffold.taskId;
    const baselineCard = await cardState(taskId);
    const socket = observeTask(f);

    // An ordinary artifact writer takes the owner task before the project serial.
    // The runtime handler must wait here instead of taking the serial first and
    // forming a cycle with that writer.
    await holder.query("BEGIN");
    const project = await holder.query<{ project_id: string }>(
      "SELECT project_id FROM tasks WHERE id = $1 FOR KEY SHARE",
      [taskId],
    );
    const projectId = project[0]?.project_id;
    if (!projectId) throw new Error("missing project owner");
    const serial = await holder.query<{ value: number }>(
      `INSERT INTO project_artifact_serials (project_id, value)
       VALUES ($1, 1)
       ON CONFLICT (project_id) DO UPDATE
       SET value = project_artifact_serials.value + 1
       RETURNING value`,
      [projectId],
    );
    const artifactSeq = serial[0]?.value;
    if (!artifactSeq) throw new Error("missing allocated artifact serial");

    const handled = handleRuntimeSignal(
      commitSignal(f.scaffold.coordinator.id, sha, f.spawnIncarnationId),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        sessionAuthority: f.authority,
      }),
    );

    expect(await env.waitUntilBlocked(session)).toContain(holder.pid);
    expect(await settleState(handled)).toBe("pending");

    await holder.query(
      `INSERT INTO artifacts (id, task_id, project_id, seq, agent_id, type, title, ref_data)
       VALUES ($1, $2, $3, $4, $5, 'commit', $6, jsonb_build_object('sha', $7::text, 'branch', $8::text, 'message', $6::text))`,
      [
        ulid(),
        taskId,
        projectId,
        artifactSeq,
        f.scaffold.worker?.id ?? f.scaffold.coordinator.id,
        "shared work",
        sha,
        "unc/commit-dedupe-1/worker",
      ],
    );
    await holder.query("COMMIT");

    await handled;
    await waitForPush();

    expect(await commitArtifactCount(taskId, sha)).toBe(1);
    expect(await cardState(taskId)).toEqual(baselineCard);
    expect(taskEntityFrames(socket)).toHaveLength(0);
    const created = await env.readCommitted<CountRow>(
      `SELECT count(*)::text AS n FROM events
        WHERE task_id = $1 AND event_type = 'ArtifactCreated'`,
      [taskId],
    );
    expect(Number(created[0]?.n ?? "0")).toBe(0);
  });

  it("writes the artifact once when nothing else holds the key", async () => {
    const f = await fixture();
    const sha = "e".repeat(40);
    const baselineCard = await cardState(f.scaffold.taskId);
    const socket = observeTask(f);

    await handleRuntimeSignal(
      commitSignal(f.scaffold.coordinator.id, sha, f.spawnIncarnationId),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.connectionId,
        sessionAuthority: f.authority,
      }),
    );
    await env.assertNotBlocked(session);
    await waitForPush();

    expect(await commitArtifactCount(f.scaffold.taskId, sha)).toBe(1);
    const committedCard = await cardState(f.scaffold.taskId);
    expect(committedCard.cardChangeSeq).toBeGreaterThan(baselineCard.cardChangeSeq);
    expect(committedCard.journalCount).toBeGreaterThan(baselineCard.journalCount);
    const entity = await reducerProjection(f.scaffold.taskId);
    expect(taskEntityFrames(socket)).toEqual([
      {
        fromVersion: null,
        toVersion: committedCard.cardChangeSeq,
        entity,
        lazySlices: taskEntityLazySliceEnum,
        actions: ["task.actions"],
      },
    ]);
    const committedFacts = await session.db
      .select({ eventType: events.eventType })
      .from(events)
      .where(eq(events.taskId, f.scaffold.taskId));
    expect(committedFacts.filter((row) => row.eventType === "CommitDetected")).toHaveLength(1);
    expect(committedFacts.filter((row) => row.eventType === "ArtifactCreated")).toHaveLength(1);
  });

  it("rolls back the artifact when lifecycle append fails", async () => {
    const f = await fixture();
    const sha = "f".repeat(40);
    const baselineCard = await cardState(f.scaffold.taskId);
    const socket = observeTask(f);
    const triggerName = `reject_commit_${crypto.randomUUID().replaceAll("-", "")}`;
    await holder.query(
      `CREATE FUNCTION ${triggerName}() RETURNS trigger AS $$
       BEGIN
         IF NEW.event_type = 'CommitDetected' THEN
           IF NOT EXISTS (
             SELECT 1 FROM artifacts
             WHERE task_id = NEW.task_id
               AND ref_data->>'sha' = NEW.payload->>'sha'
           ) THEN
             RAISE EXCEPTION 'commit artifact missing before lifecycle append';
           END IF;
           RAISE EXCEPTION 'injected commit lifecycle failure';
         END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    );
    await holder.query(
      `CREATE TRIGGER ${triggerName} BEFORE INSERT ON events
       FOR EACH ROW EXECUTE FUNCTION ${triggerName}()`,
    );
    try {
      const failure = await handleRuntimeSignal(
        commitSignal(f.scaffold.coordinator.id, sha, f.spawnIncarnationId),
        testSignalContext({
          runtimeId: f.runtimeId,
          connectionId: f.connectionId,
          sessionAuthority: f.authority,
        }),
      ).then(
        () => null,
        (error: Error) => error,
      );
      expect(errorChainMessages(failure)).toContain("injected commit lifecycle failure");
      await waitForPush();
      expect(await commitArtifactCount(f.scaffold.taskId, sha)).toBe(0);
      expect(await cardState(f.scaffold.taskId)).toEqual(baselineCard);
      expect(taskEntityFrames(socket)).toHaveLength(0);
      const lifecycle = await session.db
        .select({ eventType: events.eventType })
        .from(events)
        .where(eq(events.taskId, f.scaffold.taskId));
      expect(
        lifecycle.filter(
          (row) => row.eventType === "CommitDetected" || row.eventType === "ArtifactCreated",
        ),
      ).toHaveLength(0);
    } finally {
      await holder.query(`DROP TRIGGER IF EXISTS ${triggerName} ON events`);
      await holder.query(`DROP FUNCTION IF EXISTS ${triggerName}()`);
    }
  });
});
