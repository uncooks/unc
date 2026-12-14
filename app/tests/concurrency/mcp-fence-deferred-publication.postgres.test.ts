import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
/**
 * UI/task publications made inside the MCP mutation fence wait for its commit.
 *
 * `createAssignmentTodo` and `deliverOrQueueToAgent` open their own
 * transactions and publish when those return. Under the fence those are
 * savepoints, so publishing then would announce todo, SystemInput and task
 * entity frames for rows a later rollback removes. The fence's deferred-dispatch
 * scope queues them and sends them on the root handle after the commit.
 */
import type WebSocket from "ws";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { z } from "zod";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import { runAuthorizedUiTaskFanout } from "@/server/ui/membership-authority";
import {
  agents,
  appRelations,
  events,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import { armManualAgentReplacement } from "@/server/engine/manual-agent-replacement";
import type { UserSignal } from "@/lib/user-event-wire";
import { appendTaskEvent } from "@/server/engine/events";
import { answerQuestionAsUser } from "@/server/engine/todos";
import { mcpAskUser } from "@/server/engine/todo-create";
import { resolveTaskCard } from "@/server/engine/task-views";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  runRuntimeAgentExitFollowup,
  type RuntimeAgentExitFollowupOutcome,
} from "@/server/runtime/signals";
import { lockTaskCardMutation, recordTaskCardUpsert } from "@/server/task-state/card-publication";
import { taskCardWireFromProjection } from "@/server/task-state/card-projection";
import { resolveTaskState } from "@/server/task-state/resolve";
import { must } from "../helpers/assert";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import {
  BrowserPublications,
  browserMessageSchema,
  browserPublications,
  installBrowserPublications,
  type BrowserMessage,
  type BrowserPublicationPort,
} from "@/server/replica/browser";
import {
  appendPublicationTail,
  createPublicationBatch,
  currentPublicationBatch,
  finishPublicationBatch,
  runInPublicationBatch,
  type PublicationBatch,
} from "@/server/replica/publication-batch";
import {
  publicationGateTestHooks,
  publicationGateTimeouts,
  resetPublicationGatesForTests,
} from "@/server/replica/publication-gate";
import { ReplicaTransport, type ReplicaValue } from "@/server/replica/transport";
import {
  collectPostcommitPublication,
  collectPublicationGate,
  withDispatchCollection,
} from "@/server/scheduler/dispatch-collection";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { createAssignmentTodo } from "@/server/engine/todo-create";
import {
  withRuntimeMcpMutationFence,
  withRuntimeMcpMemoryMutationFence,
  withRuntimeMcpStagedMemoryMutationFence,
} from "@/server/mcp/mutation-authority";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import {
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { countCommitted } from "../helpers/postgres-task-state";
import { replicaTestNetwork } from "../helpers/replica";

const CONNECTION_ID = "deferred-publication-connection";
const MARKER_INSERT = /^\s*insert\s+into\s+"replica_publication_recoveries"/i;
const MARKER_DELETE = /^\s*delete\s+from\s+"replica_publication_recoveries"/i;

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) =>
      sessionAuthority(runtimeId, CONNECTION_ID, 1),
    ),
  });
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

interface Frame {
  type?: string;
  eventType?: string;
  id?: string;
  toVersion?: number;
}

/** Records each frame with the actor log length at send time. */
class RecordingSocket {
  readyState = 1;
  frames: { frame: Frame; logIndex: number }[] = [];

  constructor(private readonly log: readonly string[]) {}

  send(data: string): void {
    this.frames.push({ frame: JSON.parse(data) as Frame, logIndex: this.log.length });
  }

  kinds(): string[] {
    return this.frames.map(({ frame }) =>
      frame.eventType === undefined ? String(frame.type) : `event:${frame.eventType}`,
    );
  }
}

function asWs(socket: RecordingSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- test double for the hub's socket type
  return socket as unknown as WebSocket;
}

interface Fixture {
  s: ScaffoldResult;
  worker: { id: number; wireName: string };
  session: ResolvedMcpSession;
}

const CONTENT = "deferred publication assignment";

/** A wire card without its per-commit version stamps. */
function unversioned(card: object | null): object | null {
  if (card === null) return card;
  return Object.fromEntries(
    Object.entries(card).filter(([field]) => field !== "version" && field !== "updatedAt"),
  );
}

/** One assignment todo plus its queued input, the shape every fenced assign takes. */
async function assignAndQueue(db: AppDb, f: Fixture): Promise<void> {
  const created = await createAssignmentTodo(db, {
    taskId: f.s.taskId,
    assignerAgentId: f.s.coordinator.id,
    targetAgentId: f.worker.id,
    content: CONTENT,
    deliveryPayload: (seq) => `[assignment ${String(seq)}] ${CONTENT}`,
  });
  await deliverOrQueueToAgent(db, { ...created.delivery, forceQueue: true });
}

