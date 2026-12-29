import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import deferredSourceSql from "../fixtures/chat-deferred-source-sql.json";
import * as stateStreamOrder from "@/server/runtime/state-stream-order";
import * as mcpLiveConfig from "@/server/mcp/live-config";
/* eslint-disable @typescript-eslint/no-restricted-types -- the spec narrows module exports, raw socket frames and console arguments at the test boundary */
/**
 * SQL round-trip budgets for one composer chat message, measured through the
 * real stack: cookie auth → tRPC `task.sendCoordinatorInput` → commit →
 * post-commit delivery → runtime `SendInput` frame on a real socket, with
 * browser `/ws/ui` and `/ws/user` subscribers and replica publication markers.
 *
 * Checkpoints (see `tests/helpers/sql-budget.ts`):
 * - `frame`: cumulative from request start (auth included) to the write of the
 *   run's own `SendInput`, identified by its delivery attempt id;
 * - `response`: replay only, cumulative to the procedure's return;
 * - `settled`: post-commit and socket work joined until a round is quiet;
 *   the forced cursor witness opens this window after cleanup quiescence and
 *   reports the frame/response-to-quiescence tail as `settledPrelude`;
 * - `toSettled`: request start to the settled point (frame+settled);
 * - `due`: deadline-driven work, drained through the registered due-work jobs
 *   at a coherent test clock until the closed-accounting inventory is empty;
 * - `idle`: due-job polls identical to their empty-database poll, reported
 *   only; one empty poll of every job is pinned as `idleSweep`;
 * - `teardown`: chat owns none (asserted 0);
 * - `total`: request start to the proven-closed state, idle polls excluded.
 *
 * Budgets live in `sql-budgets.ts`. `UNC_SQL_BUDGET_BASELINE=<path>` writes the
 * measured markdown table (see `SQL_BUDGETS.md`).
 */
