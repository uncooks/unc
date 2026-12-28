import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool } from "pg";
import { closeProdPool, getAdmissionDb, getDb } from "@/server/db/client";
import {
  disableParentlessTransactionRoots,
  enableParentlessTransactionRoots,
  instrumentSqlClient,
  scanSql,
  sqlAttributionRequestHook,
} from "@/server/tracing/sql-attribution";
import {
  ExpectedContentionSpanProcessor,
  withExpectedLockContention,
} from "@/server/tracing/expected-contention";
import { context, SpanStatusCode, trace, TraceFlags } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import {
  AlwaysOnSampler,
  InMemorySpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import {
  executeDueWorkItem,
  registerDueWorkJob,
  runDueWorkJobBatch,
  startDueWorkRunner,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { barrier } from "../helpers/postgres";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import * as wakeups from "@/server/scheduler/wakeups";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { claimDueWakeups, requestDispatch } from "@/server/scheduler/wakeups";
import { withSpan } from "@/server/tracing";
import { withDbRetry } from "@/server/db/retry";
import { createTasklessExpiryJob } from "@/server/scheduler/taskless-expiry";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { NOW, seedSchedulerRuntime } from "../helpers/scheduler-foundation";

const exporter = new InMemorySpanExporter();
const sdk = new NodeSDK({
  autoDetectResources: false,
  sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
  spanProcessors: [new ExpectedContentionSpanProcessor(), new SimpleSpanProcessor(exporter)],
});
beforeAll(() => {
  sdk.start();
});
afterEach(() => {
  disableParentlessTransactionRoots();
  exporter.reset();
});
afterAll(async () => {
  await sdk.shutdown();
  trace.disable();
  context.disable();
});

describe("scheduler tracing", () => {
  it("attributes task-status refresh execution to its task instead of the job name", async () => {
    const job: DueWorkJob<{ taskId: string }> = {
      planCases: () => [],
      name: "integration-channel-status-refresh",
      pollMs: 1000,
      concurrency: 1,
      claim: () => Promise.resolve([]),
      run: () => Promise.resolve({ next: null }),
      complete: () => Promise.resolve(),
    };
    await executeDueWorkItem(job, { taskId: "refresh-task" });
    expect(
      exporter.getFinishedSpans().find((span) => span.name === "scheduler.due_work.execute")
        ?.attributes,
    ).toMatchObject({ "job.name": job.name, "owner.id": "refresh-task" });
  });

  it("attributes immediate batch claims and their SQL to the caller's span", async () => {
    const { db, pglite } = await createTestDatabase();
    const remove = registerDueWorkJob({
      name: "test-batch-trace",
      planCases: () => [],
      pollMs: 1000,
      concurrency: 1,
      claim: (connection) =>
        withSpan("test.claim.query", {}, async () => {
          await connection.execute(sql`select 1`);
          return [1];
        }),
      run: () => Promise.resolve({ next: null }),
      complete: () => Promise.resolve(),
    });
    try {
      await withSpan("test.batch.request", {}, async () => {
        expect(await runDueWorkJobBatch(db, "test-batch-trace")).toMatchObject({ claimed: 1 });
      });
      const spans = exporter.getFinishedSpans();
      const claim = spans.find((s) => s.name === "scheduler.due_work.claim");
      const parent = spans.find((s) => s.name === "test.batch.request");
      const query = spans.find((s) => s.name === "test.claim.query");
      expect(claim?.attributes).toMatchObject({
        "job.name": "test-batch-trace",
        trigger: "batch",
        claimed: 1,
      });
      expect(claim?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
      expect(query?.parentSpanContext?.spanId).toBe(claim?.spanContext().spanId);
    } finally {
      remove();
      await destroyTestDatabase(pglite);
    }
  });

  it("reports CI head ages from handler outcomes once per scheduled poll", async () => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { accountId } = await scaffoldTask(db, { withWorker: false });
      const now = new Date();
      // Two pages, each with a retained head first and failing heads after it. Ages fall with n.
      await db.execute(sql`INSERT INTO forge_ci_head_states
          (account_id, provider, host, forge_repo_id, head_sha, authority, project_ids, created_at)
        SELECT ${accountId}, 'github', 'github.com', '1', n::text, '{}', '{}',
          ${now}::timestamptz - CASE n WHEN 0 THEN interval '50 hours' WHEN 1 THEN interval '49 hours'
            ELSE interval '48 hours' END
        FROM generate_series(0, 501) n`);
      let failing = false;
      let inspected = 0;
      const job = createTasklessExpiryJob(db, { includePlanCatalog: true }, () => {
        if (failing) return Promise.reject(new Error("expiry failed"));
        return Promise.resolve([0, 500].includes(inspected++ % 502) ? "retained" : false);
      });
      const runPage = async () => {
        exporter.reset();
        warn.mockClear();
        await withSpan("test.expiry.page", {}, async () => {
          const [item] = await job.claim(db, { limit: 1, now });
          if (!item) throw new Error("missing CI head page");
          await job.run(item, new AbortController().signal).catch(() => undefined);
        });
        const span = exporter.getFinishedSpans().find((s) => s.name === "test.expiry.page");
        return {
          retained: span?.attributes["expiry.retained_age_seconds.forge_ci_head_states"],
          overdue: warn.mock.calls
            .filter(([event]) => event === "taskless_expiry_overdue")
            .map(([, detail]) => detail as object),
        };
      };
      const overdue = (hours: number) => [
        { table: "forge_ci_head_states", oldestAgeSeconds: hours * 3600 },
      ];
      const reported = { retained: 50 * 3600, overdue: overdue(49) };

      job.onScheduledPoll?.();
      expect(await runPage()).toEqual(reported);
      expect(await runPage()).toEqual({ retained: undefined, overdue: [] });
      expect(inspected).toBe(502);

      job.onScheduledPoll?.();
      expect(await runPage()).toEqual(reported);
      expect(await runPage()).toEqual({ retained: undefined, overdue: [] });

      failing = true;
      job.onScheduledPoll?.();
      expect(await runPage()).toEqual({ retained: undefined, overdue: overdue(50) });
    } finally {
      warn.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { name: "only retained rows", ordinary: 0 },
    { name: "a page of ordinary rows behind them", ordinary: 501 },
  ])("reports the retained inbox age once per scheduled poll with $name", async ({ ordinary }) => {
    const { db, pglite } = await createTestDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { accountId } = await scaffoldTask(db, { withWorker: false });
      const now = new Date();
      await db.execute(sql`INSERT INTO integration_inbox
          (account_id, provider, connection_key, occurrence_id, payload_hash, event_class, event_type,
            actor, envelope, payload, access_target, received_at, created_at)
        SELECT ${accountId}, 'fixture', 'retained-age', n::text, repeat('a', 64), 'fresh', 'message',
          '{}', '{}', '{}',
          CASE WHEN n = 0 THEN '{"frozen":{"mode":"pinned_machine"}}'::jsonb ELSE '{}'::jsonb END,
          ${now}::timestamptz,
          ${now}::timestamptz - CASE WHEN n = 0 THEN interval '48 hours' ELSE interval '30 hours' END
        FROM generate_series(0, ${ordinary}::int) n`);
      const job = createTasklessExpiryJob(db, { includePlanCatalog: true });
      const claim = async () => {
        exporter.reset();
        warn.mockClear();
        const [item] = await withSpan("test.expiry.claim", {}, () =>
          Promise.resolve(job.claim(db, { limit: 1, now })),
        );
        const span = exporter.getFinishedSpans().find((s) => s.name === "test.expiry.claim");
        return {
          item,
          retained: span?.attributes["expiry.retained_age_seconds.integration_inbox"],
          overdue: warn.mock.calls
            .filter(([event]) => event === "taskless_expiry_overdue")
            .map(([, detail]) => detail as object),
        };
      };
      const reported = {
        retained: 48 * 3600,
        overdue: ordinary ? [{ table: "integration_inbox", oldestAgeSeconds: 30 * 3600 }] : [],
      };

      job.onScheduledPoll?.();
      const first = await claim();
      expect(first).toMatchObject(reported);
      if (first.item) await job.run(first.item, new AbortController().signal);

      // Leave the refill's page unrun so the next poll starts from the same cursor.
      const refill = await claim();
      expect(refill).toMatchObject({ retained: undefined, overdue: [] });

      job.onScheduledPoll?.();
      const next = await claim();
      expect(next).toMatchObject(reported);
      expect([first, refill, next].map(({ item }) => Boolean(item))).toEqual(
        Array(3).fill(ordinary > 0),
      );
      expect(Boolean(next.item?.page.after)).toBe(ordinary > 0);
    } finally {
      warn.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("isolates producer stores and the waker span from a re-armed scheduled timer", async () => {
    // Real timers preserve the async context at arm time; fake timers run in the advancer's context.
    const { db, pglite } = await createTestDatabase();
    const store = new AsyncLocalStorage<string>();
    const firstScheduled = barrier();
    const ran = barrier();
    const observations: (string | undefined)[] = [];
    let claims = 0;
    const name = "test-isolated-timer";
    const remove = registerDueWorkJob({
      name,
      planCases: () => [],
      pollMs: 25,
      concurrency: 1,
      claim: () => {
        claims++;
        if (claims === 2) firstScheduled.release();
        if (claims !== 3) return Promise.resolve([]);
        observations.push(store.getStore());
        return Promise.resolve([1]);
      },
      run: () => {
        observations.push(store.getStore());
        return Promise.resolve({ next: null });
      },
      complete: () => {
        ran.release();
        return Promise.resolve();
      },
    });
    const runner = startDueWorkRunner(db);
    try {
      await firstScheduled.wait;
      // Join this scheduled attempt so its empty result has armed the backed-off timeout.
      await runner.poll();
      await store.run("producer lease", () =>
        withSpan("test.waker", {}, () => {
          wakeDueWorkJobs([name]);
          return Promise.resolve();
        }),
      );
      await ran.wait;
      expect(observations).toEqual([undefined, undefined]);
      const claim = exporter
        .getFinishedSpans()
        .find(
          (span) =>
            span.name === "scheduler.due_work.claim" &&
            span.attributes.trigger === "scheduled" &&
            span.attributes.claimed === 1,
        );
      expect(claim).toBeDefined();
      expect(claim?.parentSpanContext).toBeUndefined();
    } finally {
      await runner.stop();
      remove();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["normal", "service"] as const)(
    "attributes %s worker queries including renewal and settlement",
    async (lane) => {
      const { db, pglite } = await createTestDatabase();
      const session = await seedSchedulerRuntime(db, "traced-worker", NOW);
      await requestDispatch(db, session.runtimeId, { lane, now: NOW });
      const held = barrier();
      const renewed = barrier();
      const claim = wakeups.claimDueWakeups,
        renew = wakeups.renewWakeupLease,
        complete = wakeups.completeWakeup;
      vi.spyOn(wakeups, "claimDueWakeups").mockImplementation((database, opts) =>
        withSpan("test.worker.claim", { lane: opts.lane ?? "normal" }, () => claim(database, opts)),
      );
      vi.spyOn(wakeups, "completeWakeup").mockImplementation((...args) =>
        withSpan("test.worker.settle", {}, () => complete(...args)),
      );
      vi.spyOn(wakeups, "renewWakeupLease").mockImplementation((...args) =>
        withSpan("test.worker.renew", {}, () => renew(...args)).finally(() => {
          renewed.release();
        }),
      );
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const worker = startSchedulerWorker(db, {
        localSessions: () => [session],
        now: () => NOW,
        pollMs: 120000,
        runPass: async () => {
          await held.wait;
          if (lane === "service") throw new Error("test retry");
          return { nextDueAt: null };
        },
      });
      try {
        await worker.poll();
        await vi.advanceTimersByTimeAsync(wakeups.WAKEUP_RENEW_INTERVAL_MS);
        await renewed.wait;
        held.release();
        await worker.stop();
        const spans = exporter.getFinishedSpans();
        for (const [operation, witness] of [
          ["claim", "claim"],
          ["pass", "settle"],
          ["renew", "renew"],
        ] as const) {
          const parent = spans.find(
            (s) => s.name === "scheduler.wakeup." + operation && s.attributes.lane === lane,
          );
          expect(parent).toBeDefined();
          expect(
            spans.some(
              (s) =>
                s.name === "test.worker." + witness &&
                s.parentSpanContext?.spanId === parent?.spanContext().spanId,
            ),
          ).toBe(true);
        }
      } finally {
        held.release();
        await worker.stop();
        vi.useRealTimers();
        vi.restoreAllMocks();
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("parents stage and async database work under one runtime pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "traced-runtime", NOW);
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
      if (!wakeup) throw new Error("missing wakeup");
      await runRuntimePass(wakeup, {
        db,
        now: () => NOW,
        stages: [
          async (ctx) => {
            await Promise.resolve();
            await withSpan("test.database.query", {}, async () => {
              await ctx.db.execute(sql`select 1`);
            });
            return { more: false, nextDueAt: null };
          },
          () => Promise.resolve({ more: false, nextDueAt: null }),
        ],
      });
      const spans = exporter.getFinishedSpans();
      const pass = spans.find((span) => span.name === "scheduler.runtime.pass");
      const stages = spans.filter((span) => span.name === "scheduler.runtime.stage");
      const query = spans.find((span) => span.name === "test.database.query");
      expect(pass?.attributes["runtime.id"]).toBe(session.runtimeId);
      expect(stages).toHaveLength(2);
      expect(stages.map((span) => span.parentSpanContext?.spanId)).toEqual([
        pass?.spanContext().spanId,
        pass?.spanContext().spanId,
      ]);
      expect(query?.parentSpanContext?.spanId).toBe(stages[0]?.spanContext().spanId);
      expect(query?.spanContext().traceId).toBe(pass?.spanContext().traceId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a stage failure on the stage and the parent pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const session = await seedSchedulerRuntime(db, "failed-traced-runtime", NOW);
      await requestDispatch(db, session.runtimeId, { now: NOW });
      const [wakeup] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now: NOW });
      if (!wakeup) throw new Error("missing wakeup");
      await expect(
        runRuntimePass(wakeup, {
          db,
          now: () => NOW,
          stages: [() => Promise.reject(new Error("stage failed"))],
        }),
      ).rejects.toThrow("stage failed");
      for (const name of ["scheduler.runtime.pass", "scheduler.runtime.stage"]) {
        const span = exporter.getFinishedSpans().find((item) => item.name === name);
        expect(span?.status.code).toBe(SpanStatusCode.ERROR);
        expect(span?.events.some((event) => event.name === "exception")).toBe(true);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["success", "retryable", "run-error", "completion-error"] as const)(
  "traces due-work run and completion with a %s outcome",
  async (kind) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const job: DueWorkJob<{ row: { id: string } }> = {
        planCases: () => [],
        name: "traced-due-work",
        pollMs: 1000,
        concurrency: 4,
        claim: () => Promise.resolve([]),
        run: async () => {
          await withSpan("test.due.run.query", {}, async () => {
            await db.execute(sql`select 1`);
          });
          if (kind === "run-error") throw new Error("run failure");
          return kind === "retryable" ? { retryable: "no progress" } : { next: null };
        },
        complete: async () => {
          await withSpan("test.due.complete.query", {}, async () => {
            await db.execute(sql`select 1`);
          });
          if (kind === "completion-error") throw new Error("completion failure");
        },
      };
      if (kind === "completion-error")
        await expect(executeDueWorkItem(job, { row: { id: "owner-1" } })).rejects.toThrow(
          "completion failure",
        );
      else await executeDueWorkItem(job, { row: { id: "owner-1" } });
      const spans = exporter.getFinishedSpans();
      const execute = spans.find((span) => span.name === "scheduler.due_work.execute");
      expect(execute?.attributes).toMatchObject({ "job.name": job.name, "owner.id": "owner-1" });
      for (const child of spans.filter((span) => span.name.startsWith("test.due."))) {
        expect(child.parentSpanContext?.spanId).toBe(execute?.spanContext().spanId);
        expect(child.spanContext().traceId).toBe(execute?.spanContext().traceId);
      }
      expect(spans.filter((span) => span.name.startsWith("test.due."))).toHaveLength(2);
      expect(execute?.status.code).toBe(
        kind === "success" ? SpanStatusCode.UNSET : SpanStatusCode.ERROR,
      );
      if (kind !== "success")
        expect(execute?.events.some((event) => event.name === "exception")).toBe(true);
      if (kind === "retryable" || kind === "run-error")
        expect(execute?.attributes.retryable).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

/* oxlint-disable typescript/no-restricted-types, typescript/unbound-method -- pg overload forwarding and identity assertions intentionally retain original arguments and methods. */
// The pg-shaped driver seam invokes the production request hook synchronously,
// as instrumentation-pg does, while retaining callback/promise query overloads.
const driverPassword = "never-export-this-password";
function attributedClient(pid: number, { requireParentSpan = false } = {}) {
  const client = new Client({ password: driverPassword });
  Reflect.set(client, "processID", pid);
  const calls: { receiver: object; args: unknown[] }[] = [];
  let failure: Error | undefined;
  let synchronous = false;
  let deferred: Promise<never> | undefined;
  client.query = new Proxy(client.query, {
    apply(_target, receiver: Client, args: unknown[]) {
      calls.push({ receiver, args });
      const config = args[0];
      const text =
        typeof config === "string"
          ? config
          : config &&
              typeof config === "object" &&
              "text" in config &&
              typeof config.text === "string"
            ? config.text
            : "";
      const span =
        !requireParentSpan || trace.getSpan(context.active())
          ? trace.getTracer("@opentelemetry/instrumentation-pg").startSpan("pg.query", {
              attributes: requireParentSpan ? { "db.statement": text, "db.query.text": text } : {},
            })
          : undefined;
      if (span) sqlAttributionRequestHook(span);
      if (deferred) {
        const pending = deferred;
        deferred = undefined;
        return pending.catch((error: unknown) => {
          span?.setStatus({ code: SpanStatusCode.ERROR });
          span?.end();
          throw error;
        });
      }
      const error = failure;
      failure = undefined;
      if (error) {
        span?.recordException("PostgreSQL error of type 'error' occurred (code: 55P03)");
        span?.setStatus({ code: SpanStatusCode.ERROR });
      }
      span?.end();
      if (synchronous && error) throw error;
      const result = { rows: [], rowCount: 0, command: "SELECT", fields: [], oid: 0 };
      const callback = args.at(-1);
      if (typeof callback === "function") {
        Reflect.apply(callback, receiver, [error, result]);
        return undefined;
      }
      return error ? Promise.reject(error) : Promise.resolve(result);
    },
  });
  instrumentSqlClient(client);
  return {
    client,
    calls,
    fail(error: Error, sync = false) {
      failure = error;
      synchronous = sync;
    },
    deferFailure() {
      const { promise, reject } = Promise.withResolvers<never>();
      deferred = promise;
      return reject;
    },
  };
}
const pgSpans = () => exporter.getFinishedSpans().filter((span) => span.name === "pg.query");
const attrs = () => pgSpans().map((span) => span.attributes);
const exportedSpanData = () =>
  exporter.getFinishedSpans().map(({ name, attributes }) => ({ name, attributes }));
const rootKey = "unc.db.transaction.id";
const scopeKey = "unc.db.savepoint.id";
const commandKey = "unc.db.transaction.command";
const connectionKey = "unc.db.connection.id";
const sequenceKey = "unc.db.connection.sequence";
const skippedKey = "unc.db.connection.skipped";
const failedKey = "unc.db.transaction.failed";
const endFailedKey = "unc.db.transaction.end_failed";
const abandonedKey = "unc.db.transaction.abandoned";
const transactionSpans = () =>
  exporter.getFinishedSpans().filter((span) => span.name === "db.transaction");
function finishedTransaction() {
  const spans = transactionSpans();
  const [root] = spans;
  expect(spans).toHaveLength(1);
  if (!root) throw new Error("Expected a finished transaction");
  return root;
}

describe("physical SQL attribution", () => {
  it("counts only issued statements without an attributed span as skipped", async () => {
    enableParentlessTransactionRoots();
    const { client, calls } = attributedClient(120, { requireParentSpan: true });
    const bodySql = "select $1::text as private_body";
    const parentedSql = "select $1::text as private_parented";
    await client.query("select 1");
    await withSpan("parent", {}, () => client.query(parentedSql, ["private-value"]));
    const unsampled = trace.setSpanContext(context.active(), {
      traceId: "0".repeat(31) + "1",
      spanId: "0".repeat(15) + "1",
      traceFlags: TraceFlags.NONE,
    });
    await context.with(unsampled, () => client.query("select 2"));
    await client.query("begin");
    await client.query("savepoint private_scope");
    await client.query(bodySql, ["private-body-value"]);
    await client.query("rollback");
    await withSpan("parent", {}, () => client.query("select 3"));

    const rows = attrs();
    expect(calls).toHaveLength(8);
    expect(rows.map((row) => row[sequenceKey])).toEqual([2, 4, 7, 8]);
    expect(rows.map((row) => row[commandKey])).toEqual([
      "statement",
      "begin",
      "rollback",
      "statement",
    ]);
    expect(rows[0]?.["db.query.text"]).toBe(parentedSql);
    let previous = 0;
    for (const row of rows) {
      expect(row[connectionKey]).toBe(rows[0]?.[connectionKey]);
      const sequence = row[sequenceKey];
      if (typeof sequence !== "number") throw new Error("Expected a numeric sequence");
      expect(row[skippedKey]).toBe(sequence - previous - 1);
      previous = sequence;
    }
    const newAttributes = rows.map((row) =>
      [skippedKey, failedKey, endFailedKey, abandonedKey].map((key) => row[key]),
    );
    const exported = JSON.stringify([newAttributes, finishedTransaction().attributes]);
    for (const text of [
      bodySql,
      parentedSql,
      "private-value",
      "private-body-value",
      driverPassword,
    ])
      expect(exported).not.toContain(text);
  });

  it.each(["commit", "rollback"] as const)(
    "exports only parentless transaction boundaries and one root on %s",
    async (command) => {
      enableParentlessTransactionRoots();
      const { client, calls } = attributedClient(121, { requireParentSpan: true });
      await client.query({ text: "  begin ;  " });
      await client.query("select $1", ["private-value"]);
      await client.query("select 'private-literal'");
      await client.query({ text: `${command};` });

      expect(calls).toHaveLength(4);
      const root = finishedTransaction();
      const rows = attrs();
      const transactionId = rows[0]?.[rootKey];
      const connectionId = rows[0]?.[connectionKey];
      expect(transactionId).toEqual(expect.any(String));
      expect(connectionId).toEqual(expect.any(String));
      expect(root.instrumentationScope.name).toBe("unc.sql-attribution");
      expect(root.parentSpanContext).toBeUndefined();
      expect(root.status.code).toBe(SpanStatusCode.UNSET);
      expect(root.attributes).toEqual({
        [connectionKey]: connectionId,
        [rootKey]: transactionId,
        "unc.db.backend.pid": 121,
        [commandKey]: command,
        [failedKey]: false,
        [endFailedKey]: false,
      });
      expect(rows).toMatchObject([
        {
          [connectionKey]: connectionId,
          [rootKey]: transactionId,
          [commandKey]: "begin",
          [skippedKey]: 0,
          "db.statement": "begin",
          "db.query.text": "begin",
        },
        {
          [connectionKey]: connectionId,
          [rootKey]: transactionId,
          [commandKey]: command,
          [skippedKey]: 2,
          [failedKey]: false,
          "db.statement": command,
          "db.query.text": command,
        },
      ]);
      for (const span of pgSpans()) {
        expect(span.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
        expect(span.spanContext().traceId).toBe(root.spanContext().traceId);
      }
      const exported = JSON.stringify([rows, root.attributes]);
      expect(exported).not.toMatch(/private-|select /);
      expect(exported).not.toContain(driverPassword);
    },
  );

  it("counts a commented parentless BEGIN as skipped without losing its transaction attribution", async () => {
    enableParentlessTransactionRoots();
    const { client, calls, fail } = attributedClient(129, { requireParentSpan: true });
    const begin = { text: "/*private-comment*/ begin" };
    await client.query(begin);
    expect(exporter.getFinishedSpans()).toEqual([]);
    expect(calls[0]?.args[0]).toBe(begin);

    const error = new Error("body failed");
    fail(error);
    await expect(client.query("select 1")).rejects.toBe(error);
    await withSpan("parent", {}, () => client.query("rollback"));

    expect(transactionSpans()).toEqual([]);
    const rows = attrs();
    expect(rows[0]?.[rootKey]).toEqual(expect.any(String));
    expect(rows).toMatchObject([
      {
        [commandKey]: "rollback",
        [failedKey]: true,
        [skippedKey]: 2,
      },
    ]);
    expect(JSON.stringify(exportedSpanData())).not.toMatch(/private-/i);
  });

  it("finalizes the synthetic root without exporting a commented parentless COMMIT", async () => {
    enableParentlessTransactionRoots();
    const { client, calls } = attributedClient(130, { requireParentSpan: true });
    await client.query("begin");
    const commit = { text: "commit -- private-comment" };
    await client.query(commit);

    expect(calls[1]?.args[0]).toBe(commit);
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      "pg.query",
      "db.transaction",
    ]);
    const root = finishedTransaction();
    expect(root.attributes).toMatchObject({ [commandKey]: "commit", [failedKey]: false });
    expect(attrs()).toMatchObject([{ [commandKey]: "begin", [rootKey]: root.attributes[rootKey] }]);
    expect(JSON.stringify(exportedSpanData())).not.toMatch(/private-/i);
  });

  it("keeps parentless transactions untraced when synthetic roots are disabled", async () => {
    disableParentlessTransactionRoots();
    const { client, calls } = attributedClient(122, { requireParentSpan: true });
    await client.query("begin");
    await client.query("select 1");
    await client.query("commit");
    expect(calls).toHaveLength(3);
    expect(exporter.getFinishedSpans()).toEqual([]);
    await withSpan("parent", {}, () => client.query("select 2"));
    expect(attrs()).toMatchObject([{ [sequenceKey]: 4, [skippedKey]: 3 }]);
    expect(attrs()[0]?.[rootKey]).toBeUndefined();
    expect(transactionSpans()).toEqual([]);
  });

  it.each(["rejects", "throws"] as const)(
    "marks both the ROLLBACK and the root failed when a body statement %s",
    async (failure) => {
      enableParentlessTransactionRoots();
      const { client, fail } = attributedClient(123, { requireParentSpan: true });
      const error = new Error("private-body-error");
      await client.query("begin");
      fail(error, failure === "throws");
      if (failure === "throws") expect(() => client.query("select 1")).toThrow(error);
      else await expect(client.query("select 1")).rejects.toBe(error);
      await client.query("rollback");

      const root = finishedTransaction();
      expect(attrs()).toMatchObject([
        { [commandKey]: "begin", [rootKey]: root.attributes[rootKey] },
        {
          [commandKey]: "rollback",
          [rootKey]: root.attributes[rootKey],
          [failedKey]: true,
          [skippedKey]: 1,
        },
      ]);
      expect(root.attributes).toMatchObject({
        [commandKey]: "rollback",
        [failedKey]: true,
        [endFailedKey]: false,
      });
    },
  );

  it("marks a parented transaction's ROLLBACK failed without exporting a synthetic root", async () => {
    enableParentlessTransactionRoots();
    const { client, fail } = attributedClient(124, { requireParentSpan: true });
    const error = new Error("body failed");
    await withSpan("parent", {}, async () => {
      await client.query("begin");
      fail(error);
      await expect(client.query("select 1")).rejects.toBe(error);
      await client.query("rollback");
    });

    const rows = attrs();
    expect(rows.map((row) => row[commandKey])).toEqual(["begin", "statement", "rollback"]);
    expect(rows[0]?.[rootKey]).toEqual(expect.any(String));
    expect(rows.map((row) => row[rootKey])).toEqual(Array(3).fill(rows[0]?.[rootKey]));
    expect(rows[2]?.[failedKey]).toBe(true);
    expect(transactionSpans()).toEqual([]);
  });

  it("keeps a failed COMMIT correlated with Drizzle's ROLLBACK", async () => {
    enableParentlessTransactionRoots();
    const { client, calls, fail } = attributedClient(125, { requireParentSpan: true });
    const error = new Error("commit failed");
    await client.query("begin");
    await client.query("select 1");
    fail(error);
    await expect(client.query("commit")).rejects.toBe(error);
    expect(transactionSpans()).toEqual([]);
    await client.query("rollback");
    client.emit("end");

    expect(calls).toHaveLength(4);
    const root = finishedTransaction();
    const id = root.attributes[rootKey];
    expect(id).toEqual(expect.any(String));
    expect(attrs()).toMatchObject([
      { [commandKey]: "begin", [rootKey]: id },
      { [commandKey]: "commit", [rootKey]: id, [failedKey]: false },
      {
        [commandKey]: "rollback",
        [rootKey]: id,
        [failedKey]: true,
        [endFailedKey]: true,
        "db.statement": "rollback",
        "db.query.text": "rollback",
      },
    ]);
    expect(root.attributes).toMatchObject({
      [commandKey]: "rollback",
      [failedKey]: true,
      [endFailedKey]: true,
    });
    expect(root.attributes[abandonedKey]).toBeUndefined();
  });

  it("finalizes a failed COMMIT's root without exporting a commented recovery ROLLBACK", async () => {
    enableParentlessTransactionRoots();
    const { client, fail } = attributedClient(131, { requireParentSpan: true });
    await client.query("begin");
    const error = new Error("commit failed");
    fail(error);
    await expect(client.query("commit")).rejects.toBe(error);
    await client.query("/*private-comment*/ rollback");

    expect(attrs().map((row) => row[commandKey])).toEqual(["begin", "commit"]);
    expect(finishedTransaction().attributes).toMatchObject({
      [commandKey]: "rollback",
      [failedKey]: true,
      [endFailedKey]: true,
    });
    expect(JSON.stringify(exportedSpanData())).not.toMatch(/private-/i);
  });

  it.each([
    { statement: "rollback", endFailed: true, abandoned: undefined },
    { statement: "commit", endFailed: true, abandoned: true },
    { statement: "select 1", endFailed: false, abandoned: true },
    { statement: "begin", endFailed: false, abandoned: true },
  ])(
    "captures failure of in-flight $statement when the client emits end",
    async ({ statement, endFailed, abandoned }) => {
      enableParentlessTransactionRoots();
      const { client, deferFailure } = attributedClient(126, { requireParentSpan: true });
      if (statement !== "begin") await client.query("begin");
      const reject = deferFailure();
      const pending = client.query(statement);
      const error = new Error("connection terminated");
      // pg emits "end" before the pending query's promise reactions run.
      reject(error);
      client.emit("end");
      expect(transactionSpans()).toEqual([]);
      await expect(pending).rejects.toBe(error);

      const root = finishedTransaction();
      const id = attrs()[0]?.[rootKey];
      expect(id).toEqual(expect.any(String));
      expect(root.attributes).toMatchObject({
        [rootKey]: id,
        [failedKey]: true,
        [endFailedKey]: endFailed,
      });
      if (endFailed) {
        expect(attrs()[1]).toMatchObject({ [commandKey]: statement, [rootKey]: id });
        expect(root.attributes[commandKey]).toBe(statement);
      }
      expect(root.attributes[abandonedKey]).toBe(abandoned);
    },
  );

  it("finishes a rejected BEGIN and clears its id before the next query", async () => {
    enableParentlessTransactionRoots();
    const { client, fail } = attributedClient(127, { requireParentSpan: true });
    const error = new Error("begin failed");
    fail(error);
    await expect(client.query("begin")).rejects.toBe(error);
    const root = finishedTransaction();
    expect(root.attributes[failedKey]).toBe(true);
    expect(root.attributes[endFailedKey]).toBe(false);
    expect(root.attributes[rootKey]).toEqual(expect.any(String));
    expect(root.attributes[rootKey]).toBe(attrs()[0]?.[rootKey]);

    await withSpan("parent", {}, () => client.query("select 1"));
    client.emit("end");
    expect(attrs()).toHaveLength(2);
    expect(attrs()[1]?.[rootKey]).toBeUndefined();
    expect(transactionSpans()).toEqual([root]);
  });

  it("abandons an idle open root when the client emits end", async () => {
    enableParentlessTransactionRoots();
    const { client, calls } = attributedClient(128, { requireParentSpan: true });
    await client.query("begin");
    await client.query("select 1");
    expect(transactionSpans()).toEqual([]);
    client.emit("end");

    expect(calls).toHaveLength(2);
    expect(attrs()).toHaveLength(1);
    expect(finishedTransaction().attributes).toMatchObject({
      [rootKey]: attrs()[0]?.[rootKey],
      [abandonedKey]: true,
      [failedKey]: false,
      [endFailedKey]: false,
    });
  });

  it("scans statements the same with and without separators, comments and literals", () => {
    expect(scanSql("  select 1 from t where a = $1  \n")).toEqual({
      sql: "select 1 from t where a = $1",
      multi: false,
    });
    expect(scanSql("select 'a;b', \"c--d\"")).toEqual({
      sql: "select 'a;b', \"c--d\"",
      multi: false,
    });
    expect(scanSql("select $$a--b;$$")).toEqual({ sql: "select $$a--b;$$", multi: false });
    expect(scanSql("select 1 -- trailing; note\n")).toEqual({ sql: "select 1", multi: false });
    expect(scanSql("select /* x; */ 2")).toEqual({ sql: "select   2", multi: false });
    expect(scanSql("select 1;  ")).toEqual({ sql: "select 1", multi: false });
    expect(scanSql("select 1; select 2")).toEqual({ sql: "select 1; select 2", multi: true });
  });

  it("installs the wrapper on physical connects in both production pools", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://unused:private-password@localhost/unused");
    try {
      for (const db of [getDb(), getAdmissionDb()]) {
        const pool = db.$client;
        expect(pool).toBeInstanceOf(Pool);
        if (!(pool instanceof Pool)) throw new Error("Expected pg Pool");
        const client = new Client();
        const original = client.query;
        pool.emit("connect", client);
        expect(client.query).not.toBe(original);
        const wrapped = client.query;
        pool.emit("connect", client);
        expect(client.query).toBe(wrapped);
      }
    } finally {
      await closeProdPool();
      vi.unstubAllEnvs();
    }
  });

  it("separates concurrent roots under one parent and postcommit/reused-client SQL", async () => {
    const a = attributedClient(101).client;
    const failing = attributedClient(102);
    const b = failing.client;
    await withSpan("shared-parent", {}, async () => {
      await Promise.all([a.query("begin"), b.query("begin isolation level read committed")]);
      failing.fail(new Error("locked"));
      const outcomes = await Promise.allSettled([
        a.query("select $1", ["private-a"]),
        b.query("select $1", ["private-b"]),
      ]);
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected"]);
      await Promise.all([a.query("commit"), b.query("rollback")]);
      await a.query("select 1");
      await a.query("begin");
      await a.query("rollback");
    });
    expect(pgSpans().filter((span) => span.status.code === SpanStatusCode.ERROR)).toHaveLength(1);
    const rows = attrs();
    const first = rows.filter((row) => row["unc.db.backend.pid"] === 101);
    const second = rows.filter((row) => row["unc.db.backend.pid"] === 102);
    expect(first.map((row) => row[sequenceKey])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(second.map((row) => row[sequenceKey])).toEqual([1, 2, 3]);
    expect(first[0]?.[connectionKey]).not.toBe(second[0]?.[connectionKey]);
    expect(first[0]?.[rootKey]).toEqual(expect.any(String));
    expect(new Set(first.slice(0, 3).map((row) => row[rootKey])).size).toBe(1);
    expect(new Set(second.map((row) => row[rootKey])).size).toBe(1);
    expect(first[0]?.[rootKey]).not.toBe(second[0]?.[rootKey]);
    expect(first[3]?.[rootKey]).toBeUndefined();
    expect(first[4]?.[rootKey]).not.toBe(first[0]?.[rootKey]);
    expect(first[4]?.[rootKey]).toBe(first[5]?.[rootKey]);
    expect(first.map((row) => row[commandKey])).toEqual([
      "begin",
      "statement",
      "commit",
      "statement",
      "begin",
      "rollback",
    ]);
    const parent = exporter.getFinishedSpans().find((span) => span.name === "shared-parent");
    expect(
      pgSpans().every((span) => span.parentSpanContext?.spanId === parent?.spanContext().spanId),
    ).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/private-|never-export/);
  });

  it("reconstructs nested release and rollback-to, including duplicate savepoint names", async () => {
    const { client } = attributedClient(103);
    for (const text of [
      "begin",
      'savepoint "private-scope"',
      "select 1",
      "savepoint inner_scope",
      "select 2",
      'rollback to savepoint "private-scope"',
      "select 3",
      'savepoint "private-scope"',
      'release savepoint "private-scope"',
      "select 4",
      'release "private-scope"',
      "select 5",
      "commit",
    ])
      await client.query(text);
    const rows = attrs();
    expect(new Set(rows.map((row) => row[rootKey])).size).toBe(1);
    expect(rows[0]?.[rootKey]).toEqual(expect.any(String));
    expect(rows.map((row) => row["unc.db.savepoint.depth"])).toEqual([
      0, 1, 1, 2, 2, 1, 1, 2, 2, 1, 1, 0, 0,
    ]);
    for (const index of [2, 5, 6, 9, 10]) expect(rows[index]?.[scopeKey]).toBe(rows[1]?.[scopeKey]);
    expect(rows[3]?.[scopeKey]).not.toBe(rows[1]?.[scopeKey]);
    expect(rows[7]?.[scopeKey]).toBe(rows[8]?.[scopeKey]);
    expect(rows[7]?.[scopeKey]).not.toBe(rows[1]?.[scopeKey]);
    expect(rows[11]?.[scopeKey]).toBeUndefined();
    expect(JSON.stringify(rows)).not.toMatch(/private-scope|inner_scope/);
  });

  it("preserves callback/config/promise arguments, receivers, results and errors, and installs once", async () => {
    const { client, calls, fail } = attributedClient(104);
    const installed = client.query;
    instrumentSqlClient(client);
    expect(client.query).toBe(installed);
    const config = { text: "select $1", values: ["private-value"], name: "private-prepared" };
    const result = await client.query(config);
    expect(result.rows).toEqual([]);
    expect(calls[0]?.args).toEqual([config]);
    expect(calls[0]?.receiver).toBe(client);
    const error = new Error("private-driver-error");
    fail(error);
    await expect(client.query("select 1")).rejects.toBe(error);
    fail(error, true);
    expect(() => client.query("select 1")).toThrow(error);
    fail(error);
    let received: Error | undefined;
    const callback = (err: Error) => {
      received = err;
    };
    const returned = Reflect.apply(client.query, client, [config, callback]) as undefined;
    expect(returned).toBeUndefined();
    expect(received).toBe(error);
    expect(calls[3]?.args).toEqual([config, callback]);
    expect(JSON.stringify(attrs())).not.toMatch(/private-/);
  });

  it("keeps attribution on expected-contention failures even when their status becomes UNSET", async () => {
    const { client, fail } = attributedClient(105);
    await withExpectedLockContention(async () => {
      await client.query("begin");
      fail(new Error("locked"));
      await expect(client.query("select 1 for update nowait")).rejects.toThrow("locked");
      await client.query("rollback");
    });
    const rows = pgSpans();
    expect(new Set(rows.map((span) => span.attributes[rootKey])).size).toBe(1);
    expect(rows[1]?.status.code).toBe(SpanStatusCode.UNSET);
    expect(rows[1]?.attributes["db.expected_contention"]).toBe(true);
    expect(rows[1]?.events[0]?.attributes?.["exception.message"]).toContain("55P03");
    expect(rows[0]?.attributes["db.expected_contention"]).toBeUndefined();
    expect(rows[2]?.attributes[commandKey]).toBe("rollback");
  });

  it("ignores semicolons in comments and literals inside an attributed transaction", async () => {
    const { client } = attributedClient(107);
    const statements = [
      "/* opening; comment */ begin",
      `WITH card_input (ordinal) AS MATERIALIZED (
      VALUES (1)
    ), card_locked AS MATERIALIZED (
      -- Rows the transaction does not hold yet lock in every task locker's
      -- parent-first order before the stamp UPDATE takes them; held rows re-lock.
      SELECT ordinal FROM card_input
    )
    SELECT ordinal FROM card_locked`,
      "select 1 /* outer /* nested; */ still; comment */ + 1",
      "select ';', 'it''s; -- not a comment', E'\\'; still literal'",
      'select 1 as "odd;""name"',
      "select $$;$$, $tag$ ; $$ ; $tag$, $1::text",
      "select 1; -- trailing; comment",
      "-- leading comment; with separator\ncommit",
    ];
    for (const text of statements) await client.query(text);
    const rows = attrs();
    expect(rows.map((row) => row[commandKey])).toEqual([
      "begin",
      "statement",
      "statement",
      "statement",
      "statement",
      "statement",
      "statement",
      "commit",
    ]);
    expect(rows.every((row) => row["unc.db.transaction.attributable"] === true)).toBe(true);
    expect(rows[0]?.[rootKey]).toEqual(expect.any(String));
    expect(new Set(rows.map((row) => row[rootKey])).size).toBe(1);
    exporter.reset();
    await client.query("begin");
    await client.query("select 1 -- c;\n; select 2");
    await client.query("commit");
    const multi = attrs();
    expect(multi[1]?.[commandKey]).toBe("unattributable");
    expect(multi[2]?.[rootKey]).toBeUndefined();
  });

  it("downgrades 55P03 only inside the retried transaction scope, not after it", async () => {
    const { client, fail } = attributedClient(108);
    const locked = () => Object.assign(new Error("locked"), { code: "55P03" });
    let attempts = 0;
    await expect(
      withDbRetry(
        async () => {
          attempts++;
          await withExpectedLockContention(async () => {
            if (attempts === 1) fail(locked());
            await client.query("select 1 for update nowait");
          });
          if (attempts === 2) {
            fail(locked());
            await client.query("select 2 for update");
          }
        },
        { extraRetryableCodes: new Set(["55P03"]), maxRetries: 1, sleep: () => Promise.resolve() },
      ),
    ).rejects.toThrow("busy, try again");
    const spans = pgSpans();
    expect(spans.map((span) => span.status.code)).toEqual([
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
      SpanStatusCode.ERROR,
    ]);
    expect(spans[0]?.attributes["db.expected_contention"]).toBe(true);
    expect(spans[1]?.attributes["db.expected_contention"]).toBeUndefined();
    expect(spans[2]?.attributes["db.expected_contention"]).toBeUndefined();
  });

  it("tracks untraced BEGINs and fails closed on unsupported multi-statement/chained controls", async () => {
    const { client } = attributedClient(106);
    await client.query("begin");
    exporter.reset();
    await client.query("select 1");
    expect(attrs()[0]?.[rootKey]).toEqual(expect.any(String));
    await client.query("commit; begin");
    await client.query("select 1");
    await client.query("rollback");
    await client.query("begin");
    await client.query("commit and chain");
    const rows = attrs();
    for (const index of [1, 2, 3, 5]) {
      expect(rows[index]?.["unc.db.transaction.attributable"]).toBe(false);
      expect(rows[index]?.[rootKey]).toBeUndefined();
    }
    expect(rows[4]?.[rootKey]).toEqual(expect.any(String));
  });
});