describePostgres("MCP mutation fence defers UI/task publications", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  const actorLog: string[] = [];
  let taskNumber = 900;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "mcp-fence-deferred-publication",
      schema: { kind: "app" },
    });
    seed = await env.session("deferred publication seeder");
    actor = await env.session("fenced mcp actor", {
      onQuery: (query) => {
        actorLog.push(query);
      },
    });
  }, 180_000);

  afterAll(async () => {
    resetUiHubForTests();
    await env.destroy();
  });

  beforeEach(() => {
    actorLog.length = 0;
    resetUiHubForTests();
  });

  /** A running task on a connected runtime with an idle worker. */
  async function fixture(taskKind: "regular" | "manager" = "regular"): Promise<Fixture> {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      withWorker: true,
      workerState: "idle",
      coordinatorState: "working",
      taskNumber,
      taskSlug: `deferred-publication-${String(taskNumber)}`,
    });
    if (taskKind === "manager")
      await seed.db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, s.taskId));
    const worker = s.worker;
    if (!worker) throw new Error("scaffold worker missing");
    const runtimeId = `deferred-publication-${ulid().toLowerCase()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: CONNECTION_ID,
      activeConnectionSeq: 1,
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    await seed.db
      .update(agents)
      .set({ runtimeId, sessionId: crypto.randomUUID(), sessionProvisional: false, pid: null })
      .where(eq(agents.id, worker.id));
    const session = buildMcpSession(s, "coordinator", { runtimeId, requirePlanApproval: false });
    return { s, worker, session: { ...session, taskKind } };
  }

  function observe(f: Fixture): { ui: RecordingSocket; user: RecordingSocket } {
    const identity = {
      membershipId: f.s.membershipId,
      accountId: f.s.accountId,
      userId: f.s.userId,
      projectId: f.s.projectId,
    };
    const ui = new RecordingSocket(actorLog);
    const user = new RecordingSocket(actorLog);
    registerUiTaskSubscriber(f.s.taskId, asWs(ui), "verbose", identity);
    registerUserSubscriber(identity, asWs(user));
    return { ui, user };
  }

  async function committedCursor(taskId: string): Promise<number | null> {
    const [row] = await env.readCommitted<{ card_change_seq: number | null }>(
      "SELECT card_change_seq::int AS card_change_seq FROM tasks WHERE id = $1",
      [taskId],
    );
    return row?.card_change_seq ?? null;
  }

  async function committedWrites(f: Fixture): Promise<{ todos: number; inputs: number }> {
    return {
      todos: await countCommitted(env, "todos", "task_id = $1 AND content = $2", [
        f.s.taskId,
        CONTENT,
      ]),
      inputs: await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [
        f.worker.id,
      ]),
    };
  }

  it("waits for the normal-work project before attempting any MCP publication", async () => {
    const f = await fixture();
    const sockets = observe(f);
    const holder = await env.session("MCP project blocker");
    const observed = instrumentPostgresPool(actor.db.$client);
    let work: Promise<void> | undefined;
    let attempts = 0;
    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [
        f.s.projectId,
      ]);
      observed.start();
      work = withRuntimeMcpMutationFence(
        actor.db,
        f.session,
        "assign",
        async (tx) => {
          attempts += 1;
          await assignAndQueue(tx, f);
        },
        { projectLock: "no key update" },
      );
      const drained = Promise.allSettled([work]);
      expect(await env.waitUntilBlocked(actor, { operation: work })).toContain(holder.pid);
      const probe = observed.queries.find(
        (q) => /for no key update of "projects"$/i.test(q.sql) && q.completedAt === undefined,
      );
      expect(probe).toBeDefined();
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      expect(attempts).toBe(0);
      expect(await committedWrites(f)).toEqual({ todos: 0, inputs: 0 });
      expect(sockets.ui.frames).toEqual([]);
      expect(sockets.user.frames).toEqual([]);
      await holder.query("ROLLBACK");
      await work;
      await drained;
      expect(
        observed.queries.some((q) => q.kind === "commit" && q.transaction === probe?.transaction),
      ).toBe(true);
      expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      expect(attempts).toBe(1);
      expect(await committedWrites(f)).toEqual({ todos: 1, inputs: 1 });
      expect(sockets.ui.kinds().filter((kind) => kind === "event:SystemInput")).toHaveLength(1);
    } finally {
      await holder.query("ROLLBACK");
      if (work) await Promise.allSettled([work]);
      observed.restore();
      await holder.end();
    }
  });

  it("retries a busy nested lifecycle owner as a fresh whole MCP transaction without phantom publications", async () => {
    const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
    const { markOutboxBearingTx, outboxCallerBoundary } =
      await import("@/server/integrations/outbound/errors");
    const f = await fixture();
    const sockets = observe(f);
    let attempts = 0;
    const transactions: string[] = [];
    await withRuntimeMcpMutationFence(actor.db, f.session, "assign", async (tx) => {
      attempts++;
      const result = await tx.execute(sql`SELECT txid_current()::text AS id`);
      transactions.push(String(result.rows[0]?.id));
      await assignAndQueue(tx, f);
      markOutboxBearingTx(tx);
      if (attempts === 1) {
        expect(sockets.ui.frames).toEqual([]);
        expect(sockets.user.frames).toEqual([]);
        await outboxCallerBoundary(() => Promise.reject(new LifecyclePolicyBusyError()));
      }
    });
    expect(attempts).toBe(2);
    expect(new Set(transactions).size).toBe(2);
    expect(await committedWrites(f)).toEqual({ todos: 1, inputs: 1 });
    expect(sockets.ui.kinds().filter((kind) => kind === "event:SystemInput")).toHaveLength(1);
  });

  it.each(["disabled", "once", "exhausted"] as const)(
    "retries stop-agent terminal leases only across root rollbacks: %s",
    async (mode) => {
      const f = await fixture();
      const sockets = observe(f);
      let attempts = 0;
      const transactions: string[] = [];
      const clocks: string[] = [];
      const postCommit = vi.fn(() => Promise.resolve());
      const clock = useFakeContentionClock();
      const operation = withRuntimeMcpMutationFence(
        actor.db,
        f.session,
        "stop_agent",
        async (tx) => {
          attempts += 1;
          const result = await tx.execute(
            sql`SELECT txid_current()::text AS id, now()::text AS clock`,
          );
          transactions.push(String(result.rows[0]?.id));
          clocks.push(String(result.rows[0]?.clock));
          await assignAndQueue(tx, f);
          expect(sockets.ui.frames).toEqual([]);
          expect(sockets.user.frames).toEqual([]);
          if (attempts === 1 || mode === "exhausted")
            throw new TaskTerminalLeaseBusyError(f.s.taskId);
        },
        { retryTerminalLease: mode !== "disabled", postCommit },
      );
      try {
        if (mode === "once") await operation;
        else await expect(operation).rejects.toBeInstanceOf(TaskTerminalLeaseBusyError);
      } finally {
        clock.restore();
      }
      expect(attempts).toBe(mode === "disabled" ? 1 : mode === "once" ? 2 : SHARED_POLICY_ATTEMPTS);
      expect(new Set(transactions).size).toBe(attempts);
      expect(new Set(clocks).size).toBe(attempts);
      expect(await committedWrites(f)).toEqual(
        mode === "once" ? { todos: 1, inputs: 1 } : { todos: 0, inputs: 0 },
      );
      expect(postCommit).toHaveBeenCalledTimes(mode === "once" ? 1 : 0);
      expect(sockets.ui.kinds().filter((kind) => kind === "event:SystemInput")).toHaveLength(
        mode === "once" ? 1 : 0,
      );
      if (mode !== "once") expect(sockets.user.frames).toEqual([]);
    },
  );

  it.each(["ordinary", "shared-memory", "staged-memory"] as const)(
    "%s fence publishes nothing on rollback and the same frames after commit",
    async (kind) => {
      const fence = (db: AppDb, session: ResolvedMcpSession, body: (tx: AppDb) => Promise<void>) =>
        kind === "shared-memory"
          ? withRuntimeMcpMemoryMutationFence(
              db,
              session,
              "update_memory",
              () => Promise.resolve({ value: null }),
              body,
            )
          : kind === "staged-memory"
            ? withRuntimeMcpStagedMemoryMutationFence(db, session, body, () => Promise.resolve())
            : withRuntimeMcpMutationFence(db, session, "assign", body);
      // Baseline: the same body outside any fence publishes as each helper commits.
      const baseline = await fixture(kind === "shared-memory" ? "manager" : "regular");
      const baselineSockets = observe(baseline);
      await assignAndQueue(actor.db, baseline);
      // The todo insert's and the input queue's entity versions publish before
      // the drawn SystemInput transcript frame: inside the fence's one commit
      // the keyed `task-entity:*` publications run before `task-event:*`.
      const uiOrder = ["TaskEntityChanged", "TaskEntityChanged", "event:SystemInput"];
      expect(baselineSockets.ui.kinds()).toEqual(uiOrder);
      const expectedUser = baselineSockets.user.kinds();
      expect(expectedUser.length).toBeGreaterThan(0);

      const f = await fixture(kind === "shared-memory" ? "manager" : "regular");
      const sockets = observe(f);
      const cursorBefore = await committedCursor(f.s.taskId);

      actorLog.length = 0;
      await expect(
        fence(actor.db, f.session, async (tx) => {
          await assignAndQueue(tx, f);
          throw new Error("body failed after writing");
        }),
      ).rejects.toThrow("body failed after writing");

      expect(sockets.ui.frames).toEqual([]);
      expect(sockets.user.frames).toEqual([]);
      expect(await committedWrites(f)).toEqual({ todos: 0, inputs: 0 });
      expect(await committedCursor(f.s.taskId)).toBe(cursorBefore);
      // No post-image of the rolled-back version stays resident: the next commit
      // reuses that version, and a resident copy would swallow its frame.
      const resident = getTaskEntityStore().get(f.s.taskId)?.entity.version ?? null;
      if (resident !== null) expect(resident).toBeLessThanOrEqual(cursorBefore ?? 0);

      actorLog.length = 0;
      await fence(actor.db, f.session, (tx) => assignAndQueue(tx, f));

      expect(await committedWrites(f)).toEqual({ todos: 1, inputs: 1 });
      expect(sockets.ui.kinds()).toEqual(uiOrder);
      const versions = sockets.ui.frames
        .map(({ frame }) => frame)
        .filter((frame) => frame.type === "TaskEntityChanged")
        .map((frame) => frame.toVersion ?? 0);
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
      // The baseline's helpers commit separately, one card each; the fence is
      // one commit, whose publication group coalesces the task's card into one
      // signal after its entity frames.
      expect(expectedUser.filter((kind) => kind === "taskCardChanged").length).toBeGreaterThan(1);
      expect(sockets.user.kinds()).toEqual([
        ...expectedUser.filter((kind) => kind !== "taskCardChanged"),
        "taskCardChanged",
      ]);

      // Every frame left after the fenced transaction committed.
      const commitIndex = actorLog.indexOf("commit");
      expect(commitIndex).toBeGreaterThan(actorLog.indexOf("begin"));
      for (const { logIndex } of [...sockets.ui.frames, ...sockets.user.frames]) {
        expect(logIndex).toBeGreaterThan(commitIndex);
      }

      // The frames describe committed state.
      const systemInputs = sockets.ui.frames
        .map(({ frame }) => frame)
        .filter((frame) => frame.eventType === "SystemInput");
      expect(systemInputs).toHaveLength(1);
      expect(
        await countCommitted(env, "events", "id = $1 AND task_id = $2", [
          String(systemInputs[0]?.id),
          f.s.taskId,
        ]),
      ).toBe(1);
      const entityFrames = sockets.ui.frames
        .map(({ frame }) => frame)
        .filter((frame) => frame.type === "TaskEntityChanged");
      expect(entityFrames.at(-1)?.toVersion).toBe(await committedCursor(f.s.taskId));
    },
  );

  /**
   * One commit, one publication group: each root transaction prepares its own
   * recovery marker before COMMIT, broadcasts only after it, and deletes the
   * marker after its last entry, whatever scope or ambient batch encloses it.
   */
  describe("root commit publication groups", () => {
    interface Broadcast {
      accountId: string | undefined;
      batch: PublicationBatch | undefined;
      markers: string[];
      deadline: number | undefined;
      /** Traced query count when the broadcast was issued. */
      at: number;
      /** Markers another connection could read at that moment. */
      committed: string[];
      value: ReplicaValue;
    }

    let pool: Pool;
    let traced: ReturnType<typeof instrumentPostgresPool>;
    let db: AppDb;
    let transport: ReplicaTransport;
    let port: BrowserPublications;
    let previous: BrowserPublicationPort;
    const broadcasts: Broadcast[] = [];
    const recoveries: string[][] = [];
    let onBroadcast: ((accountId: string | undefined) => Promise<void> | undefined) | undefined;

    const notice = (accountId: string): BrowserMessage => ({ type: "notices", accountId });
    const inserts = () => traced.queries.filter((q) => MARKER_INSERT.test(q.sql));
    const deletes = () => traced.queries.filter((q) => MARKER_DELETE.test(q.sql));
    const sent = (accountId: string): Broadcast => {
      const found = broadcasts.find((b) => b.accountId === accountId);
      if (!found) throw new Error(`no broadcast for ${accountId}`);
      return found;
    };

    async function markerRows(): Promise<string[]> {
      const rows = await env.readCommitted<{ id: string }>(
        "SELECT id FROM replica_publication_recoveries ORDER BY id",
      );
      return rows.map((row) => row.id);
    }

    /** A root transaction that writes nothing but registers one notice publication. */
    async function commit(accountId: string): Promise<void> {
      await db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        await port.publishInTransaction(tx, notice(accountId));
      });
    }

    function held() {
      const entered = Promise.withResolvers<null>();
      const release = Promise.withResolvers<null>();
      return {
        entered: entered.promise,
        hook: async () => {
          entered.resolve(null);
          await release.promise;
        },
        release: () => {
          release.resolve(null);
        },
        fail: (error: Error) => {
          release.reject(error);
        },
      };
    }

    function accountOf(value: ReplicaValue): string | undefined {
      return typeof value === "object" &&
        value !== null &&
        "accountId" in value &&
        typeof value.accountId === "string"
        ? value.accountId
        : undefined;
    }

    beforeAll(async () => {
      pool = env.pool(4);
      traced = instrumentPostgresPool(pool);
      db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
      transport = new ReplicaTransport(replicaTestNetwork().endpoint().io);
      await transport.start();
      const broadcast = transport.broadcast.bind(transport);
      transport.broadcast = async (topic, value, deadline, lane) => {
        if (topic === "browser-recovery" && typeof value === "object" && value && "ids" in value)
          recoveries.push(z.array(z.string()).parse(value.ids));
        if (topic === "browser") {
          const batch = currentPublicationBatch();
          const at = traced.queries.length;
          const accountId = accountOf(value);
          broadcasts.push({
            accountId,
            batch,
            markers: [...(batch?.markerIds ?? [])],
            deadline,
            at,
            committed: await markerRows(),
            value,
          });
          await onBroadcast?.(accountId);
        }
        return broadcast(topic, value, deadline, lane);
      };
      port = new BrowserPublications(db, transport, {
        deliver: () => Promise.resolve(),
        pty: () => undefined,
        reconnect: () => undefined,
        localPtyViewers: () => [],
      });
      previous = browserPublications();
      installBrowserPublications(port);
    });

    afterAll(async () => {
      installBrowserPublications(previous);
      await port.close();
      await transport.close();
    });

    beforeEach(async () => {
      broadcasts.length = 0;
      recoveries.length = 0;
      onBroadcast = undefined;
      resetPublicationGatesForTests();
      await env.readCommitted("DELETE FROM replica_publication_recoveries");
      traced.queries.length = 0;
      traced.start();
    });

    afterEach(() => {
      traced.stop();
      resetPublicationGatesForTests();
    });

    it("a failed broadcast keeps its group's marker, and recovery republishes it", async () => {
      onBroadcast = () => Promise.reject(new Error("replica transport down"));
      await commit("acct-lost");

      const kept = await markerRows();
      expect(kept).toHaveLength(1);
      expect(sent("acct-lost").markers).toEqual(kept);
      expect(deletes()).toHaveLength(0);

      await env.readCommitted(
        "UPDATE replica_publication_recoveries SET deadline = now() - interval '1 second'",
      );
      await port.recover();
      expect(recoveries).toEqual([kept]);
      expect(await markerRows()).toEqual([]);
    });

    it("a membership fanout failing in the flush transaction keeps the marker, and recovery republishes", async () => {
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const fanout = (fail: boolean) => (root: AppDb) =>
        runAuthorizedUiTaskFanout(root, ulid(), [
          {
            identity: { membershipId: ulid(), accountId: "a", userId: "u", projectId: "p" },
            send: () => undefined,
            reject: () => {
              if (fail) throw new Error("membership fanout connection lost");
            },
          },
        ]);
      const commitWithFanout = (accountId: string, fail: boolean) =>
        db.transaction(async (tx) => {
          await port.publishInTransaction(tx, notice(accountId));
          deferPublication("membership fanout", fanout(fail));
        });
      try {
        await commitWithFanout("acct-fanout-lost", true);
        expect(sent("acct-fanout-lost").markers).toHaveLength(1);
        const kept = await markerRows();
        expect(kept).toEqual(sent("acct-fanout-lost").markers);
        expect(deletes()).toHaveLength(0);

        await env.readCommitted(
          "UPDATE replica_publication_recoveries SET deadline = now() - interval '1 second'",
        );
        await port.recover();
        expect(recoveries).toEqual([kept]);
        expect(await markerRows()).toEqual([]);

        // A flushed group's DELETE is the last statement of its fanout transaction.
        traced.queries.length = 0;
        await commitWithFanout("acct-fanout-sent", false);
        expect(await markerRows()).toEqual([]);
        const [cleanup] = deletes();
        const flush = traced.queries.filter(
          (q) => q.transaction !== null && q.transaction === cleanup?.transaction,
        );
        expect(flush.at(-2)).toBe(cleanup);
        expect(flush.at(-1)?.kind).toBe("commit");
        expect(flush.some((q) => q.sql.includes('"members"'))).toBe(true);
      } finally {
        warnings.mockRestore();
      }
    });

    it("a group flushed past its marker deadline publishes under a fresh marker id", async () => {
      const realNow = Date.now.bind(Date);
      let skew = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
      try {
        await db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          collectPostcommitPublication(tx, "late", async (root) => {
            skew = 11_000;
            await port.publish(root, notice("acct-late"));
          });
        });
      } finally {
        clock.mockRestore();
      }

      const late = sent("acct-late");
      expect(late.markers).toHaveLength(2);
      expect(new Set(late.markers).size).toBe(2);
      // The first marker committed with the root; the refresh is its own statement.
      expect(inserts().map((q) => q.transaction === null)).toEqual([false, true]);
      expect(late.deadline).toBeGreaterThan(realNow() + 11_000);
      expect(deletes()).toHaveLength(1);
      expect(await markerRows()).toEqual([]);
    });

    it("independent commits in one scope publish as independent groups", async () => {
      await withDeferredSpawnDispatch(db, async () => {
        await commit("acct-scope-a");
        await commit("acct-scope-b");
        // The scope owns the flush: nothing is broadcast before it ends.
        expect(broadcasts).toEqual([]);
      });

      const a = sent("acct-scope-a");
      const b = sent("acct-scope-b");
      expect(a.markers).toHaveLength(1);
      expect(b.markers).toHaveLength(1);
      expect(a.markers).not.toEqual(b.markers);
      expect(a.batch).not.toBe(b.batch);
      const markerTxs = inserts().map((q) => q.transaction);
      expect(markerTxs).toHaveLength(2);
      expect(markerTxs.every((tx) => tx !== null)).toBe(true);
      expect(new Set(markerTxs).size).toBe(2);
      expect(deletes()).toHaveLength(2);
      expect(await markerRows()).toEqual([]);
    });

    it("a group that fails after a later group succeeded keeps only its own marker", async () => {
      const a = held();
      onBroadcast = (accountId) => (accountId === "acct-a" ? a.hook() : undefined);
      const committedA = commit("acct-a");
      await a.entered;

      await commit("acct-b");
      const markerA = sent("acct-a").markers;
      expect(await markerRows()).toEqual(markerA);

      a.fail(new Error("replica transport down"));
      await committedA;
      expect(await markerRows()).toEqual(markerA);
      expect(sent("acct-b").batch).not.toBe(sent("acct-a").batch);
      for (const broadcast of broadcasts.filter((b) => b.accountId === "acct-a"))
        expect(broadcast.batch).toBe(sent("acct-a").batch);

      await env.readCommitted(
        "UPDATE replica_publication_recoveries SET deadline = now() - interval '1 second'",
      );
      await port.recover();
      expect(recoveries).toEqual([markerA]);
      expect(await markerRows()).toEqual([]);
    });

    it("a rolled-back savepoint drops its publications and gate keys", async () => {
      publicationGateTestHooks.timeoutMs = 8000;
      const timeouts = publicationGateTimeouts();
      const rolledBack = async (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => {
        const marker = new Error("savepoint rolled back");
        await tx
          .transaction(async (sp) => {
            await port.publishInTransaction(sp, notice("acct-rolled-back"));
            collectPublicationGate(sp, { agentId: "sp-agent", triggeringEventId: "sp-event" });
            throw marker;
          })
          .catch((error: Error) => {
            if (error !== marker) throw error;
          });
      };

      const started = performance.now();
      await db.transaction(rolledBack);
      expect(inserts()).toHaveLength(0);

      await db.transaction(async (tx) => {
        await rolledBack(tx);
        await port.publishInTransaction(tx, notice("acct-kept"));
      });
      expect(performance.now() - started).toBeLessThan(4000);
      expect(broadcasts.map((b) => b.accountId)).toEqual(["acct-kept"]);
      expect(inserts()).toHaveLength(1);
      expect(publicationGateTimeouts()).toBe(timeouts);
      expect(await markerRows()).toEqual([]);
    });

    it("broadcasts only after the group's marker committed", async () => {
      await commit("acct-ordered");
      const ordered = sent("acct-ordered");
      expect(ordered.committed).toEqual(ordered.markers);
      const insert = traced.queries.findIndex((q) => MARKER_INSERT.test(q.sql));
      const markerTx = traced.queries[insert]?.transaction;
      expect(markerTx).not.toBeNull();
      const committedAt = traced.queries.findIndex(
        (q) => q.kind === "commit" && q.transaction === markerTx,
      );
      expect(committedAt).toBeGreaterThan(insert);
      expect(ordered.at).toBeGreaterThan(committedAt);

      const aborted = new Error("root rolled back");
      await expect(
        db.transaction(async (tx) => {
          await port.publishInTransaction(tx, notice("acct-aborted"));
          throw aborted;
        }),
      ).rejects.toBe(aborted);
      expect(broadcasts.map((b) => b.accountId)).toEqual(["acct-ordered"]);
      expect(await markerRows()).toEqual([]);
    });

    it("roots under an ambient receipt batch each own their group", async () => {
      const ambient = createPublicationBatch();
      await runInPublicationBatch(ambient, async () => {
        await commit("acct-seq-1");
        await commit("acct-seq-2");
        await Promise.all([commit("acct-par-1"), commit("acct-par-2")]);
      });
      await finishPublicationBatch(db, ambient);

      expect(ambient.markerIds).toEqual([]);
      const groups = ["acct-seq-1", "acct-seq-2", "acct-par-1", "acct-par-2"].map(sent);
      for (const group of groups) {
        expect(group.markers).toHaveLength(1);
        expect(group.batch).not.toBe(ambient);
      }
      expect(new Set(groups.map((g) => g.markers[0])).size).toBe(4);
      const markerTxs = inserts().map((q) => q.transaction);
      expect(markerTxs.every((tx) => tx !== null)).toBe(true);
      expect(new Set(markerTxs).size).toBe(4);
      expect(deletes()).toHaveLength(4);
      expect(await markerRows()).toEqual([]);
    });

    it("a publication that opens its own root transaction starts a group the parent does not wait for", async () => {
      const child = held();
      onBroadcast = (accountId) => (accountId === "acct-child" ? child.hook() : undefined);
      let childCommit: Promise<void> | undefined;
      await db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        collectPostcommitPublication(tx, "parent", async (root) => {
          await port.publish(root, notice("acct-parent"));
          childCommit = commit("acct-child");
        });
      });
      await child.entered;

      const parent = sent("acct-parent");
      const childSent = sent("acct-child");
      expect(childSent.batch).not.toBe(parent.batch);
      // The parent finished (its marker is gone) while the child's broadcast is held.
      expect(await markerRows()).toEqual(childSent.markers);

      child.release();
      await childCommit;
      expect(deletes()).toHaveLength(2);
      expect(await markerRows()).toEqual([]);
    });

    it("late registrations: a new commit runs its own lifecycle, a continuation joins the held group", async () => {
      let tailAppended = false;
      onBroadcast = async (accountId) => {
        if (accountId !== "acct-held") return;
        await commit("acct-late-commit");
        tailAppended = appendPublicationTail(
          "late-tail",
          () => ({}),
          () => undefined,
          () => port.publish(db, notice("acct-tail")),
        );
      };
      await commit("acct-held");

      expect(tailAppended).toBe(true);
      const heldGroup = sent("acct-held");
      const late = sent("acct-late-commit");
      const tail = sent("acct-tail");
      expect(late.batch).not.toBe(heldGroup.batch);
      expect(late.markers).not.toEqual(heldGroup.markers);
      expect(tail.batch).toBe(heldGroup.batch);
      expect(tail.markers).toEqual(heldGroup.markers);
      expect(inserts().map((q) => q.transaction === null)).toEqual([false, false]);
      const deleted = deletes();
      expect(deleted).toHaveLength(2);
      const lastDelete = deleted.at(-1);
      expect(lastDelete && traced.queries.indexOf(lastDelete)).toBeGreaterThanOrEqual(tail.at);
      expect(await markerRows()).toEqual([]);
    });

    /** Browser user signals broadcast since the last reset, for one task. */
    function taskSignals(taskId: string): UserSignal[] {
      return broadcasts.flatMap(({ value }) => {
        const message = browserMessageSchema.safeParse(value);
        if (!message.success || message.data.type !== "user") return [];
        const signal = message.data.signal;
        return "taskId" in signal && signal.taskId === taskId ? [signal] : [];
      });
    }

    /** Statement indexes of one traced transaction's SQL matching `pattern`. */
    const statementsIn = (pattern: RegExp) => traced.queries.filter((q) => pattern.test(q.sql));

    async function expectRecoveryRepublishes(kept: string[]): Promise<void> {
      onBroadcast = undefined;
      await env.readCommitted(
        "UPDATE replica_publication_recoveries SET deadline = now() - interval '1 second'",
      );
      await port.recover();
      expect(recoveries.flat().sort()).toEqual([...kept].sort());
      expect(await markerRows()).toEqual([]);
    }

    it("a journal event appended on the root handle commits its marker with the row; recovery republishes a lost broadcast", async () => {
      const f = await fixture();
      traced.queries.length = 0;
      onBroadcast = () => Promise.reject(new Error("replica transport down"));

      const row = await appendTaskEvent(db, {
        taskId: f.s.taskId,
        agentId: f.s.coordinator.id,
        eventType: "McpToolCall",
        source: "agent",
        payload: { type: "McpToolCall", tool: "list_todos", args: "{}" },
      });

      expect(row).toBeDefined();
      const [eventInsert] = statementsIn(/^\s*insert\s+into\s+"events"/i);
      const [markerInsert, ...extra] = inserts();
      expect(extra).toEqual([]);
      expect(markerInsert?.transaction).not.toBeNull();
      expect(markerInsert?.transaction).toBe(eventInsert?.transaction);
      const kept = await markerRows();
      expect(kept).toHaveLength(1);
      expect(deletes()).toHaveLength(0);
      await expectRecoveryRepublishes(kept);
    });

    it("a local human answer publishes its card before its transcript event, in the answer commit's group", async () => {
      const f = await fixture();
      const asked = await mcpAskUser(seed.db, f.session, {
        user: "testuser",
        questions: [{ content: "Which layout?" }],
      });
      traced.queries.length = 0;
      broadcasts.length = 0;

      await answerQuestionAsUser(db, {
        todoId: asked.todoId,
        answers: ["the dense one"],
        userWire: "user_testuser",
        userId: f.s.userId,
        taskId: f.s.taskId,
      });

      expect(inserts().every((q) => q.transaction !== null)).toBe(true);
      const answerTx = statementsIn(/^\s*update\s+"todos"/i).at(-1)?.transaction;
      expect(answerTx).toBeDefined();
      expect(inserts().filter((q) => q.transaction === answerTx)).toHaveLength(1);
      const [systemInput] = await seed.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "SystemInput")))
        .orderBy(desc(events.id))
        .limit(1);
      const order = broadcasts.map(({ value }) => {
        const message = browserMessageSchema.safeParse(value);
        if (!message.success) return "other";
        if (message.data.type === "task-event")
          return message.data.eventId === systemInput?.id ? "event:SystemInput" : "event";
        if (message.data.type === "user" && message.data.signal.type === "TaskEntityChanged")
          return message.data.signal.taskId === f.s.taskId ? "entity" : "other";
        if (message.data.type === "user" && message.data.signal.type === "taskCardChanged")
          return message.data.signal.taskId === f.s.taskId ? "card" : "other";
        return "other";
      });
      // One group: the todo publication adopts the claim's version, and its
      // single entity frame and card precede the SystemInput transcript row.
      expect(order.filter((kind) => kind === "entity")).toHaveLength(1);
      const transcript = order.indexOf("event:SystemInput");
      expect(transcript).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("entity")).toBeLessThan(transcript);
      expect(order.indexOf("card")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("card")).toBeLessThan(transcript);
      const [frame] = taskSignals(f.s.taskId).filter(
        (signal) => signal.type === "TaskEntityChanged",
      );
      expect(frame?.type === "TaskEntityChanged" && frame.lazySlices).toContain("todos");
      expect(frame?.type === "TaskEntityChanged" && frame.toVersion).toBe(
        await committedCursor(f.s.taskId),
      );
      const groups = new Set(broadcasts.map((b) => b.batch));
      expect(groups.size).toBe(1);
      expect(await markerRows()).toEqual([]);
    });

    /** Arm an exact live process owner. */
    async function armLiveProcess(agentId: number): Promise<void> {
      await seed.db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), state: "working", pid: 4242 })
        .where(eq(agents.id, agentId));
      await seedAgentLifecycleProjection(seed.db, agentId);
    }

    /** Record the exit of the agent's current process owner; returns the exit event. */
    async function recordExit(
      agentId: number,
      reason: "stopped" | "error",
      opts: { armed?: boolean } = {},
    ): Promise<{ id: string }> {
      if (!opts.armed) await armLiveProcess(agentId);
      const agent = must(
        (await seed.db.select().from(agents).where(eq(agents.id, agentId)))[0],
        "agent",
      );
      const [task] = await seed.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, agent.taskId));
      const exited = await seed.db.transaction(async (tx) => {
        const card = await lockTaskCardMutation(tx, {
          projectId: must(task, "task").projectId,
          taskId: agent.taskId,
          writerKind: "agent",
        });
        const lifecycle = await appendAndProjectAgentLifecycle(tx, {
          taskId: agent.taskId,
          agentId,
          dedupeKey: `test-exit:${crypto.randomUUID()}`,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId,
            runtimeId: must(agent.runtimeId, "runtime"),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: must(agent.turnIncarnationId, "incarnation"),
            exitCode: reason === "error" ? 1 : 0,
            signal: null,
            reason,
            priorState: "working",
          },
        });
        await recordTaskCardUpsert(tx, card);
        return lifecycle;
      });
      return exited.event;
    }

    /**
     * The follow-up's writers publish every task entity field and card change
     * in their own commits: the catch-all refill it does not run (task state,
     * agents, results) tells the browser nothing new afterwards.
     */
    async function expectFollowupCoversCatchAll(
      taskId: string,
      followup: () => Promise<RuntimeAgentExitFollowupOutcome>,
      opts: { tracedWriters: boolean },
    ): Promise<UserSignal[]> {
      const catchAll = () =>
        publishCommittedTaskMutationWithoutPreImage(db, {
          taskId,
          signals: [{ tag: "taskStateChanged" }, { tag: "agentChanged" }],
          slices: ["taskState", "agents", "results"],
        });
      const fields = new Map<string, string>();
      let card: string | undefined;
      const apply = (signals: UserSignal[]) => {
        for (const signal of signals) {
          if (signal.type === "TaskEntityChanged")
            for (const [field, value] of Object.entries(signal.entity ?? {}))
              fields.set(field, JSON.stringify(value));
          if (signal.type === "taskCardChanged") card = JSON.stringify(unversioned(signal.card));
        }
      };
      await catchAll();
      apply(taskSignals(taskId));
      broadcasts.length = 0;
      traced.queries.length = 0;

      await followup();
      const published = taskSignals(taskId);
      apply(published);
      if (opts.tracedWriters) {
        expect(inserts().length).toBeGreaterThan(0);
        expect(inserts().every((q) => q.transaction !== null)).toBe(true);
      }

      broadcasts.length = 0;
      await catchAll();
      for (const signal of taskSignals(taskId)) {
        if (signal.type === "TaskEntityChanged")
          for (const [field, value] of Object.entries(signal.entity ?? {})) {
            if (field === "version" || field === "updatedAt") continue;
            expect(JSON.stringify(value), field).toBe(fields.get(field));
          }
        if (signal.type === "taskCardChanged")
          expect(JSON.stringify(unversioned(signal.card))).toBe(card);
      }
      const read = await resolveTaskCard(seed.db, taskId);
      if (card !== undefined)
        expect(card).toBe(
          JSON.stringify(unversioned(read === null ? null : taskCardWireFromProjection(read))),
        );
      return published;
    }

    it("a user-stop exit follow-up publishes its todo release in the writer's commit group", async () => {
      const f = await fixture();
      await createAssignmentTodo(seed.db, {
        taskId: f.s.taskId,
        assignerAgentId: f.s.coordinator.id,
        targetAgentId: f.worker.id,
        content: CONTENT,
        deliveryPayload: (seq) => `[assignment ${String(seq)}] ${CONTENT}`,
      });
      const exit = await recordExit(f.worker.id, "stopped");
      await seed.db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "user_stop" })
        .where(eq(agents.id, f.worker.id));

      await expectFollowupCoversCatchAll(
        f.s.taskId,
        () => runRuntimeAgentExitFollowup(db, exit.id, String(f.worker.id)),
        { tracedWriters: true },
      );
      const open = await seed.db
        .select({ id: todos.id })
        .from(todos)
        .where(and(eq(todos.taskId, f.s.taskId), eq(todos.completed, false)));
      expect(open).toEqual([]);
      expect(await markerRows()).toEqual([]);
    });

    it("a lost broadcast after the user-stop writer commits is recovered from that commit's marker", async () => {
      const f = await fixture();
      await createAssignmentTodo(seed.db, {
        taskId: f.s.taskId,
        assignerAgentId: f.s.coordinator.id,
        targetAgentId: f.worker.id,
        content: CONTENT,
        deliveryPayload: (seq) => `[assignment ${String(seq)}] ${CONTENT}`,
      });
      const exit = await recordExit(f.worker.id, "stopped");
      await seed.db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "user_stop" })
        .where(eq(agents.id, f.worker.id));
      traced.queries.length = 0;
      onBroadcast = () => Promise.reject(new Error("replica transport down"));

      await runRuntimeAgentExitFollowup(db, exit.id, String(f.worker.id));

      const todoTx = statementsIn(/^\s*update\s+"todos"/i).at(-1)?.transaction;
      expect(todoTx).toBeDefined();
      expect(inserts().some((q) => q.transaction === todoTx)).toBe(true);
      expect(inserts().every((q) => q.transaction !== null)).toBe(true);
      const kept = await markerRows();
      expect(kept.length).toBeGreaterThan(0);
      await expectRecoveryRepublishes(kept);
    });

    /** A user's Start armed a manual replacement of the live worker, whose process then exits. */
    async function manualReplacementExit(
      f: Fixture,
    ): Promise<{ exit: { id: string }; stopId: string }> {
      await armLiveProcess(f.worker.id);
      const stopId = await seed.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.s.taskId)).for("update");
        const [state] = await tx
          .select({ cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.s.taskId))
          .for("update");
        const [agent] = await tx
          .select()
          .from(agents)
          .where(eq(agents.id, f.worker.id))
          .for("update");
        return armManualAgentReplacement(
          seed.db,
          tx,
          must(agent, "worker"),
          must(state, "task state").cycle,
          `manual-replacement-${ulid()}`,
        );
      });
      const exit = await recordExit(f.worker.id, "stopped", { armed: true });
      return { exit, stopId };
    }

    it("a manual-replacement exit follow-up confirms its stop in that writer's commit group", async () => {
      const f = await fixture();
      const { exit, stopId } = await manualReplacementExit(f);

      const published = await expectFollowupCoversCatchAll(
        f.s.taskId,
        () => runRuntimeAgentExitFollowup(db, exit.id, String(f.worker.id)),
        { tracedWriters: true },
      );
      const [stop] = await seed.db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, stopId));
      expect(stop?.state).toBe("succeeded");
      // The confirmation arms its replacement repair and publishes in that commit.
      const repairTx = statementsIn(/^\s*insert\s+into\s+"task_effects"/i).at(-1)?.transaction;
      expect(repairTx).toBeDefined();
      expect(inserts().some((q) => q.transaction === repairTx)).toBe(true);
      expect(published.some((signal) => signal.type === "TaskEntityChanged")).toBe(true);
      expect(await markerRows()).toEqual([]);
    });

    it("a lost broadcast after the manual-replacement confirmation commits is recovered from its marker", async () => {
      const f = await fixture();
      const { exit } = await manualReplacementExit(f);
      traced.queries.length = 0;
      onBroadcast = () => Promise.reject(new Error("replica transport down"));

      await runRuntimeAgentExitFollowup(db, exit.id, String(f.worker.id));

      const repairTx = statementsIn(/^\s*insert\s+into\s+"task_effects"/i).at(-1)?.transaction;
      expect(repairTx).toBeDefined();
      expect(inserts().some((q) => q.transaction === repairTx)).toBe(true);
      expect(inserts().every((q) => q.transaction !== null)).toBe(true);
      const kept = await markerRows();
      expect(kept.length).toBeGreaterThan(0);
      await expectRecoveryRepublishes(kept);
    });

    it("a validator exit follow-up publishes its running pass's loss in the settlement commits", async () => {
      const f = await fixture();
      const topology = await createValidatorTopology(seed.db, f.s, { count: 1 });
      const validator = must(topology.validators[0], "validator");
      const [runtime] = await seed.db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id));
      await seed.db
        .update(agents)
        .set({ runtimeId: must(runtime?.runtimeId, "runtime") })
        .where(eq(agents.id, validator.agent.id));
      const result = await seedSubmittedResultV2(seed.db, f.s.taskId);
      await seedValidationRound(seed.db, f.s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        passes: [
          {
            kind: "result",
            status: "running",
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const exit = await recordExit(validator.agent.id, "stopped");

      await expectFollowupCoversCatchAll(
        f.s.taskId,
        () => runRuntimeAgentExitFollowup(db, exit.id, String(validator.agent.id)),
        { tracedWriters: false },
      );
      const running = await seed.db
        .select({ id: validations.id })
        .from(validations)
        .where(and(eq(validations.taskId, f.s.taskId), eq(validations.status, "running")));
      expect(running).toEqual([]);
      expect(await markerRows()).toEqual([]);
    });

    it("an unexpected coordinator exit follow-up publishes the task failure in its terminal commit's group", async () => {
      const f = await fixture();
      const exit = await recordExit(f.s.coordinator.id, "error");

      // The terminal claim runs on the process handle, outside this traced pool.
      await expectFollowupCoversCatchAll(
        f.s.taskId,
        () => runRuntimeAgentExitFollowup(db, exit.id, String(f.s.coordinator.id)),
        { tracedWriters: false },
      );
      expect((await resolveTaskState(seed.db, f.s.taskId))?.phase).toBe("closed");
      expect(await markerRows()).toEqual([]);
    });
  });
});