import { and, eq, sql } from "drizzle-orm";
import { PgDialect, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import { taskInputExecutionReadySql } from "@/server/task-state/input-readiness";
import { ulid } from "ulid";
import { beforeAll, expect, it, vi } from "vitest";
import { resetAuthForTests } from "@/server/auth/auth";
import { WS_KEEPALIVE_FRAME } from "@/server/ws-heartbeat";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import * as runtimeCommands from "@/server/runtime/commands";
import * as publicationBatch from "@/server/replica/publication-batch";
import {
  agents,
  events,
  pendingAgentInputs,
  resultAttempts,
  roles,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskResults,
  tasks,
  todos,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { chatRoutingContext, ChatRoutingCancelled } from "@/server/engine/chat-routing-context";
import { discardChat } from "@/server/engine/chat-retry";
import { appendTaskEvent } from "@/server/engine/events";
import { assignFromUser } from "@/server/engine/task-colleagues";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";
import { type UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "../helpers/user-signals";
import {
  committedTaskCard,
  publishTaskEntitySources,
  productionTaskEntityMutationBoundary,
} from "@/server/engine/user-signals";
import { resolveTaskCard } from "@/server/engine/task-views";
import { taskCardWireFromProjection } from "@/server/task-state/card-projection";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { localRuntimePresence, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import type { PublicationBatch } from "@/server/replica/publication-batch";
import {
  publicationGateTestHooks,
  publicationGateTimeouts,
} from "@/server/replica/publication-gate";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import {
  installRuntimeReplicaPort,
  runtimeReplicaPort,
  type RuntimePresence,
} from "@/server/replica/runtime-port";
import { ReplicaTransport } from "@/server/replica/transport";
import { runtimeConnectedSql } from "@/server/runtime/presence";
import { RUNTIME_CONNECTION_LEASE_TTL_SECONDS } from "@/server/runtime/connection-lease";
import { POST as trpcPost } from "@/app/api/trpc/[trpc]/route";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { must, waitFor } from "../helpers/assert";
import { barrier, describePostgres } from "../helpers/postgres";
import {
  assertSqlBudget,
  currentSqlPhase,
  inSqlPhase,
  sqlMark,
  sqlSlice,
  sqlSliceByTransactionOrigin,
  PUBLICATION_FINALIZER_AUTHORIZATION_SQL,
  deferredSourceCredits,
  deferredSourceBucketCredit,
  RECEIPT_OWNER_INSERT_SQL,
  ownedReceiptFinalizers,
  ownedIdleFinalizerCredit,
  type SqlOwnedFrame,
  type SqlReceiptOwner,
  type SqlSpawnOwner,
  type SqlBudget,
  type SqlMark,
  type SqlQuery,
  type SqlSlice,
} from "../helpers/sql-budget";
import type { RawData } from "ws";
import {
  createSqlBudgetHarness,
  deferredCardResultOwnership,
  MARKER_DELETE,
  MARKER_INSERT,
  rawText,
  type LiveTaskFixture,
  type Measurement,
  type OpenRun,
} from "../helpers/sql-budget-harness";
import { replicaTestNetwork } from "../helpers/replica";
import { expectIndependentStagedDelivery } from "../helpers/staged-delivery-runner";
import { SQL_BUDGETS, type ChatFlow, type ChatRun, type PublicationBudget } from "./sql-budgets";

type Fixture = LiveTaskFixture;
type PublicationGroup = PublicationBatch | undefined;

/** The simulated owner replica of a relayed runtime socket. */
interface RemoteOwner {
  entered: { type: string }[];
}

describePostgres("chat delivery SQL budgets", () => {
  const h = createSqlBudgetHarness({
    label: "chat-sql-budget",
    reportPrefix: "CHAT_SQL_BUDGET",
    // Join Spawned before emitting Idle and both receipts before ACK settlement.
    // Independent root finalizers retain exact marker-origin attribution.
    spawnReceiptsBeforeSettlement: true,
    publicationMarkerOrigins: true,
    mentionOwnership: true,
  });

  it("keeps an in-flight document-authority transaction out of settled without dropping its tail", () => {
    const query = (
      kind: SqlQuery["kind"],
      transaction: number | null,
      sql: string = kind,
    ): SqlQuery => ({
      sql,
      kind,
      transaction,
      client: 1,
      issuedAt: 0,
    });
    const authority = query("statement", 1, "select tasks for share");
    const commit = query("commit", 1);
    const delivery = query("statement", 2, "select pending_agent_inputs");
    const trace = {
      queries: [
        query("begin", 1),
        authority,
        commit,
        query("begin", 2),
        delivery,
        query("commit", 2),
      ],
      checkouts: [],
    };
    const slice = sqlSliceByTransactionOrigin(trace, { queries: 1, checkouts: 0 });
    expect(slice.priorTail.queries).toEqual([authority, commit]);
    expect(slice.settled.queries).toEqual(trace.queries.slice(3));
    expect([...slice.priorTail.queries, ...slice.settled.queries]).toEqual(trace.queries.slice(1));
    expect(() =>
      sqlSliceByTransactionOrigin(
        { queries: [authority], checkouts: [] },
        { queries: 0, checkouts: 0 },
      ),
    ).toThrow("no recorded BEGIN");
  });

  it("keeps both fences of a pre-response input attempt in its origin tail", () => {
    const scope = "delivery/input-attempt:7:attempt:1";
    const q = (
      sql: string,
      kind: SqlQuery["kind"],
      transaction: number | null,
      label = scope,
    ): SqlQuery => ({ sql, kind, transaction, label, client: 1, issuedAt: 0 });
    const trace = {
      queries: [
        q("select prepare", "statement", null),
        q("begin", "begin", 1),
        q("select claim for update", "statement", 1),
        q("commit", "commit", 1),
        q("begin", "begin", 2),
        q("select dispatch for update", "statement", 2),
        q("commit", "commit", 2),
        q("select independent", "statement", null, "new-work"),
      ],
      checkouts: [
        { issuedAt: 0, label: scope },
        { issuedAt: 0, label: "new-work" },
      ],
    };
    const cut = { queries: 1, checkouts: 0 };
    const split = sqlSliceByTransactionOrigin(trace, cut, sqlMark(trace), [scope]);
    expect(split.priorTail.queries).toEqual(trace.queries.slice(1, 7));
    expect(split.priorTail.checkouts).toEqual([trace.checkouts[0]]);
    expect(split.settled.queries).toEqual(trace.queries.slice(7));
    expect(split.settled.checkouts).toEqual([trace.checkouts[1]]);
    expect(split.priorTail.queries.length + split.settled.queries.length).toBe(
      trace.queries.length - cut.queries,
    );
    const late = sqlSliceByTransactionOrigin(trace, cut);
    expect(late.priorTail.queries).toEqual([]);
    expect(late.settled.queries).toEqual(trace.queries.slice(1));
  });

  it("assigns the two prior COMMIT tails in a four-BEGIN/six-COMMIT slice to their origins", () => {
    const q = (kind: "begin" | "commit" | "statement", transaction: number): SqlQuery => ({
      sql: kind,
      kind,
      transaction,
      client: 1,
      issuedAt: 0,
    });
    const queries = [
      q("begin", 1),
      q("begin", 2),
      ...[3, 4, 5, 6].flatMap((id) => [q("begin", id), q("statement", id), q("commit", id)]),
      q("commit", 1),
      q("commit", 2),
    ];
    const cut = { queries: 2, checkouts: 0 };
    const raw = queries.slice(cut.queries);
    expect(raw.filter((query) => query.kind === "begin")).toHaveLength(4);
    expect(raw.filter((query) => query.kind === "commit")).toHaveLength(6);
    const split = sqlSliceByTransactionOrigin({ queries, checkouts: [] }, cut);
    expect(split.priorTail.queries).toEqual(queries.slice(-2));
    expect(split.settled.queries).toEqual(queries.slice(2, -2));
    expect(split.settled.queries.filter((query) => query.kind === "begin")).toHaveLength(4);
    expect(split.settled.queries.filter((query) => query.kind === "commit")).toHaveLength(4);
    expect([...split.settled.queries, ...split.priorTail.queries]).toEqual(raw);
  });

  it("keeps a pre-response config invocation separate from a truly later invocation", () => {
    const origins = new Map([
      ["signal:mcp-config:early", 10],
      ["signal:mcp-config:late", 30],
    ]);
    const q = (
      kind: "begin" | "commit" | "statement",
      transaction: number | null,
      label: string,
    ): SqlQuery => ({ sql: kind, kind, transaction, label, client: 1, issuedAt: 0 });
    const queries = [
      q("statement", null, "prepare"),
      ...["signal:mcp-config:early", "signal:mcp-config:late"].flatMap((phase, index) => [
        q("begin", index + 1, phase),
        q("statement", index + 1, phase),
        q("commit", index + 1, phase),
      ]),
    ];
    const split = sqlSliceByTransactionOrigin(
      { queries, checkouts: [] },
      { queries: 1, checkouts: 0 },
      { queries: queries.length, checkouts: 0 },
      [...origins].filter(([, at]) => at < 20).map(([phase]) => phase),
    );
    expect(split.priorTail.queries).toEqual(queries.slice(1, 4));
    expect(split.settled.queries).toEqual(queries.slice(4));
    expect([...split.priorTail.queries, ...split.settled.queries]).toEqual(queries.slice(1));
  });

  function markerOriginFixture() {
    const marker = "00000000-0000-4000-8000-000000000001";
    const q = (
      kind: SqlQuery["kind"],
      transaction: number | null,
      sql: string = kind,
      parameters?: SqlQuery["parameters"],
    ): SqlQuery => ({ kind, transaction, sql, parameters, client: 1, issuedAt: 0, completedAt: 1 });
    const insert = q(
      "statement",
      1,
      'insert into "replica_publication_recoveries" ("id", "created_at", "deadline") values ($1, default, $2)',
      [marker, "2026-01-01T00:00:00.000Z"],
    );
    const queries = [
      q("begin", 1),
      insert,
      q("commit", 1),
      q("begin", 2),
      q("statement", 2, PUBLICATION_FINALIZER_AUTHORIZATION_SQL),
      q(
        "statement",
        2,
        'delete from "replica_publication_recoveries" where "replica_publication_recoveries"."id" in ($1)',
        [marker],
      ),
      q("commit", 2),
    ];
    return { q, marker, insert, queries, cut: { queries: 3, checkouts: 0 } };
  }

  it.each([2, 3])(
    "attributes a complete exact finalizer to its committed pre-cut marker parent at cut %s",
    (cut) => {
      const f = markerOriginFixture();
      const trace = { queries: f.queries, checkouts: [{ issuedAt: 0, label: "runtime/other" }] };
      const mark = { queries: cut, checkouts: 0 };
      const split = sqlSliceByTransactionOrigin(trace, mark, sqlMark(trace), [], {
        publicationMarkerOrigins: true,
      });
      expect(split.priorTail.queries).toEqual(f.queries.slice(cut));
      expect(split.settled.queries).toEqual([]);
      expect([...split.settled.checkouts, ...split.priorTail.checkouts]).toEqual(trace.checkouts);
      // Default callers retain ordinary transaction-origin semantics.
      expect(sqlSliceByTransactionOrigin(trace, mark).settled.queries).toEqual(f.queries.slice(3));
    },
  );

  it.each([
    "post-cut insert",
    "post-cut begin",
    "missing parent",
    "missing identity",
    "unrelated marker",
    "duplicate parent",
    "mixed parent markers",
    "rolled-back parent",
    "savepoint rollback",
    "failed parent",
    "incomplete parent",
    "mixed finalizer",
    "mixed markers",
    "incomplete finalizer",
    "failed finalizer",
    "wrong authorization",
    "reused deletion",
  ] as const)("keeps %s finalizers settled without losing any SQL or checkout", (kind) => {
    const f = markerOriginFixture();
    let cut = f.cut;
    if (kind === "post-cut insert") cut = { queries: 1, checkouts: 0 };
    if (kind === "post-cut begin") cut = { queries: 0, checkouts: 0 };
    if (kind === "missing parent") f.insert.sql = "select unrelated";
    if (kind === "missing identity") delete f.insert.parameters;
    if (kind === "unrelated marker")
      f.insert.parameters = ["00000000-0000-4000-8000-000000000002", "2026-01-01"];
    if (kind === "duplicate parent") {
      f.queries.splice(2, 0, { ...f.insert });
      cut = { queries: 4, checkouts: 0 };
    }
    if (kind === "mixed parent markers") {
      f.queries.splice(2, 0, {
        ...f.insert,
        parameters: ["00000000-0000-4000-8000-000000000002", "2026-01-01"],
      });
      cut = { queries: 4, checkouts: 0 };
    }
    if (kind === "rolled-back parent") f.queries[2] = f.q("rollback", 1);
    if (kind === "savepoint rollback") {
      f.queries.splice(2, 0, f.q("rollback", 1, "rollback to savepoint sp1"));
      cut = { queries: 4, checkouts: 0 };
    }
    if (kind === "failed parent") f.insert.errorCode = "23514";
    if (kind === "incomplete parent") delete f.insert.completedAt;
    if (kind === "mixed finalizer")
      f.queries.splice(5, 0, f.q("statement", 2, "select additional_work"));
    if (kind === "mixed markers")
      f.queries[5] = f.q(
        "statement",
        2,
        'delete from "replica_publication_recoveries" where "replica_publication_recoveries"."id" in ($1, $2)',
        [f.marker, "another-marker"],
      );
    if (kind === "incomplete finalizer") f.queries.pop();
    if (kind === "failed finalizer") f.queries[6] = { ...f.q("commit", 2), errorCode: "40001" };
    if (kind === "wrong authorization")
      f.queries[4] = f.q("statement", 2, "select members for share");
    if (kind === "reused deletion")
      f.queries.push(
        f.q(
          "statement",
          null,
          'delete from "replica_publication_recoveries" where "replica_publication_recoveries"."id" in ($1)',
          [f.marker],
        ),
      );
    const trace = { queries: f.queries, checkouts: [{ issuedAt: 0, label: "runtime/other" }] };
    const split = sqlSliceByTransactionOrigin(trace, cut, sqlMark(trace), [], {
      publicationMarkerOrigins: true,
    });
    expect(split.settled.queries.filter((q) => q.transaction === 2)).toEqual(
      f.queries.filter((q) => q.transaction === 2),
    );
    const tail = f.queries.slice(cut.queries);
    expect([...split.priorTail.queries, ...split.settled.queries]).toHaveLength(tail.length);
    expect([...split.priorTail.queries, ...split.settled.queries]).toEqual(
      expect.arrayContaining(tail),
    );
    expect([...split.priorTail.checkouts, ...split.settled.checkouts]).toEqual(trace.checkouts);
  });

  /**
   * Publications that open their own recovery marker outside a transaction
   * (no inherited batch), with the phase they ran in and whether delivery.ts
   * started them: the nearest of a delivery.ts frame or an effect-dispatcher
   * frame on the async stack decides.
   */
  const lazyMarkers: { issuedAt: number; phase: string; fromDelivery: boolean }[] = [];
  function startedByDelivery(): boolean {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 200;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    for (const line of stack.split("\n").slice(1)) {
      if (line.includes("/src/server/engine/delivery.ts:")) return true;
      if (line.includes("/src/server/task-state/effects/dispatcher.ts:")) return false;
    }
    return false;
  }
  let inputInvocation = 0;
  const settlementOrigins = new Map<string, number>();
  beforeAll(() => {
    const queueConfig = mcpLiveConfig.queueAgentMcpConfig;
    let configInvocation = 0;
    vi.spyOn(mcpLiveConfig, "queueAgentMcpConfig").mockImplementation((...args) =>
      inSqlPhase(`signal:mcp-config:${args[1]}:${++configInvocation}`, () => {
        settlementOrigins.set(
          must(currentSqlPhase(), "config invocation scope missing"),
          performance.now(),
        );
        return queueConfig(...args);
      }),
    );
    const send = runtimeCommands.sendRuntimeCommand;
    checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation((...args) => {
      const command = args[1];
      return command.type === "SendInput"
        ? inSqlPhase(
            `input-attempt:${command.agentId}:${command.deliveryAttemptId}:${++inputInvocation}`,
            () => {
              const phase = must(currentSqlPhase(), "input attempt scope missing");
              settlementOrigins.set(phase, h.deliveryOrigin(phase) ?? performance.now());
              return send(...args);
            },
          )
        : send(...args);
    });
    const publish = publicationBatch.publishInPublicationBatch;
    vi.spyOn(publicationBatch, "publishInPublicationBatch").mockImplementation((...args) => {
      if (publicationBatch.currentPublicationBatch() === undefined)
        lazyMarkers.push({
          issuedAt: performance.now(),
          phase: currentSqlPhase() ?? "",
          fromDelivery: startedByDelivery(),
        });
      return publish(...args);
    });
  });
  async function createFixture(options?: Parameters<typeof h.createLiveTask>[1]): Promise<Fixture> {
    return h.createLiveTask(await h.createAccount(), options);
  }

  interface ChatInput {
    projectId: string;
    taskId: string;
    text: string;
    commandId: string;
    documentRefs?: string[];
  }

  type ChatResult = Awaited<
    ReturnType<ReturnType<typeof appRouter.createCaller>["task"]["sendCoordinatorInput"]>
  >;

  async function request(
    fixture: Fixture,
    input: ChatInput,
    transport: "caller" | "http" = "caller",
  ) {
    if (transport === "http") {
      const response = await inSqlPhase("auth", () =>
        trpcPost(
          new Request(`${resolvePublicOrigin()}/api/trpc/task.sendCoordinatorInput`, {
            method: "POST",
            headers: {
              cookie: fixture.cookie,
              origin: resolvePublicOrigin(),
              "content-type": "application/json",
            },
            body: JSON.stringify({ json: input }),
          }),
        ),
      );
      const body = (await response.json()) as { result?: { data?: { json?: ChatResult } } };
      expect(response.status, JSON.stringify(body)).toBe(200);
      return must(body.result?.data?.json, "tRPC response carried no result");
    }
    const ctx = await inSqlPhase("auth", () => createTRPCContext(new Headers(fixture.headers)));
    return inSqlPhase("pre-tx", () => appRouter.createCaller(ctx).task.sendCoordinatorInput(input));
  }

  interface ExpectedFrame {
    attemptId: string;
    agentId: string;
  }

  async function userChatEvent(fixture: Fixture, commandId: string) {
    const [event] = await h.observer
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, fixture.scaffold.taskId),
          eq(events.dedupeKey, `composer-input:${fixture.scaffold.userId}:${commandId}`),
        ),
      );
    return must(event, "UserChat event missing");
  }

  /** The composer input's delivery attempt to the coordinator (resolved off-trace). */
  async function expectedAttempt(fixture: Fixture, commandId: string): Promise<ExpectedFrame> {
    const chat = await userChatEvent(fixture, commandId);
    const [row] = await h.observer
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, fixture.scaffold.taskId),
          eq(pendingAgentInputs.notificationId, `composer-input:${chat.id}`),
        ),
      );
    const input = must(row, "chat pending input missing");
    return {
      attemptId: must(input.deliveryAttemptId, "chat input never claimed"),
      agentId: String(input.targetAgentId),
    };
  }

  it("plain chat settles without waking the registered staged inbox timer", async () => {
    const fixture = await createFixture();
    const input = chatInput(fixture, "Ordinary chat");
    const run = await h.openRun(h.scopeOf(fixture));
    await h.withReplicaPort(() =>
      h.observeStagedDelivery(async (worker) => {
        await expectIndependentStagedDelivery(worker, async () => {
          expect(await request(fixture, input, "http")).toMatchObject({
            commandOutcome: { replayed: false },
          });
          await h.settle(run.scope.sockets);
          await h.waitForRuntimeSignals();
          const expected = await expectedAttempt(fixture, input.commandId);
          h.sendInputMark(run, expected, "ordinary chat");
          const [row] = await h.observer
            .select({
              kind: pendingAgentInputs.kind,
              integrationDeliveryId: pendingAgentInputs.integrationDeliveryId,
            })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.deliveryAttemptId, expected.attemptId));
          expect(row).toEqual({ kind: "user_chat", integrationDeliveryId: null });
        });
        console.info("LIVE_STAGED_INBOX", "plain chat", JSON.stringify(worker.turns));
      }),
    );
    await h.openRun(run.scope);
  });

  /** The routed copy for the mentioned role's newly joined agent. */
  function expectedMention(roleId: string) {
    return async (fixture: Fixture, commandId: string): Promise<ExpectedFrame> => {
      const chat = await userChatEvent(fixture, commandId);
      const [routed] = await h.observer
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, fixture.scaffold.taskId),
            eq(events.eventType, "UserChatRouted"),
            sql`${events.payload}->>'triggeringEventId' = ${chat.id}`,
          ),
        );
      const payload = must(routed, "UserChatRouted missing").payload as { attemptId?: string };
      const attemptId = payload.attemptId ?? chat.id;
      const joined = await h.observer
        .select()
        .from(agents)
        .where(and(eq(agents.taskId, fixture.scaffold.taskId), eq(agents.roleId, roleId)));
      expect(joined, "one agent joined for the mentioned role").toHaveLength(1);
      const agent = must(joined[0], "joined agent");
      const [row] = await h.observer
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, agent.id),
            sql`${pendingAgentInputs.chatOrigin}->>'userChatEventId' = ${chat.id}`,
            sql`${pendingAgentInputs.chatOrigin}->>'attemptId' = ${attemptId}`,
            sql`${pendingAgentInputs.chatOrigin}->'recipient'->>'roleId' = ${roleId}`,
          ),
        );
      const input = must(row, "routed mention input missing");
      return {
        attemptId: must(input.deliveryAttemptId, "routed input never claimed"),
        agentId: String(agent.id),
      };
    };
  }

  interface RunOptions {
    flow: ChatFlow;
    run: ChatRun;
    input: ChatInput;
    replay?: boolean;
    /** Restores the variant's precondition, unmeasured. */
    prepare?: () => Promise<void>;
    /** Forced cursor witness: run its deferred writer after socket/cleanup quiescence. */
    afterQuiescence?: () => Promise<void>;
    /** Resolves the run's own delivery (default: the composer input to the coordinator). */
    expected?: (fixture: Fixture, commandId: string) => Promise<ExpectedFrame>;
    transport?: "caller" | "http";
    /** False for a functional run whose counts are not part of the baseline. */
    record?: boolean;
  }

  async function measure(fixture: Fixture, opts: RunOptions): Promise<Measurement> {
    const run = await h.openRun(h.scopeOf(fixture), opts.prepare);
    const counts = await rowCounts(fixture.scaffold.taskId);
    return h.withReplicaPort(async () => {
      h.startRecording(opts.run === "cold");
      const requestStartedAt = performance.now();
      const response = await request(fixture, opts.input, opts.transport);
      const responseMark = sqlMark(h.trace);
      const responseAt = performance.now();
      await h.settle(run.scope.sockets);
      const cursorBoundary = opts.afterQuiescence ? sqlMark(h.trace) : undefined;
      if (opts.afterQuiescence) {
        await opts.afterQuiescence();
        await h.settle(run.scope.sockets);
      }
      const settled = sqlMark(h.trace);
      const label = `${opts.flow}/${opts.run}`;
      if (opts.replay) {
        expect(
          h.runFrames(run).filter((f) => f.type === "SendInput"),
          "replay sent no SendInput",
        ).toEqual([]);
        expect(response).toMatchObject({ commandOutcome: { replayed: true } });
        expect(await rowCounts(fixture.scaffold.taskId), "replay created nothing").toEqual(counts);
        return closeChecked(
          fixture,
          h.closeRun(
            run,
            opts.flow,
            opts.run,
            { cumulative: { response: responseMark }, settledFrom: responseMark, settled },
            { record: opts.record, settledByTransactionOrigin: true },
          ),
        );
      }
      const expected = await (opts.expected ?? expectedAttempt)(fixture, opts.input.commandId);
      const frame = h.sendInputMark(run, expected, label);
      const sent = must(
        h
          .runFrames(run)
          .find(
            (sent) =>
              sent.type === "SendInput" &&
              sent.agentId === expected.agentId &&
              sent.deliveryAttemptId === expected.attemptId,
          ),
        "measured input frame missing",
      );
      console.info(
        "CHAT_FRAME_LATENCY",
        JSON.stringify({
          flow: opts.flow,
          run: opts.run,
          ms: sent.sentAt - requestStartedAt,
        }),
      );
      return closeChecked(
        fixture,
        h.closeRun(
          run,
          opts.flow,
          opts.run,
          {
            cumulative: { frame },
            settledFrom: cursorBoundary ?? h.later(frame, responseMark),
            settled,
          },
          {
            record: opts.record,
            settledByTransactionOrigin: true,
            settledPriorPhases: [...settlementOrigins]
              .filter(([, at]) => at < responseAt)
              .map(([phase]) => phase),
            extra: () => ({
              ...frameParts(frame),
              ...(cursorBoundary
                ? {
                    settledPrelude: sqlSlice(h.trace, h.later(frame, responseMark), cursorBoundary),
                  }
                : {}),
              ...(opts.flow === "mention"
                ? {
                    inputPath: inputPath(frame, expected, sent.sqlPhase),
                  }
                : {}),
            }),
          },
        ),
      );
    });
  }

  /** A closed run's task card, as the publication tails derive it, equals the card read. */
  async function closeChecked(
    fixture: Fixture,
    closed: Promise<Measurement>,
  ): Promise<Measurement> {
    const m = await closed;
    if (m.flow === "mention") {
      const delivery = must(m.buckets.total, "total bucket").queries.filter((q) =>
        q.label?.startsWith("delivery:"),
      );
      console.info(
        "MENTION_COMPLETE_PATH",
        JSON.stringify({
          run: m.run,
          statements: delivery.length,
          transactions: delivery.filter((q) => q.kind === "begin").length,
        }),
      );
    }
    await expectSnapshotCardMatchesRead(fixture);
    return m;
  }

  /**
   * A settled capture's post-image (a fresh fill under the task lock), as the
   * publication tails turn it into a card, equals the card read (off-trace).
   */
  async function expectSnapshotCardMatchesRead(fixture: Fixture): Promise<void> {
    const taskId = fixture.scaffold.taskId;
    const boundary = productionTaskEntityMutationBoundary(h.observer);
    const filled = await h.observer.transaction((tx) => boundary.fillInTransaction(tx, taskId));
    const read = await resolveTaskCard(h.observer, taskId);
    expect(await committedTaskCard(h.observer, taskId, filled?.entity)).toEqual(
      read === null ? null : taskCardWireFromProjection(read),
    );
  }

  async function rowCounts(taskId: string) {
    const count = async (table: PgTable, column: PgColumn) =>
      Number(
        must(
          (
            await h.observer
              .select({ n: sql<string>`count(*)` })
              .from(table)
              .where(eq(column, taskId))
          )[0],
          "row count",
        ).n,
      );
    return {
      events: await count(events, events.taskId),
      inputs: await count(pendingAgentInputs, pendingAgentInputs.taskId),
      effects: await count(taskEffects, taskEffects.taskId),
      agents: await count(agents, agents.taskId),
    };
  }

  /**
   * The run's own delivery within `frame` (`delivery`), and `frame` without the
   * post-commit publish interleave (`frameNoPublish`, report-only).
   */
  function frameParts(frame: SqlMark): Record<string, SqlSlice> {
    const slice = sqlSlice(h.trace, { queries: 0, checkouts: 0 }, frame);
    const only = (keep: (label: string) => boolean): SqlSlice => ({
      queries: slice.queries.filter((q) => keep(q.label ?? "")),
      checkouts: slice.checkouts.filter((c) => keep(c.label ?? "")),
    });
    return {
      delivery: only((label) => label.startsWith("delivery:")),
      frameNoPublish: only(
        (label) => !label.startsWith("post-commit publish") && !label.startsWith("idle:"),
      ),
    };
  }

  /** Only this routed attempt's claim admission and final socket fence, not overlapping recovery. */
  function inputPath(
    frame: SqlMark,
    expected: ExpectedFrame,
    socketPhase: string | undefined,
  ): SqlSlice {
    const label = must(socketPhase, "socket invocation scope");
    const invocation = must(label.split("/").at(-1), "invocation label");
    const prefix = `input-attempt:${expected.agentId}:${expected.attemptId}:`;
    expect(invocation.startsWith(prefix)).toBe(true);
    expect(invocation.slice(prefix.length)).toMatch(/^\d+$/);
    const slice = sqlSlice(h.trace, { queries: 0, checkouts: 0 }, frame);
    const queries = slice.queries.filter((q) => q.label === label);
    expect(
      queries.filter((q) => q.kind === "begin"),
      "claim and socket-fence transactions",
    ).toHaveLength(2);
    return {
      queries,
      checkouts: slice.checkouts.filter((c) => c.label === label),
    };
  }

  // Only real prefix invocations populate this registry. The label carries the
  // runtime, connection, connection generation, stream epoch and prefix sequence.
  const cursorInvocations = new Set<string>();
  const cursorSqlText = (text: string) => text.trim().replace(/\s+/g, " ");
  const cursorShape = [
    "begin",
    "SELECT set_config('lock_timeout', CASE WHEN current_setting('lock_timeout')::interval = interval '0' OR current_setting('lock_timeout')::interval > interval '2 seconds' THEN '2000ms' ELSE current_setting('lock_timeout') END, true)",
    'select "runtime_id" from "runtime_authority_gates" where "runtime_authority_gates"."runtime_id" in ($1) order by "runtime_authority_gates"."runtime_id" asc for share',
    'select "runtimes"."id", "runtime_state_stream_cursors"."epoch", coalesce("runtime_state_stream_cursors"."sequence", 0), coalesce("runtime_state_stream_cursors"."snapshot_sequence", 0) from "runtimes" left join "runtime_state_stream_cursors" on "runtime_state_stream_cursors"."runtime_id" = "runtimes"."id" where (("runtimes"."id" = $1) and ("runtimes"."active_connection_id" = $2) and ("runtimes"."active_connection_seq" = $3)) limit $4',
    'update "runtime_state_stream_cursors" set "sequence" = greatest("runtime_state_stream_cursors"."sequence", $1) where (("runtime_state_stream_cursors"."runtime_id" = $2) and ("runtime_state_stream_cursors"."epoch" = $3))',
    "commit",
  ].map(cursorSqlText);

  function provenCursorAllowance(queries: readonly SqlQuery[]): number {
    const proven = queries
      .filter((q) => q.kind === "begin")
      .filter((begin) => {
        if (begin.transaction === null || !begin.label || !cursorInvocations.has(begin.label))
          return false;
        const tx = queries.filter(
          (q) => q.client === begin.client && q.transaction === begin.transaction,
        );
        return (
          tx.length === 6 &&
          tx.every(
            (q, i) =>
              q.label === begin.label &&
              q.completedAt !== undefined &&
              !q.error &&
              !q.errorCode &&
              q.kind === (i === 0 ? "begin" : i === 5 ? "commit" : "statement") &&
              cursorSqlText(q.sql) === cursorShape[i],
          ) &&
          tx[4]?.rowCount === 1
        );
      });
    // Even two valid flushes grant only one transaction of slice-local variance.
    return Math.min(proven.length, 1);
  }

  function warmSettledBudget(queries: readonly SqlQuery[]): SqlBudget {
    const pin = must(SQL_BUDGETS.chat.mention.warm?.settled, "warm settled pin");
    return { ...pin, transactions: pin.transactions + provenCursorAllowance(queries) };
  }

  function assertCursorBudgetRegressions(cursorSql: readonly SqlQuery[]): void {
    const unrelated = (id: number): SqlQuery[] =>
      ["begin", "select 1", "commit"].map((sql, i) => ({
        sql,
        kind: i === 0 ? "begin" : i === 2 ? "commit" : "statement",
        client: -1,
        transaction: id,
        issuedAt: 0,
        completedAt: 1,
      }));
    const ordinary = [1, 2, 3, 4].flatMap(unrelated);
    const check = (queries: SqlQuery[]) => {
      assertSqlBudget("warm mention settled", queries, warmSettledBudget(queries));
    };
    expect(SQL_BUDGETS.chat.mention.warm?.settled?.transactions).toBe(4);
    expect(() => {
      check(ordinary);
    }).not.toThrow();
    expect(() => {
      check([...ordinary, ...unrelated(5)]);
    }).toThrow("exceeds the pinned budget");
    expect(() => {
      check([...ordinary, ...cursorSql]);
    }).not.toThrow();
    expect(() => {
      check([...ordinary, ...cursorSql, ...unrelated(5)]);
    }).toThrow("exceeds the pinned budget");
    const malformed = [
      cursorSql.slice(1),
      [
        ...cursorSql.slice(0, 2),
        must(cursorSql[3], "runtime read"),
        must(cursorSql[2], "gate read"),
        ...cursorSql.slice(4),
      ],
      cursorSql.map((q, i) => (i === 1 ? { ...q, sql: q.sql.replace("2000ms", "9000ms") } : q)),
      cursorSql.map((q, i) => (i === 4 ? { ...q, sql: q.sql.replace("$2", "$9") } : q)),
      cursorSql.map((q, i) => (i === 2 ? { ...q, sql: "select 1" } : q)),
      cursorSql.map((q, i) => (i === 4 ? { ...q, rowCount: 0 } : q)),
      cursorSql.map((q, i) => (i === 5 ? { ...q, kind: "rollback" as const, sql: "rollback" } : q)),
      cursorSql.map((q, i) => (i === 2 ? { ...q, client: -2 } : q)),
      cursorSql.map((q, i) => (i === 2 ? { ...q, transaction: -2 } : q)),
      cursorSql.map((q) => ({ ...q, label: "unregistered-prefix" })),
      cursorSql.map((q, i) => (i === 2 ? { ...q, errorCode: "40001" } : q)),
    ];
    for (const queries of malformed) {
      expect(provenCursorAllowance(queries)).toBe(0);
      expect(() => {
        check([...ordinary, ...queries, ...unrelated(5)]);
      }).toThrow();
    }
    const secondCursor = cursorSql.map((q) => ({ ...q, client: -3, transaction: -3 }));
    expect(provenCursorAllowance([...cursorSql, ...secondCursor])).toBe(1);
    expect(() => {
      check([...ordinary, ...cursorSql, ...secondCursor]);
    }).toThrow();
  }

  it("rejects an unrelated fifth warm settled transaction", () => {
    const queries: SqlQuery[] = [1, 2, 3, 4, 5].flatMap((transaction) =>
      ["begin", "select 1", "commit"].map((sql, i) => ({
        sql,
        kind: i === 0 ? "begin" : i === 2 ? "commit" : "statement",
        transaction,
        client: 1,
        issuedAt: 0,
        completedAt: 1,
      })),
    );
    expect(warmSettledBudget(queries).transactions).toBe(4);
    expect(() => {
      assertSqlBudget("warm mention settled", queries, warmSettledBudget(queries));
    }).toThrow("exceeds the pinned budget");
  });

  function deferredProofFixture() {
    const marker = "11111111-1111-4111-8111-111111111111";
    const q = (sql: string, i: number, transaction = 1): SqlQuery => ({
      sql,
      kind: i === 0 ? "begin" : i === 10 ? "commit" : "statement",
      client: 1,
      backendPid: 1,
      transaction,
      issuedAt: i * 2,
      completedAt: i * 2 + 1,
      rowCount: 1,
      label: "delivery:chat mention routing",
    });
    const queries = deferredSourceSql.map((sql, i) => q(sql, i));
    for (const query of queries) {
      const binding = [...query.sql.matchAll(/where "tasks"\."id" (?:= |in \()\$(\d+)/g)].at(-1);
      if (binding) {
        query.parameters = Array<null | string>(Number(binding[1])).fill(null);
        query.parameters[Number(binding[1]) - 1] = "task";
      }
    }
    must(queries[9], "card intent").parameters = [0, "project", "task"];
    for (const i of [1, 2, 3])
      must(queries[i], "owner query").fixtureOwnership = {
        taskId: "task",
        projectId: "project",
        version: 4,
      };
    must(queries[4], "pending query").fixtureOwnership = { taskId: "task" };
    must(queries[9], "cursor query").fixtureOwnership = {
      taskId: "task",
      projectId: "project",
      version: 5,
    };
    must(queries[8], "marker query").parameters = [marker, new Date(0)];
    queries.push(
      ...[
        "begin",
        PUBLICATION_FINALIZER_AUTHORIZATION_SQL,
        'delete from \"replica_publication_recoveries\" where \"replica_publication_recoveries\".\"id\" in ($1)',
        "commit",
      ].map((sql, i) => ({
        ...q(sql, 20 + i, 2),
        kind: i === 0 ? ("begin" as const) : i === 3 ? ("commit" as const) : ("statement" as const),
        ...(i === 2 ? { parameters: [marker] } : {}),
      })),
    );
    const frames: SqlOwnedFrame[] = [
      {
        taskId: "task",
        projectId: "project",
        fromVersion: 4,
        toVersion: 5,
        agentInputPending: false,
        markerIds: [marker],
        mark: { queries: 11, checkouts: 2 },
      },
    ];
    return { queries, frames, marker };
  }
  it("projects only exact single-target card cursor object results", () => {
    const query = must(deferredProofFixture().queries[9], "card query");
    expect(deferredCardResultOwnership(query, [{ ordinal: 0, assigned_seq: "5" }])).toEqual({
      taskId: "task",
      projectId: "project",
      version: 5,
    });
    expect(deferredCardResultOwnership(query, [{ ordinal: 0, assigned_seq: 5 }])).toEqual({
      taskId: "task",
      projectId: "project",
      version: 5,
    });
    for (const rows of [
      [],
      [[0, "5"]],
      [{ ordinal: -1, assigned_seq: "5" }],
      [{ ordinal: 1, assigned_seq: "5" }],
      [{ ordinal: "0", assigned_seq: "5" }],
      [{ ordinal: 0, assigned_seq: null }],
      [{ ordinal: 0, assigned_seq: "5.5" }],
      [{ ordinal: 0, assigned_seq: "9007199254740992" }],
      [{ ordinal: 0, assigned_seq: 0 }],
      [{ ordinal: 0, assigned_seq: -1 }],
      [{ ordinal: 0, assigned_seq: "05" }],
      [{ ordinal: 0, assigned_seq: "5", other: true }],
      [{ assigned_seq: "5" }],
      [
        { ordinal: 0, assigned_seq: "5" },
        { ordinal: 0, assigned_seq: "5" },
      ],
    ])
      expect(deferredCardResultOwnership(query, rows)).toBeUndefined();
    for (const parameters of [
      [],
      [1, "project", "task"],
      [0, null, "task"],
      [0, "project", null],
      [0, "", "task"],
      [0, "project", ""],
    ])
      expect(
        deferredCardResultOwnership({ ...query, parameters }, [{ ordinal: 0, assigned_seq: "5" }]),
      ).toBeUndefined();
    expect(
      deferredCardResultOwnership({ ...query, sql: query.sql + " select 1" }, [
        { ordinal: 0, assigned_seq: "5" },
      ]),
    ).toBeUndefined();
  });

  it("proves exactly six deferred additions and their owned DELETE without lookup or root credit", () => {
    const f = deferredProofFixture();
    const credits = deferredSourceCredits(f.queries, f.frames, "task", "project");
    expect([...credits]).toEqual([3, 5, 6, 7, 8, 9, 13].map((i) => f.queries[i]));
    expect([...credits].filter((q) => q.transaction === 1)).toHaveLength(6);
    expect(deferredSourceBucketCredit(credits, f.queries)).toBe(7);
    expect(deferredSourceBucketCredit(credits, f.queries.slice(0, 11))).toBe(6);
    for (const missing of [3, 5, 6, 7, 8, 9])
      expect(
        deferredSourceBucketCredit(
          credits,
          f.queries.filter((_, i) => i !== missing),
        ),
      ).toBe(1);
    expect(deferredSourceBucketCredit(credits, [])).toBe(0);
    const lookup = { ...must(f.queries[3], "image"), transaction: null };
    expect(
      deferredSourceCredits([...f.queries, lookup], f.frames, "task", "project").has(lookup),
    ).toBe(false);
  });
  it("does not let a gap stand in for the precise-frame SQL proof", () => {
    const f = deferredProofFixture();
    const frame = must(f.frames[0], "frame");
    frame.fromVersion = null;
    frame.completeGap = true;
    expect(deferredSourceCredits(f.queries, f.frames, "task", "project").size).toBe(0);
  });
  it.each([
    "wrong task",
    "wrong project",
    "wrong cursor",
    "wrong binding",
    "mixed backend",
    "missing result",
    "failed",
    "incomplete",
    "rollback",
    "extra SQL",
    "wrong shape",
    "wrong marker",
    "duplicate delete",
    "reused marker",
    "missing frame",
    "wrong frame task",
    "wrong frame project",
    "wrong version",
    "missing field",
    "precommit frame",
    "postdelete frame",
    "mixed frame marker",
    "two candidates",
  ])("rejects deferred ownership: %s", (mutation) => {
    const f = deferredProofFixture();
    const first = must(f.queries[1], "lock");
    const cursor = must(f.queries[9], "cursor");
    const frame = must(f.frames[0], "frame");
    switch (mutation) {
      case "wrong task":
        first.fixtureOwnership = { taskId: "other", projectId: "project", version: 4 };
        break;
      case "wrong project":
        first.fixtureOwnership = { taskId: "task", projectId: "other", version: 4 };
        break;
      case "wrong cursor":
        cursor.fixtureOwnership = { taskId: "task", projectId: "project", version: 6 };
        break;
      case "wrong binding":
        first.parameters = ["other"];
        break;
      case "mixed backend":
        first.backendPid = 2;
        break;
      case "missing result":
        delete first.fixtureOwnership;
        break;
      case "failed":
        first.errorCode = "40001";
        break;
      case "incomplete":
        delete first.completedAt;
        break;
      case "rollback":
        must(f.queries[10], "commit").kind = "rollback";
        break;
      case "extra SQL":
        f.queries.splice(5, 0, { ...first, sql: "select 1" });
        break;
      case "wrong shape":
        first.sql = "select 1";
        break;
      case "wrong marker":
        must(f.queries[13], "deletion").parameters = ["22222222-2222-4222-8222-222222222222"];
        break;
      case "duplicate delete":
        f.queries.push({ ...must(f.queries[13], "deletion") });
        break;
      case "reused marker":
        f.queries.push({ ...must(f.queries[8], "marker"), transaction: 3 });
        break;
      case "missing frame":
        f.frames.length = 0;
        break;
      case "wrong frame task":
        frame.taskId = "other";
        break;
      case "wrong frame project":
        frame.projectId = "other";
        break;
      case "wrong version":
        frame.fromVersion = 3;
        break;
      case "missing field":
        Reflect.deleteProperty(frame, "agentInputPending");
        break;
      case "precommit frame":
        frame.mark.queries = 10;
        break;
      case "postdelete frame":
        frame.mark.queries = 15;
        break;
      case "mixed frame marker":
        frame.markerIds.push("22222222-2222-4222-8222-222222222222");
        break;
      case "two candidates": {
        const second = deferredProofFixture();
        const marker = "22222222-2222-4222-8222-222222222222";
        for (const q of second.queries) {
          q.transaction = (q.transaction ?? 0) + 2;
          q.issuedAt += 100;
          q.completedAt = (q.completedAt ?? 0) + 100;
          if (q.parameters?.[0] === f.marker) q.parameters[0] = marker;
        }
        f.queries.push(...second.queries);
        f.frames.push({
          ...must(second.frames[0], "frame"),
          markerIds: [marker],
          mark: { queries: 26, checkouts: 3 },
        });
      }
    }
    expect(deferredSourceCredits(f.queries, f.frames, "task", "project").size).toBe(0);
  });
  it("credits only the uniquely owned DELETE in a coalesced fanout", () => {
    const f = deferredProofFixture();
    const other = {
      ...must(f.queries[13], "delete"),
      parameters: ["22222222-2222-4222-8222-222222222222"],
    };
    f.queries.splice(13, 0, other);
    const credits = deferredSourceCredits(f.queries, f.frames, "task", "project");
    expect(credits.size).toBe(7);
    expect(credits.has(other)).toBe(false);
    expect(deferredSourceBucketCredit(credits, [other])).toBe(0);
  });
  function idleProofFixture() {
    const f = deferredProofFixture();
    const owner: SqlReceiptOwner = {
      signalId: "signal",
      type: "AgentStateChanged",
      agentId: "7",
      executionGeneration: 0,
      spawnIncarnationId: "inc",
      stateSequence: 2,
      state: "idle",
    };
    // Only the successful receipt and its unique marker belong to this parent root.
    f.queries.splice(1, 0, {
      ...must(f.queries[1], "query"),
      sql: RECEIPT_OWNER_INSERT_SQL,
      parameters: ["runtime", "signal", "AgentStateChanged", null, "epoch", 2, 0, "inc"],
    });
    const spawns: SqlSpawnOwner[] = [
      { agentId: "7", executionGeneration: 0, spawnIncarnationId: "inc" },
    ];
    return { ...f, owner, spawns, bucket: f.queries.slice(-4) };
  }
  it("calibrates only the complete postcut owned Idle finalizer", () => {
    const f = idleProofFixture();
    must(f.queries[0], "parent begin").sql = "begin isolation level read committed";
    expect(ownedReceiptFinalizers(f.queries, [f.owner], f.spawns)).toHaveLength(1);
    expect(ownedIdleFinalizerCredit(f.queries, f.bucket, 0, [f.owner], f.spawns)).toBe(4);
    for (let i = 0; i < 4; i++)
      expect(
        ownedIdleFinalizerCredit(
          f.queries,
          f.bucket.filter((_, j) => i !== j),
          0,
          [f.owner],
          f.spawns,
        ),
      ).toBe(0);
    expect(ownedIdleFinalizerCredit(f.queries, f.bucket, 1, [f.owner], f.spawns)).toBe(0);
  });
  it.each([
    "wrong type",
    "wrong agent",
    "wrong incarnation",
    "wrong generation",
    "wrong sequence",
    "not idle",
    "duplicate owner",
    "duplicate spawn",
    "mixed finalizer",
    "failed parent",
    "failed finalizer",
    "wrong marker",
    "partial parent",
    "unapproved isolation",
    "multiple begin",
    "rollback control",
    "multiple candidates",
  ])("rejects Idle finalizer ownership: %s", (mutation) => {
    const f = idleProofFixture();
    const owners = [f.owner];
    switch (mutation) {
      case "wrong type":
        f.owner.type = "AgentSpawned";
        break;
      case "wrong agent":
        f.owner.agentId = "8";
        break;
      case "wrong incarnation":
        f.owner.spawnIncarnationId = "other";
        break;
      case "wrong generation":
        f.owner.executionGeneration = 1;
        break;
      case "wrong sequence":
        f.owner.stateSequence = 3;
        break;
      case "not idle":
        f.owner.state = "working";
        break;
      case "duplicate owner":
        owners.push({ ...f.owner });
        break;
      case "duplicate spawn":
        f.spawns.push({ ...must(f.spawns[0], "spawn") });
        break;
      case "mixed finalizer":
        must(f.bucket[1], "auth").sql = "select 1";
        break;
      case "failed parent":
        must(f.queries[1], "receipt").errorCode = "40001";
        break;
      case "failed finalizer":
        must(f.bucket[2], "delete").errorCode = "40001";
        break;
      case "wrong marker":
        must(f.bucket[2], "delete").parameters = [];
        break;
      case "partial parent":
        f.queries.shift();
        break;
      case "unapproved isolation":
        must(f.queries[0], "begin").sql = "begin isolation level repeatable read";
        break;
      case "multiple begin":
        f.queries.splice(1, 0, { ...must(f.queries[0], "begin") });
        break;
      case "rollback control":
        must(f.queries[2], "query").kind = "rollback";
        break;
      case "multiple candidates": {
        const second = idleProofFixture();
        const marker = "22222222-2222-4222-8222-222222222222";
        for (const q of second.queries) {
          q.transaction = (q.transaction ?? 0) + 2;
          q.issuedAt += 100;
          q.completedAt = (q.completedAt ?? 0) + 100;
          if (q.parameters?.[0] === f.marker) q.parameters[0] = marker;
          if (q.sql === RECEIPT_OWNER_INSERT_SQL && q.parameters) {
            q.parameters[1] = "other";
            q.parameters[5] = 3;
          }
        }
        f.queries.push(...second.queries);
        f.bucket.push(...second.bucket);
        owners.push({ ...second.owner, signalId: "other", stateSequence: 3 });
        break;
      }
    }
    expect(ownedIdleFinalizerCredit(f.queries, f.bucket, 0, owners, f.spawns)).toBe(0);
  });

  const readinessShape = (source: boolean) =>
    cursorSqlText(
      new PgDialect().sqlToQuery(
        sql`SELECT ${taskInputExecutionReadySql({
          taskId: sql`${"task"}`,
          agentId: sql`${1}`,
          ...(source ? { sourceTaskId: sql`${"source"}` } : {}),
        })} AS ready`,
      ).sql,
    );
  const advisoryReadiness = readinessShape(false);
  const lockedReadiness = readinessShape(true);

  /** Charge advisory reads separately; each exact input invocation retains both locked fences. */
  function assertOrdinaryReadiness(m: Measurement): void {
    if (m.flow === "mention") return;
    const total = must(m.buckets.total, "total bucket");
    const readiness = total.queries.filter((q) => q.sql.endsWith(" AS ready"));
    if (m.run === "replay") {
      expect(readiness).toEqual([]);
      return;
    }
    const base = "delivery:coordinator chat delivery";
    const inputs = m.flow === "doc" || m.flow === "concurrent" ? 2 : 1;
    const advisory = readiness.filter((q) => q.transaction === null);
    expect(advisory).toHaveLength(m.flow === "concurrent" ? 4 : 2);
    for (const q of readiness) {
      expect(q.completedAt).toBeDefined();
      expect(q.error).toBeUndefined();
      expect(q.errorCode).toBeUndefined();
      expect(q.kind).toBe("statement");
      expect(q.rowCount).toBe(1);
      expect(cursorSqlText(q.sql)).toBe(
        q.transaction === null ? advisoryReadiness : lockedReadiness,
      );
    }
    for (const q of advisory) expect(q.label).toBe(base);
    const locked = readiness.filter((q) => q.transaction !== null);
    const invocations = new Set(locked.map((q) => q.label));
    expect(invocations.size).toBe(inputs);
    expect(locked).toHaveLength(inputs * 2);
    for (const label of invocations) {
      const match =
        /^delivery:coordinator chat delivery\/input-attempt:(\d+):([0-9a-f-]{36}):\d+$/.exec(
          must(label, "input invocation"),
        );
      expect(match).not.toBeNull();
      const identity = must(match, "own input invocation identity");
      const own = total.queries.filter((q) => q.label === label);
      expect(own.filter((q) => q.kind === "begin")).toHaveLength(2);
      expect(own.filter((q) => q.kind === "commit")).toHaveLength(2);
      expect(total.checkouts.filter((c) => c.label === label)).toHaveLength(2);
      const fences = locked.filter((q) => q.label === label);
      expect(fences).toHaveLength(2);
      expect(new Set(fences.map((q) => q.transaction)).size).toBe(2);
      for (const q of fences) {
        const tx = own.filter(
          (entry) => entry.client === q.client && entry.transaction === q.transaction,
        );
        expect(tx.findIndex((entry) => entry === q)).toBeGreaterThan(
          tx.findIndex(
            (entry) =>
              entry.sql.includes('from "agents"') && entry.sql.endsWith('for update of "agents"'),
          ),
        );
        expect(
          tx.some(
            (entry) =>
              entry.sql.includes('from "agents"') && entry.sql.endsWith('for update of "agents"'),
          ),
        ).toBe(true);
      }
      const start = must(total.queries[0], "run start").issuedAt;
      const end = Math.max(...total.queries.map((q) => q.completedAt ?? q.issuedAt));
      expect(
        h.frames.filter(
          (frame) =>
            frame.type === "SendInput" &&
            frame.sqlPhase === label &&
            frame.agentId === identity[1] &&
            frame.deliveryAttemptId === identity[2] &&
            frame.sentAt >= start &&
            frame.sentAt <= end,
        ),
      ).toHaveLength(1);
    }
    // Each root-handle execute owns one checkout; locked reads use their two existing roots.
    const baseQueries = total.queries.filter((q) => q.label === base);
    expect(total.checkouts.filter((c) => c.label === base)).toHaveLength(
      baseQueries.filter((q) => q.transaction === null || q.kind === "begin").length,
    );
  }

  /** Every chat transaction commits: no variant tolerates a ROLLBACK. */
  function assertBudgets(
    m: Measurement,
    budgets: Partial<Record<string, SqlBudget | null>> = SQL_BUDGETS.chat[m.flow as ChatFlow][
      m.run as ChatRun
    ] ?? {},
  ): void {
    // Mention frame and delivery checkpoints are report-only; they do not enforce SQL budgets.
    // Mention cumulative and total pins include the runningReviewHeadShaForValidator lookup.
    // Origin tails remain in the unchanged cumulative/total gates; this is a
    // diagnostic partition of transactions and input scopes begun before the response boundary.
    // Authority caps add one statement per acquisition, separately from the
    // owner-work ceilings. Keep the raw queries in every measured checkpoint.
    const capCount = (queries: readonly SqlQuery[]) =>
      queries.filter((q) => /set_config\('lock_timeout',\s*CASE/.test(q.sql)).length;
    assertOrdinaryReadiness(m);
    const total = must(m.buckets.total, "total bucket").queries;
    // A start caps its waits before the account lock, once in its reservation and once in its send.
    const startCaps = total.filter(
      (q, i) =>
        capCount([q]) === 1 &&
        total
          .slice(i + 1)
          .find((next) => next.client === q.client)
          ?.sql.startsWith('select "tasks"."project_id", "tasks"."goal_task_id"'),
    ).length;
    expect(startCaps, "two caps ahead of the account lock per started agent").toBe(
      m.flow === "mention" && m.run !== "replay" ? 2 : 0,
    );
    expect(
      capCount(total) - startCaps,
      "one effective-min cap per authority gate acquisition",
    ).toBe(total.filter((q) => /from\s+"?runtime_authority_gates"?/i.test(q.sql)).length);
    const ownership = m.ownership;
    const finalizers =
      m.flow === "mention" && m.run !== "replay" && ownership
        ? ownedReceiptFinalizers(total, ownership.receipts, ownership.spawns)
        : [];
    if (m.flow === "mention" && m.run !== "replay") {
      expect(ownership, "mention scalar ownership").toBeDefined();
      expect(finalizers, "two independently owned receipt finalizers").toHaveLength(2);
      expect(ownership?.spawns).toHaveLength(1);
      for (const proof of finalizers)
        expect({
          agentId: proof.owner.agentId,
          executionGeneration: proof.owner.executionGeneration,
          spawnIncarnationId: proof.owner.spawnIncarnationId,
        }).toEqual(ownership?.spawns[0]);
      expect(finalizers.map((proof) => proof.owner.type).sort()).toEqual([
        "AgentSpawned",
        "AgentStateChanged",
      ]);
    }
    const conditional =
      m.flow === "mention" && m.run !== "replay" && ownership
        ? deferredSourceCredits(total, ownership.frames, ownership.taskId, ownership.projectId)
        : new Set<SqlQuery>();
    const idleCredit =
      m.flow === "mention" && m.run !== "replay" && ownership
        ? ownedIdleFinalizerCredit(
            total,
            m.buckets.settled?.queries ?? [],
            ownership.cut,
            ownership.receipts,
            ownership.spawns,
          )
        : 0;
    const cappedBudgets = Object.fromEntries(
      Object.entries(budgets).map(([checkpoint, budget]) => [
        checkpoint,
        budget == null
          ? budget
          : {
              ...(m.flow === "mention" && m.run === "warm" && checkpoint === "settled"
                ? warmSettledBudget(m.buckets.settled?.queries ?? [])
                : budget),
              statements:
                budget.statements +
                (checkpoint === "settled" ? idleCredit : 0) +
                deferredSourceBucketCredit(conditional, m.buckets[checkpoint]?.queries ?? []) +
                capCount(checkpoint === "auth" ? m.auth : (m.buckets[checkpoint]?.queries ?? [])),
            },
      ]),
    );
    h.assertBudgets(
      m,
      { ...cappedBudgets, settledPriorTail: null, settledPrelude: null },
      {
        singleRequest: m.flow !== "concurrent",
      },
    );
    expectNoDeliveryLazyMarkers(m);
    assertPublication(m);
  }

  /**
   * delivery.ts registers its publications inside the transactions it owns:
   * no recovery marker under a `delivery:*` phase runs outside one.
   */
  function expectNoDeliveryLazyMarkers(m: Measurement): void {
    const queries = must(m.buckets.total, "total bucket").queries;
    const first = queries[0]?.issuedAt ?? Infinity;
    const last = queries.at(-1)?.issuedAt ?? -Infinity;
    const inRun = lazyMarkers.filter(
      (marker) =>
        marker.issuedAt >= first && marker.issuedAt <= last && marker.phase.startsWith("delivery:"),
    );
    const label = `${m.flow}/${m.run}`;
    expect(
      inRun.filter((marker) => marker.fromDelivery).map((marker) => marker.phase),
      `${label}: lazy recovery markers started by delivery.ts`,
    ).toEqual([]);
    const autocommit = queries.filter(
      (q) =>
        q.label?.startsWith("delivery:") === true &&
        q.transaction === null &&
        /insert\s+into\s+"?replica_publication_recoveries"?/i.test(q.sql),
    );
    expect(autocommit.length, `${label}: lazy recovery markers under delivery:*`).toBe(0);
    expect(inRun.length, `${label}: attributed lazy markers`).toBe(autocommit.length);
  }

  /** Flows whose own row's frame precedes every publication statement. */
  const PUBLISHED_AFTER_FRAME = new Set<string>(["plain", "doc", "assess"]);

  /**
   * The run's publication groups match `SQL_BUDGETS.publication`. A single
   * group's marker INSERT runs inside the chat transaction and its DELETE
   * outside every transaction.
   */
  function assertPublication(m: Measurement): void {
    const label = `${m.flow}/${m.run} publication`;
    const p = m.publication;
    if (PUBLISHED_AFTER_FRAME.has(m.flow) && m.run !== "replay")
      expect(p.beforeFrame, `${label}: publication statements before the frame`).toBe(0);
    const counts: PublicationBudget = {
      markerInserts: p.markerInserts,
      markerDeletes: p.markerDeletes,
      lazyInserts: p.lazyInserts,
      maxInsertsPerTx: p.maxInsertsPerTx,
      gateTimeouts: p.gateTimeouts,
    };
    if (m.run === "replay") {
      expect(counts, label).toEqual({
        markerInserts: 0,
        markerDeletes: 0,
        lazyInserts: 0,
        maxInsertsPerTx: 0,
        gateTimeouts: 0,
      });
      return;
    }
    const budget = SQL_BUDGETS.publication[m.flow as ChatFlow | "concurrent"];
    if (!("markerInserts" in budget)) {
      expect(counts, label).toMatchObject(budget);
      expect(counts.markerDeletes, `${label}: every group deletes its marker`).toBe(
        counts.markerInserts,
      );
      return;
    }
    expect(counts, label).toEqual(budget);
    if (budget.markerInserts !== 1) return;
    const queries = must(m.buckets.total, "total bucket").queries;
    const inserts = queries.filter((q) => MARKER_INSERT.test(q.sql));
    expect(
      inserts.map((q) => q.label),
      `${label}: the marker INSERT is in the chat transaction`,
    ).toEqual(["command tx"]);
    const deletes = queries.filter((q) => MARKER_DELETE.test(q.sql));
    expect(deletes, `${label}: one marker DELETE`).toHaveLength(1);
    const [cleanup] = deletes;
    // After the chat commit: the last statement of the group's membership
    // flush transaction, or an autocommit when the group sent no fanout.
    expect(cleanup?.transaction, `${label}: the marker DELETE runs after commit`).not.toBe(
      inserts[0]?.transaction,
    );
    if (cleanup?.transaction == null) return;
    const flush = queries.filter((q) => q.transaction === cleanup.transaction);
    expect(
      flush.slice(-2).map((q) => q.kind),
      `${label}: the marker DELETE is its flush transaction's last statement`,
    ).toEqual(["statement", "commit"]);
    expect(flush.at(-2)).toBe(cleanup);
  }

  /** Project card-counter statements in each chat transaction (the harness's `command tx` phase; one task per chat tx here). */
  function chatTxCardCursors(queries: readonly SqlQuery[]): number[] {
    const byTx = new Map<number, number>();
    for (const q of queries) {
      if (q.label !== "command tx" || q.transaction === null) continue;
      const cursor = /project_task_card_counters/i.test(q.sql) ? 1 : 0;
      byTx.set(q.transaction, (byTx.get(q.transaction) ?? 0) + cursor);
    }
    return [...byTx.values()];
  }

  /** The chat transaction allocates exactly one card cursor for its task. */
  function expectOneChatCardCursor(m: Measurement): void {
    if (m.run === "replay") return;
    const cursors = chatTxCardCursors(must(m.buckets.total, "total bucket").queries);
    expect(Math.max(0, ...cursors), `${m.flow}/${m.run} card cursors per chat tx`).toBe(1);
  }

  it("credits the real deferred-source result pipeline and denies its trusted repeat", async () => {
    const fixture = await createFixture();
    const { taskId, projectId } = fixture.scaffold;
    const boundary = productionTaskEntityMutationBoundary(h.db);
    const version = async () =>
      must(
        (
          await h.observer
            .select({ version: tasks.cardChangeSeq })
            .from(tasks)
            .where(eq(tasks.id, taskId))
        )[0],
        "task version",
      ).version;
    await h.openRun(h.scopeOf(fixture));
    await h.withReplicaPort(async () => {
      h.startRecording(false);
      try {
        await inSqlPhase("deferred regression/fill", () =>
          boundary.settleFill(
            h.db.transaction((tx) => boundary.fillInTransaction(tx, taskId)),
            taskId,
          ),
        );
        const n = must(await version(), "allocated card cursor");
        expect(boundary.get(taskId)?.entity.version).toBe(n);
        await inSqlPhase("deferred regression/writer", () =>
          h.db.transaction((tx) => {
            registerTaskCardUpsert(
              tx,
              { taskId, projectId },
              { touchUpdatedAt: false, boundaryFrame: true },
            );
            return Promise.resolve();
          }),
        );
        expect(await version()).toBe(n + 1);
        expect(boundary.get(taskId)?.entity.version).toBe(n);
        const start = sqlMark(h.trace);
        await inSqlPhase("delivery:chat mention routing", () =>
          publishTaskEntitySources(h.db, [{ taskId, sources: ["pending_agent_inputs"] }]),
        );
        const end = sqlMark(h.trace);
        const gap = sqlSlice(h.trace, start, end).queries;
        const begin = must(
          gap.find((q) => q.kind === "begin"),
          "deferred begin",
        );
        const root = gap.filter(
          (q) => q.client === begin.client && q.transaction === begin.transaction,
        );
        expect(root).toHaveLength(11);
        expect(root.at(-1)?.kind).toBe("commit");
        expect(root.every((q) => q.completedAt !== undefined && !q.error && !q.errorCode)).toBe(
          true,
        );
        const frames = h.ownershipFrames.filter(
          (f) => f.mark.queries >= start.queries && f.mark.queries <= end.queries,
        );
        expect(frames.length).toBeGreaterThan(0);
        for (const f of frames) {
          expect(f).toMatchObject({
            taskId,
            projectId,
            fromVersion: null,
            toVersion: n + 2,
            completeGap: true,
          });
          expect(typeof f.agentInputPending).toBe("boolean");
          expect(f.markerIds).toHaveLength(1);
        }
        expect(await version()).toBe(n + 2);
        expect(boundary.get(taskId)?.entity.version).toBe(n + 2);
        const credits = deferredSourceCredits(h.trace.queries, frames, taskId, projectId);
        // This requires the driver's actual object-mode cursor result, not synthetic ownership.
        expect(root[9]?.fixtureOwnership, "actual final-card result ownership").toEqual({
          taskId,
          projectId,
          version: n + 2,
        });
        expect(credits.size).toBe(7);
        const incomplete = frames.map(({ completeGap: _, ...frame }) => frame);
        expect(deferredSourceCredits(h.trace.queries, incomplete, taskId, projectId).size).toBe(0);
        expect(deferredSourceBucketCredit(credits, gap)).toBe(7);
        expect(deferredSourceBucketCredit(credits, root)).toBe(6);
        const deletion = gap.filter((q) => MARKER_DELETE.test(q.sql));
        expect(deletion).toHaveLength(1);
        expect(deferredSourceBucketCredit(credits, deletion)).toBe(1);
        for (const addition of credits) {
          const partial = gap.filter((q) => q !== addition);
          expect(deferredSourceBucketCredit(credits, partial)).toBe(
            MARKER_DELETE.test(addition.sql) ? 6 : 1,
          );
        }
        const trustedStart = sqlMark(h.trace);
        await inSqlPhase("delivery:chat mention routing", () =>
          publishTaskEntitySources(h.db, [{ taskId, sources: ["pending_agent_inputs"] }]),
        );
        const trusted = sqlSlice(h.trace, trustedStart, sqlMark(h.trace)).queries;
        expect(trusted).toHaveLength(5);
        expect(
          trusted.filter((q) => MARKER_INSERT.test(q.sql) || MARKER_DELETE.test(q.sql)),
        ).toEqual([]);
        expect(deferredSourceCredits(trusted, h.ownershipFrames, taskId, projectId).size).toBe(0);
        expect(deferredSourceBucketCredit(credits, trusted)).toBe(0);
        expect(await version()).toBe(n + 2);
      } finally {
        h.trace.stop();
        h.state.measuring = false;
      }
    });
  });

  /* ── cases ── */

  type Variant = Omit<RunOptions, "run" | "input" | "replay" | "flow"> & {
    text: string;
    documentRefs?: string[];
  };

  async function coldWarmReplay(
    fixture: Fixture,
    flow: ChatFlow,
    cold: Variant,
    warm: Variant,
  ): Promise<Measurement[]> {
    const base = { projectId: fixture.scaffold.projectId, taskId: fixture.scaffold.taskId };
    const input = (v: Variant): ChatInput => ({
      ...base,
      text: v.text,
      commandId: ulid(),
      ...(v.documentRefs ? { documentRefs: v.documentRefs } : {}),
    });
    const coldRun = await measure(fixture, { ...cold, flow, run: "cold", input: input(cold) });
    const warmInput = input(warm);
    const warmRun = await measure(fixture, { ...warm, flow, run: "warm", input: warmInput });
    const replay = await measure(fixture, { flow, run: "replay", input: warmInput, replay: true });
    return [coldRun, warmRun, replay];
  }

  async function freshFixture(options?: Parameters<typeof h.createLiveTask>[1]): Promise<Fixture> {
    resetAuthForTests();
    resetRuntimeConnectionsForTests();
    return createFixture(options);
  }

  it.each([
    { lane: "assignment", first: "discard" },
    { lane: "assignment", first: "route" },
    { lane: "notice", first: "discard" },
    { lane: "notice", first: "route" },
  ] as const)("serializes $lane against Discard ($first first)", async ({ lane, first }) => {
    const fixture = await freshFixture({ liveWorker: lane === "assignment" });
    const { taskId, projectId, userId, coordinator, worker } = fixture.scaffold;
    await h.openRun(h.scopeOf(fixture));
    await h.withReplicaPort(async () => {
      const event = must(
        await appendTaskEvent(h.db, {
          taskId,
          agentId: null,
          source: "user",
          eventType: "UserChat",
          payload: { type: "UserChat", userId, text: "race with Discard" },
        }),
        "chat event",
      );
      const [task] = await h.db.select().from(tasks).where(eq(tasks.id, taskId));
      const recipients = await h.db.select().from(agents).where(eq(agents.taskId, taskId));
      const operations = {
        discard: () =>
          inSqlPhase("discard-race/discard", () =>
            discardChat(h.db, { taskId, projectId, eventId: event.id }, userId),
          ),
        route: () =>
          inSqlPhase("discard-race/route", () =>
            chatRoutingContext.run(
              {
                taskId,
                origin: { userChatEventId: event.id, attemptId: event.id, recipient: null },
              },
              async () => {
                if (lane === "assignment")
                  return assignFromUser(h.db, {
                    task: must(task, "task"),
                    coordinator: must(
                      recipients.find((row) => row.id === coordinator.id),
                      "coordinator",
                    ),
                    agent: must(
                      recipients.find((row) => row.id === worker?.id),
                      "worker",
                    ),
                    content: "race with Discard",
                    commandId: event.id,
                    userId,
                  });
                return deliverOrQueueToAgent(h.db, {
                  taskId,
                  targetAgentId: coordinator.id,
                  payload: "colleague joined",
                  kind: "chat_mention_notice",
                  assessmentIntent: "preserve",
                  notificationId: `discard-race:${event.id}`,
                  interruptAfterInput: false,
                  forceQueue: true,
                });
              },
            ),
          ),
      };
      // Queue both writers behind a real task lock; observe each wait before
      // releasing the blocker to make the winner independent of timing.
      const ready = barrier();
      const release = barrier();
      const holder = h.observer.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .for(TASK_ROW_LOCK);
        ready.release();
        await release.wait;
      });
      void holder.catch(() => {
        ready.release();
      });
      const second = first === "discard" ? "route" : "discard";
      const results: Partial<Record<"discard" | "route", Promise<PromiseSettledResult<object>[]>>> =
        {};
      h.startRecording(false);
      try {
        await ready.wait;
        const waitAtTask = async (side: "discard" | "route") => {
          await waitFor(
            async () => {
              const pid = h.trace.queries.find(
                (q) =>
                  q.label === `discard-race/${side}` &&
                  q.sql.includes('from "tasks"') &&
                  q.sql.endsWith("for no key update") &&
                  q.completedAt === undefined,
              )?.backendPid;
              if (pid === undefined) return false;
              const result = await h.observer.execute<{ blocked: boolean }>(
                sql`select cardinality(pg_blocking_pids(${pid})) > 0 as blocked`,
              );
              return result.rows[0]?.blocked === true;
            },
            { message: `${side} never waited for the task lock` },
          );
        };
        results[first] = Promise.allSettled([
          operations[first]().then((outcome): object => outcome),
        ]);
        await waitAtTask(first);
        results[second] = Promise.allSettled([
          operations[second]().then((outcome): object => outcome),
        ]);
        await waitAtTask(second);
      } finally {
        release.release();
        await holder;
        await Promise.all(Object.values(results));
        h.trace.stop();
        h.state.measuring = false;
      }
      const discard = (await results.discard)?.[0];
      expect(discard).toMatchObject({ status: "fulfilled", value: { alreadyDelivered: false } });
      const route = (await results.route)?.[0];
      if (first === "discard") {
        if (route?.status !== "rejected") throw new Error("Discard did not refuse routing");
        expect(route.reason).toBeInstanceOf(ChatRoutingCancelled);
      } else if (lane === "notice") {
        expect(route).toMatchObject({ status: "fulfilled", value: { outcome: "queued" } });
      }
      const eventRows = await h.observer.select().from(events).where(eq(events.taskId, taskId));
      expect(eventRows.filter((row) => row.eventType === "UserChatCancelled")).toHaveLength(1);
      expect(
        (await h.observer.select().from(todos).where(eq(todos.taskId, taskId))).filter(
          (row) => row.kind === "assignment" && row.content === "race with Discard",
        ),
      ).toHaveLength(first === "route" && lane === "assignment" ? 1 : 0);
      if (lane === "notice")
        expect(
          eventRows.filter(
            (row) =>
              row.payload.type === "SystemInput" && row.payload.kind === "chat_mention_notice",
          ),
        ).toHaveLength(first === "route" ? 1 : 0);
      expect(
        (
          await h.observer
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, taskId))
        ).filter((row) => row.chatOrigin?.userChatEventId === event.id),
      ).toEqual([]);
    });
  });

  it("inventories every registered due-work queue", async () => {
    await h.assertInventoryCoverage(SQL_BUDGETS.idleSweep);
  });

  /** The `/ws/ui` frame kinds a fixture's task socket receives from now on. */
  function recordUiOrder(fixture: Fixture): string[] {
    const kinds: string[] = [];
    fixture.ui.on("message", (data: RawData) => {
      const text = rawText(data);
      // The heartbeat's keepalive lands whenever its interval ticks.
      if (text === WS_KEEPALIVE_FRAME) return;
      const frame = JSON.parse(text) as { type?: string; eventType?: string };
      kinds.push(frame.eventType === undefined ? String(frame.type) : `event:${frame.eventType}`);
    });
    return kinds;
  }

  /**
   * Each published chat (cold, warm; a replay publishes nothing) opens with
   * its transcript frames, then its task entity frames.
   */
  function expectTranscriptFirst(kinds: string[], transcript: string[]): void {
    const starts = kinds.flatMap((kind, i) => (kind === "event:UserChat" ? [i] : []));
    expect(starts[0], kinds.join(", ")).toBe(0);
    expect(starts, kinds.join(", ")).toHaveLength(2);
    for (const [n, start] of starts.entries()) {
      const run = kinds.slice(start, starts[n + 1] ?? kinds.length);
      expect(run.slice(0, transcript.length + 1), kinds.join(", ")).toEqual([
        ...transcript,
        "TaskEntityChanged",
      ]);
    }
  }

  it("plain chat: cold, warm and replay", async () => {
    const fixture = await freshFixture();
    const order = recordUiOrder(fixture);
    const runs = await coldWarmReplay(
      fixture,
      "plain",
      { text: "plain cold message" },
      { text: "plain warm message" },
    );
    for (const m of runs) {
      assertBudgets(m);
      expectOneChatCardCursor(m);
    }
    // The chat and the framing its coordinator received commit together.
    expectTranscriptFirst(order, ["event:UserChat", "event:SystemInput"]);
  }, 120_000);

  it("chat citing a library document: cold, warm and replay", async () => {
    const fixture = await freshFixture();
    const human = { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId };
    const doc = (title: string) =>
      createDocumentAsHuman(h.db, human, {
        placement: "library",
        title,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: `${title} body`,
        rationale: "Cited by the chat SQL budget",
      });
    const first = await doc("Budget doc one");
    const second = await doc("Budget doc two");
    const signals: UserSignal[] = [];
    fixture.user.on("message", (data: RawData) => {
      const signal = parseUserSignalJson(rawText(data));
      if (signal) signals.push(signal);
    });
    const order = recordUiOrder(fixture);
    const runs = await coldWarmReplay(
      fixture,
      "doc",
      { text: "see the first doc", documentRefs: [first.resultRef] },
      { text: "see the second doc", documentRefs: [second.resultRef] },
    );
    for (const m of runs) {
      assertBudgets(m);
      expectOneChatCardCursor(m);
    }
    // The chat, its framing and its document notice commit together; every
    // transcript frame precedes the commit's entity frame.
    expectTranscriptFirst(order, ["event:UserChat", "event:SystemInput", "event:SystemInput"]);
    await expectAttachmentRefillAddsNothing(fixture, signals);
  }, 120_000);

  /**
   * The chat transaction declares `task_attachments`, so its owner
   * card refill already carries what a separate attachment refill would
   * publish. Proof on the browser messages: running that refill afterwards
   * tells the user socket nothing new (entity fields, lazy slices incl. the
   * documents slice, card).
   */
  async function expectAttachmentRefillAddsNothing(
    fixture: Fixture,
    signals: UserSignal[],
  ): Promise<void> {
    const { taskId } = fixture.scaffold;
    const frames = (list: UserSignal[]) =>
      list.flatMap((signal) =>
        signal.type === "TaskEntityChanged" && signal.taskId === taskId ? [signal] : [],
      );
    const cards = (list: UserSignal[]) =>
      list.flatMap((signal) =>
        signal.type === "taskCardChanged" && signal.taskId === taskId ? [signal.card] : [],
      );
    const chat = signals.splice(0);
    const published: Record<string, string> = {};
    const slices = new Set<string>();
    for (const frame of frames(chat)) {
      for (const [field, value] of Object.entries(frame.entity ?? {}))
        published[field] = JSON.stringify(value);
      for (const slice of frame.lazySlices) slices.add(slice);
    }
    expect(slices).toContain("documents");

    await publishDocumentTaskChanges(h.db, {
      taskIds: [taskId],
      sources: ["task_attachments"],
    });
    await h.settle([fixture.ui, fixture.user]);
    const refill = signals.splice(0);
    const unversioned = (fields: object) =>
      Object.entries(fields).filter(([field]) => field !== "version" && field !== "updatedAt");
    for (const frame of frames(refill)) {
      for (const [field, value] of unversioned(frame.entity ?? {}))
        expect(JSON.stringify(value), field).toBe(published[field]);
      for (const slice of frame.lazySlices) expect(slices).toContain(slice);
    }
    const lastChatCard = cards(chat).at(-1);
    for (const card of cards(refill))
      expect(unversioned(card ?? {})).toEqual(unversioned(lastChatCard ?? {}));
  }

  it("chat during assess: cold, warm and replay", async () => {
    // This Result has no repository publication to check before review.
    const fixture = await freshFixture({ scaffold: { repository: false } });
    const { taskId } = fixture.scaffold;
    let resultId = "";
    /** The task is in assess on the Result's current, submitted attempt. */
    const expectSubmittedUnderReview = async () => {
      expect((await resolveTaskState(h.observer, taskId))?.phase).toBe("assess");
      const [current] = await h.observer
        .select({ state: resultAttempts.state })
        .from(taskResults)
        .innerJoin(resultAttempts, eq(resultAttempts.id, taskResults.currentAttemptId))
        .where(eq(taskResults.id, resultId));
      expect(current?.state).toBe("submitted");
    };
    const submit = async () => {
      resultId = (await seedSubmittedResultV2(h.db, taskId, { summary: "Budget result" })).resultId;
      await expectSubmittedUnderReview();
    };
    // The cold chat kept the review: the warm chat meets the same submitted attempt.
    const stillUnderReview = async () => {
      await expectSubmittedUnderReview();
    };
    const runs = await coldWarmReplay(
      fixture,
      "assess",
      { text: "assess cold message", prepare: submit },
      { text: "assess warm message", prepare: stillUnderReview },
    );
    for (const m of runs) {
      assertBudgets(m);
      expectOneChatCardCursor(m);
    }
  }, 120_000);

  it.each([false, true])(
    "chat mentioning a joinable role: cold, warm and replay (forced cursor: %s)",
    async (forceCursor) => {
      const fixture = await freshFixture();
      const spawnStart = h.spawnReceiptActions.length;
      const role = async (name: string) => {
        const id = ulid();
        await h.db.insert(roles).values({
          id,
          projectId: fixture.scaffold.projectId,
          name,
          description: name,
          systemPrompt: name,
          agent: { type: "claude", model: "opus" },
        });
        return id;
      };
      const docs = await role("Docs");
      const writer = await role("Writer");
      // Each route settles after the Spawned receipt of the agent it joined, so
      // its task lock reads the version that receipt's entity install left resident.
      const spawnsBefore = h.spawnReceiptActions.filter(
        (a) => a.stage === "spawn-completed",
      ).length;
      const routes: string[] = [];
      h.gateEffectSettlement((effect) => {
        if (effect.effectKind !== "chat_mention_route") return undefined;
        if (!routes.includes(effect.id)) routes.push(effect.id);
        return h.spawnsCompleted(spawnsBefore + routes.indexOf(effect.id) + 1);
      });
      const order = recordUiOrder(fixture);
      const advance = stateStreamOrder.advanceRuntimeSignalPrefix;
      let cursorCalls = 0;
      let delayedCursorStart: SqlMark | undefined;
      let deferredCursor: (() => Promise<void>) | undefined;
      const spy = vi
        .spyOn(stateStreamOrder, "advanceRuntimeSignalPrefix")
        .mockImplementation(async (...args) => {
          const [, authority, epoch, sequence] = args;
          const label = JSON.stringify([
            "committed-prefix",
            authority.runtimeId,
            authority.connectionId,
            authority.activeConnectionSeq,
            epoch,
            sequence,
          ]);
          cursorInvocations.add(label);
          if (warmStarted) {
            cursorCalls += 1;
            // Hand the real writer to the witness so socket settlement can join
            // receipt/config/publication/routing cleanup before the cursor window.
            if (forceCursor && cursorCalls === 2) {
              expect(deferredCursor, "one deferred cursor writer").toBeUndefined();
              deferredCursor = () => inSqlPhase(label, () => advance(...args), { absolute: true });
              return;
            }
          }
          return inSqlPhase(label, () => advance(...args), { absolute: true });
        });
      let warmStarted = false;
      const prepareWarm = () => {
        warmStarted = true;
        return Promise.resolve();
      };
      const flushDeferredCursor = async () => {
        const flush = must(deferredCursor, "Idle prefix writer deferred before quiescence");
        deferredCursor = undefined;
        delayedCursorStart = sqlMark(h.trace);
        await flush();
      };
      const runs = await (async () => {
        try {
          return await coldWarmReplay(
            fixture,
            "mention",
            { text: `[@Docs](agent://${docs}) draft the notes`, expected: expectedMention(docs) },
            {
              text: `[@Writer](agent://${writer}) polish them`,
              expected: expectedMention(writer),
              prepare: prepareWarm,
              ...(forceCursor ? { afterQuiescence: flushDeferredCursor } : {}),
            },
          );
        } finally {
          // Do not discard a captured real write if an earlier assertion fails.
          try {
            if (deferredCursor) await flushDeferredCursor();
          } finally {
            spy.mockRestore();
            h.gateEffectSettlement(undefined);
          }
        }
      })();
      expect(routes, "one gated route for each of cold and warm").toHaveLength(2);
      expect(cursorCalls, "one prefix flush for each of Spawned and Idle").toBe(2);
      if (forceCursor) {
        expect(
          delayedCursorStart,
          "second cursor flush starts after the routed frame",
        ).toBeDefined();
        const warm = must(runs[1], "warm mention measurement");
        const settled = must(warm.buckets.settled, "warm settled bucket").queries;
        expect(provenCursorAllowance(settled), "complete attributed cursor flush").toBe(1);
        expect(settled, "quiescent forced window contains only the real cursor flush").toHaveLength(
          6,
        );
        const prelude = must(warm.buckets.settledPrelude, "forced cleanup prelude").queries;
        const boundary = must(delayedCursorStart, "cursor boundary");
        const cumulative = must(warm.buckets.toSettled, "warm cumulative bucket").queries;
        expect(cumulative.slice(-6)).toEqual(settled);
        expect(prelude.every((q) => q.issuedAt < must(settled[0], "cursor BEGIN").issuedAt)).toBe(
          true,
        );
        expect(prelude).not.toEqual(expect.arrayContaining(settled));
        expect(boundary.queries).toBe(cumulative.length - settled.length);
        const cursor = must(
          settled.find((q) => q.sql.startsWith('update "runtime_state_stream_cursors"')),
          "cursor update",
        );
        const cursorSql = settled.filter(
          (q) => q.client === cursor.client && q.transaction === cursor.transaction,
        );
        for (const bucket of ["toSettled", "total"]) {
          const queries = must(warm.buckets[bucket], bucket).queries;
          expect(queries).toEqual(expect.arrayContaining(cursorSql));
          expect(queries).toEqual(expect.arrayContaining(prelude));
        }
        assertCursorBudgetRegressions(cursorSql);
      }
      for (const m of runs) {
        assertBudgets(m);
        expectOneChatCardCursor(m);
      }
      const spawnActions = h.spawnReceiptActions.slice(spawnStart);
      expect(new Set(spawnActions.map((action) => action.commandId)).size).toBe(2);
      for (const commandId of new Set(spawnActions.map((action) => action.commandId))) {
        expect(
          spawnActions.filter((action) => action.commandId === commandId).map((a) => a.stage),
        ).toEqual([
          "ack",
          "spawn-completed",
          "idle-emitted",
          "receipts-completed",
          "settlement-started",
        ]);
      }
      // The chat commit's transcript frame leads; the join, spawn and routed
      // input commits publish after it, each as its own group.
      expectTranscriptFirst(order, ["event:UserChat"]);
    },
    120_000,
  );

  it("two messages while the first SendInput is unacknowledged", async () => {
    const fixture = await freshFixture();
    const base = { projectId: fixture.scaffold.projectId, taskId: fixture.scaffold.taskId };
    const first = { ...base, text: "first concurrent message", commandId: ulid() };
    const second = { ...base, text: "second concurrent message", commandId: ulid() };
    const run = await h.openRun(h.scopeOf(fixture));
    const m = await h.withReplicaPort(async () => {
      let holding = true;
      fixture.peer.hold = (command) => holding && command.type === "SendInput";
      h.startRecording(false);
      let firstResponse = null as SqlMark | null;
      const firstCall = request(fixture, first).then((response) => {
        firstResponse = sqlMark(h.trace);
        return response;
      });
      await waitFor(() => fixture.peer.held.length === 1, {
        timeout: 10_000,
        message: "the first SendInput was never written",
      });
      let secondResponse = null as SqlMark | null;
      const secondCall = request(fixture, second).then((response) => {
        secondResponse = sqlMark(h.trace);
        return response;
      });
      // The second commit's publications wait for its own row's frame, which
      // the held first SendInput keeps queued: release the ACK once it commits.
      await waitFor(
        async () =>
          (
            await h.observer
              .select({ id: events.id })
              .from(events)
              .where(
                and(
                  eq(events.taskId, fixture.scaffold.taskId),
                  eq(
                    events.dedupeKey,
                    `composer-input:${fixture.scaffold.userId}:${second.commandId}`,
                  ),
                ),
              )
          ).length === 1,
        { timeout: 10_000, message: "the second chat never committed" },
      );
      holding = false;
      fixture.peer.hold = null;
      for (const commandId of fixture.peer.held.splice(0)) fixture.peer.ack(commandId);
      await Promise.all([firstCall, secondCall]);
      await h.settle(run.scope.sockets);
      const settled = sqlMark(h.trace);
      const frame1 = h.sendInputMark(
        run,
        await expectedAttempt(fixture, first.commandId),
        "concurrent/1",
      );
      const frame2 = h.sendInputMark(
        run,
        await expectedAttempt(fixture, second.commandId),
        "concurrent/2",
      );
      return closeChecked(
        fixture,
        h.closeRun(
          run,
          "concurrent",
          "two inputs",
          {
            cumulative: { frame1, frame2 },
            settledFrom: h.later(
              frame1,
              frame2,
              must(secondResponse, "second response"),
              must(firstResponse, "first response"),
            ),
            settled,
          },
          { settledByTransactionOrigin: true },
        ),
      );
    });
    assertBudgets(m, SQL_BUDGETS.chatConcurrent);
  }, 120_000);

  /* ── row-correlated publication gate ── */

  const GATE_TIMEOUT_MS = 2000;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  /** A functional gate run on the trace; its counts are not part of the baseline. */
  async function gateRun(fixture: Fixture, body: (run: OpenRun) => Promise<void>): Promise<void> {
    publicationGateTestHooks.timeoutMs = GATE_TIMEOUT_MS;
    const run = await h.openRun(h.scopeOf(fixture));
    h.state.browserLog.length = 0;
    try {
      await h.withReplicaPort(async () => {
        h.startRecording(false);
        await body(run);
        await h.settle(run.scope.sockets);
      });
    } finally {
      h.state.measuring = false;
      h.trace.stop();
      delete publicationGateTestHooks.timeoutMs;
    }
  }

  const markerDeletes = () => h.trace.queries.filter((q) => MARKER_DELETE.test(q.sql));

  function chatInput(fixture: Fixture, text: string, documentRefs?: string[]): ChatInput {
    return {
      projectId: fixture.scaffold.projectId,
      taskId: fixture.scaffold.taskId,
      text,
      commandId: ulid(),
      ...(documentRefs ? { documentRefs } : {}),
    };
  }

  async function chatCommitted(fixture: Fixture, commandId: string): Promise<void> {
    await waitFor(
      async () =>
        (
          await h.observer
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.taskId, fixture.scaffold.taskId),
                eq(events.dedupeKey, `composer-input:${fixture.scaffold.userId}:${commandId}`),
              ),
            )
        ).length === 1,
      { timeout: 10_000, message: "the chat never committed" },
    );
  }

  /** Every publication from trace position `since` came at or after `frame`, the gated row's write. */
  function expectPublishedAfter(frame: SqlMark, label: string, since = 0): void {
    const broadcasts = h.state.browserLog.filter((b) => b.mark.queries >= since);
    expect(broadcasts.length, `${label}: published`).toBeGreaterThan(0);
    for (const { mark } of broadcasts)
      expect(mark.queries, `${label}: broadcast before the frame`).toBeGreaterThanOrEqual(
        frame.queries,
      );
    h.trace.queries.forEach((query, index) => {
      if (index >= since && MARKER_DELETE.test(query.sql))
        expect(index, `${label}: marker DELETE before the frame`).toBeGreaterThanOrEqual(
          frame.queries,
        );
    });
  }

  it.each([
    { observation: "prompt", observationDelayMs: 0 },
    { observation: "delayed past timeout", observationDelayMs: GATE_TIMEOUT_MS * 1.25 },
  ])(
    "gate: a lock held ahead of the frame releases publication only by the liveness timeout ($observation commit observation)",
    async ({ observationDelayMs }) => {
      const fixture = await freshFixture();
      const input = chatInput(fixture, "gated behind a held lock");
      const timeouts = publicationGateTimeouts();
      await gateRun(fixture, async (run) => {
        const locked = Promise.withResolvers<null>();
        const unlock = Promise.withResolvers<null>();
        // The delivery locks the runtime's authority gate before it writes the
        // frame; the chat transaction never takes it.
        const holder = h.observer.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT 1 FROM runtime_authority_gates WHERE runtime_id = ${fixture.runtime.runtimeId} FOR UPDATE`,
          );
          locked.resolve(null);
          await unlock.promise;
        });
        let call: Promise<ChatResult> | undefined;
        let firstBroadcast: SqlMark;
        try {
          await locked.promise;
          const started = performance.now();
          call = request(fixture, input);
          await chatCommitted(fixture, input.commandId);
          if (observationDelayMs > 0) await pause(observationDelayMs);
          await pause(GATE_TIMEOUT_MS * 0.75 - (performance.now() - started));
          // Request start precedes gate arming. Only assert absence inside this
          // conservative window: commit observation or timer scheduling can overrun it.
          if (performance.now() - started < GATE_TIMEOUT_MS) {
            expect(h.state.browserLog, "broadcast before the timeout").toEqual([]);
            expect(markerDeletes(), "marker DELETE before the timeout").toEqual([]);
          }

          await waitFor(() => h.state.browserLog.length > 0, {
            timeout: GATE_TIMEOUT_MS * 3,
            message: "the liveness timeout never released the group",
          });
          expect(performance.now() - started).toBeGreaterThanOrEqual(GATE_TIMEOUT_MS);
          expect(publicationGateTimeouts() - timeouts, "timeout releases").toBe(1);
          firstBroadcast = must(h.state.browserLog[0], "first broadcast").mark;
          expect(h.runFrames(run).filter((f) => f.type === "SendInput")).toEqual([]);
          await waitFor(
            () =>
              h.trace.queries.some(
                (query) =>
                  /from\s+"?runtime_authority_gates"?/i.test(query.sql) &&
                  query.error?.includes("lock timeout"),
              ),
            { timeout: 10_000, message: "the held gate never exhausted its bounded wait" },
          );
        } finally {
          // A failed assertion must release the real PG lock before the next case.
          unlock.resolve(null);
          await holder;
          await call;
        }
        await h.settle(run.scope.sockets);
        const frame = h.sendInputMark(
          run,
          await expectedAttempt(fixture, input.commandId),
          "gate/lock",
        );
        expect(
          h.trace.queries.filter((query) => query.kind === "rollback"),
          "the bounded claim wait rolls back before a fresh successful admission",
        ).toHaveLength(1);
        expect(frame.queries).toBeGreaterThan(firstBroadcast.queries);
      });
    },
    60_000,
  );

  it("gate: the chat row frames behind a notice whose ACK is held; the notice frame releases nothing for it", async () => {
    const fixture = await freshFixture();
    const input = chatInput(fixture, "chat behind a held notice");
    const timeouts = publicationGateTimeouts();
    await gateRun(fixture, async (run) => {
      let holding = true;
      fixture.peer.hold = (command) => holding && command.type === "SendInput";
      try {
        // A system notice to the coordinator, written with its own event id.
        const noticeCall = deliverOrQueueToAgent(h.db, {
          taskId: fixture.scaffold.taskId,
          targetAgentId: fixture.scaffold.coordinator.id,
          payload: "gate spec notice",
          interruptAfterInput: false,
          kind: "review_notice",
          notificationId: `gate-notice:${input.commandId}`,
        });
        await waitFor(() => fixture.peer.held.length === 1, {
          timeout: 10_000,
          message: "the notice was never written",
        });
        // The notice's frame released its own group, which publishes and
        // deletes its marker while the notice's ACK stays held.
        await waitFor(() => h.state.browserLog.length > 0 && markerDeletes().length > 0, {
          timeout: 10_000,
          message: "the notice's group never published",
        });
        const since = h.trace.queries.length;
        const call = request(fixture, input);
        await chatCommitted(fixture, input.commandId);
        const chat = await userChatEvent(fixture, input.commandId);
        const sends = () => h.runFrames(run).filter((f) => f.type === "SendInput");
        expect(must(sends()[0], "notice frame").triggeringEventId).not.toBe(chat.id);
        // The notice's held ACK does not hold the lane: the chat row frames
        // behind it, and only that frame releases the chat group.
        await waitFor(() => fixture.peer.held.length === 2, {
          timeout: 10_000,
          message: "the chat row never framed behind the held notice",
        });
        expect(sends().map((f) => f.triggeringEventId)).toContain(chat.id);
        const frame = h.sendInputMark(
          run,
          await expectedAttempt(fixture, input.commandId),
          "gate/notice",
        );
        await call;
        await waitFor(() => h.state.browserLog.some((b) => b.mark.queries >= since), {
          timeout: 10_000,
          message: "the chat group never published",
        });
        expectPublishedAfter(frame, "gate/notice", since);
        expect(publicationGateTimeouts() - timeouts, "timeout releases").toBe(0);

        holding = false;
        fixture.peer.hold = null;
        for (const commandId of fixture.peer.held.splice(0)) fixture.peer.ack(commandId);
        await noticeCall;
        await h.settle(run.scope.sockets);
      } finally {
        fixture.peer.hold = null;
      }
    });
  }, 60_000);

  it("gate: two quick chats release each group on its own row's frame", async () => {
    const fixture = await freshFixture();
    const first = chatInput(fixture, "first queued message");
    const second = chatInput(fixture, "second queued message");
    const timeouts = publicationGateTimeouts();
    await gateRun(fixture, async (run) => {
      let holding = true;
      fixture.peer.hold = (command) => holding && command.type === "SendInput";
      try {
        const firstCall = request(fixture, first);
        await waitFor(() => fixture.peer.held.length === 1, {
          timeout: 10_000,
          message: "the first SendInput was never written",
        });
        const secondCall = request(fixture, second);
        await chatCommitted(fixture, second.commandId);
        // The first ACK stays held; the second row frames behind it.
        await waitFor(() => fixture.peer.held.length === 2, {
          timeout: 10_000,
          message: "the second SendInput never framed behind the held first",
        });

        holding = false;
        fixture.peer.hold = null;
        for (const commandId of fixture.peer.held.splice(0)) fixture.peer.ack(commandId);
        await Promise.all([firstCall, secondCall]);
        await h.settle(run.scope.sockets);
        const frame1 = h.sendInputMark(
          run,
          await expectedAttempt(fixture, first.commandId),
          "gate/queued/1",
        );
        const frame2 = h.sendInputMark(
          run,
          await expectedAttempt(fixture, second.commandId),
          "gate/queued/2",
        );
        const firstOf = new Map<PublicationGroup, SqlMark>();
        for (const { batch, mark } of h.state.browserLog)
          if (!firstOf.has(batch)) firstOf.set(batch, mark);
        expect(firstOf.has(undefined), "a lazy group published").toBe(false);
        expect(firstOf.size, "one group per chat commit").toBe(2);
        const [group1, group2] = [...firstOf.values()];
        expect(must(group1, "group 1").queries).toBeGreaterThanOrEqual(frame1.queries);
        expect(must(group2, "group 2").queries).toBeGreaterThanOrEqual(frame2.queries);
        expect(publicationGateTimeouts() - timeouts, "timeout releases").toBe(0);
      } finally {
        fixture.peer.hold = null;
      }
    });
  }, 60_000);

  /**
   * The runtime's socket belongs to another replica: this process routes to it
   * through a real caller router. `entered` records every command the owner's
   * router is asked to send.
   */
  async function withRemoteOwner(
    fixture: Fixture,
    body: (owner: RemoteOwner) => Promise<void>,
  ): Promise<void> {
    const runtimeId = fixture.runtime.runtimeId;
    const local = must(
      localRuntimePresence().find((p) => p.runtimeId === runtimeId),
      "local runtime presence",
    );
    const [row] = await h.observer.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    const presence: RuntimePresence = {
      ...local,
      connectionId: must(row?.activeConnectionId, "active connection"),
      activeConnectionSeq: must(row?.activeConnectionSeq, "active connection seq"),
      ready: true,
    };
    // The socket is now another replica's: this process routes every command to it.
    resetRuntimeConnectionsForTests();
    const owner: RemoteOwner = { entered: [] };
    const network = replicaTestNetwork();
    const callerTransport = new ReplicaTransport(network.endpoint().io);
    const ownerTransport = new ReplicaTransport(network.endpoint().io);
    const caller = new RuntimeReplicaRouter(h.db, callerTransport, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("the caller has no socket")),
    });
    const ownerRouter = new RuntimeReplicaRouter(h.db, ownerTransport, {
      sessions: () => [presence],
      validate: () => Promise.resolve(true),
      send: (relayed) => {
        owner.entered.push(relayed.message.command);
        return Promise.resolve({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: relayed.message.commandId,
          accepted: true,
        });
      },
    });
    const previous = runtimeReplicaPort();
    try {
      await callerTransport.start();
      await ownerTransport.start();
      await caller.start();
      await ownerRouter.start();
      await waitFor(() => caller.remote(runtimeId) !== undefined, {
        timeout: 5000,
        message: "the owner's presence never reached the caller",
      });
      installRuntimeReplicaPort(caller);
      await body(owner);
    } finally {
      installRuntimeReplicaPort(previous);
      await caller.close();
      await ownerRouter.close();
      await callerTransport.close();
      await ownerTransport.close();
    }
  }

  it("gate (remote): the origin hands the row to the owner replica and its outcome releases the group", async () => {
    const fixture = await freshFixture();
    const input = chatInput(fixture, "chat for the owner replica");
    const timeouts = publicationGateTimeouts();
    await gateRun(fixture, () =>
      withRemoteOwner(fixture, async (owner) => {
        const since = h.trace.queries.length;
        await request(fixture, input);
        await waitFor(() => h.state.browserLog.some((b) => b.mark.queries >= since), {
          timeout: GATE_TIMEOUT_MS / 2,
          message: "the hand-off never released the group",
        });
        expect(publicationGateTimeouts() - timeouts, "timeout releases").toBe(0);
        expect(
          owner.entered.filter((command) => command.type === "SendInput"),
          "SendInput relayed",
        ).toEqual([]);
        const [pending] = await h.observer
          .select({ claim: pendingAgentInputs.dispatchClaimedAt })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, fixture.scaffold.coordinator.id));
        expect(pending, "the row waits for the owner's pass").toBeDefined();
        expect(pending?.claim ?? null, "the origin claimed the row").toBeNull();
        const [demand] = await h.observer
          .select({ runtimeId: schedulerWakeups.runtimeId })
          .from(schedulerWakeups)
          .where(eq(schedulerWakeups.runtimeId, fixture.runtime.runtimeId));
        expect(demand, "the owner's dispatch demand").toBeDefined();
      }),
    );
  }, 60_000);

  it("HTTP route auth issues exactly the caller-path auth statements", async () => {
    const fixture = await freshFixture();
    const base = { projectId: fixture.scaffold.projectId, taskId: fixture.scaffold.taskId };
    const caller = await measure(fixture, {
      flow: "plain",
      run: "warm",
      input: { ...base, text: "caller path", commandId: ulid() },
      record: false,
    });
    const http = await measure(fixture, {
      flow: "plain",
      run: "http",
      input: { ...base, text: "http path", commandId: ulid() },
      transport: "http",
    });
    expect(http.preEntry.length).toBe(caller.auth.length);
    assertBudgets(http);
  }, 120_000);

  it("advances one coherent clock past the runtime lease", async () => {
    const fixture = await freshFixture();
    const run = await h.openRun(h.scopeOf(fixture));
    const runtimeRow = async () =>
      must(
        (
          await h.observer.select().from(runtimes).where(eq(runtimes.id, fixture.runtime.runtimeId))
        )[0],
        "runtime row",
      );
    const leaseExpiry =
      must((await runtimeRow()).connectionLeaseAt, "lease").getTime() +
      RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000;
    const deadline = new Date(
      (await h.dbNow()).getTime() + 2 * RUNTIME_CONNECTION_LEASE_TTL_SECONDS * 1000,
    );
    // A flow-owned deadline beyond the lease: the task's review-ready notification check.
    await h.observer
      .update(tasks)
      .set({ reviewNotifyDueAt: deadline })
      .where(eq(tasks.id, fixture.scaffold.taskId));
    const connectedAt = async (at: Date) =>
      (
        await h.observer
          .select({ id: runtimes.id })
          .from(runtimes)
          .where(and(eq(runtimes.id, fixture.runtime.runtimeId), runtimeConnectedSql(at)))
      ).length === 1;
    const seen: { clock: Date; stage: string; connected: boolean }[] = [];
    const drained = await h.drainDue(run.scope, run.baseline, async (clock, stage) => {
      seen.push({ clock, stage, connected: await connectedAt(clock) });
    });
    expect(drained.clocks.map((c) => c.getTime())).toContain(deadline.getTime());
    expect(deadline.getTime()).toBeGreaterThan(leaseExpiry);
    expect(drained.ran).toContain("review-ready-notification");
    const atDeadline = seen.filter((s) => s.clock.getTime() === deadline.getTime());
    expect(atDeadline.map(({ stage, connected }) => ({ stage, connected }))).toEqual([
      { stage: "before lease", connected: false },
      { stage: "after lease", connected: true },
    ]);
    const runtime = await runtimeRow();
    expect(runtime).toMatchObject({
      status: "connected",
      activeConnectionId: fixture.peer.connectionId,
    });
    const [coordinator] = await h.observer
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.scaffold.coordinator.id));
    expect(coordinator).toMatchObject({ pid: 1234, runtimeId: fixture.runtime.runtimeId });
    // A later chat still reaches the coordinator over the same socket.
    await measure(fixture, {
      flow: "plain",
      run: "warm",
      input: {
        projectId: fixture.scaffold.projectId,
        taskId: fixture.scaffold.taskId,
        text: "after the clock advanced",
        commandId: ulid(),
      },
      record: false,
    });
  }, 120_000);

  it("retryable error revival plus chat binds both card intents in one final statement", async () => {
    // Revival and chat settlement register distinct intents in the same root.
    // Keep this case last: the staged error close leaves runtime_stop, push and
    // MCP-config obligations that every later openRun's global inventory refuses.
    const fixture = await freshFixture();
    const { taskId, projectId } = fixture.scaffold;
    const before = must(await resolveTaskState(h.observer, taskId), "task state");
    await runGuardedTerminalCommand(h.db, {
      taskId,
      commandId: ulid(),
      expectedRevision: before.revision,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: "execute",
        closure: { outcome: "error", cause: "agent_exit" },
      },
      failureReason: "budget revival",
    });
    h.trace.start();
    const [beforeCard] = await h.observer
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    await request(fixture, { projectId, taskId, text: "revive and continue", commandId: ulid() });
    await h.settle([fixture.ui, fixture.user]);
    const cursors = chatTxCardCursors(h.trace.queries);
    h.trace.stop();
    expect(Math.max(0, ...cursors)).toBe(1);
    const [afterCard] = await h.observer
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    expect(afterCard?.version).toBe(must(beforeCard?.version, "initial card version") + 2);
    const after = must(await resolveTaskState(h.observer, taskId), "task state");
    expect(after).toMatchObject({ phase: "execute", cycle: before.cycle + 1 });
  }, 120_000);
});
