import { TEST_CONNECTION_ID, testSignalContext } from "../helpers/runtime-signal";
/**
 * Handshake `capacity` persistence: a Handshake signal carrying
 * `capacity: { cpuCores, totalRamBytes }` persists those onto the runtime row
 * as display telemetry; an absent
 * `capacity` (older runtime builds) leaves both columns null.
 */
import { afterAll, beforeAll, describe, expect, it, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  EXPECTED_CONTENTION_ATTRIBUTE,
  ExpectedContentionSpanProcessor,
} from "@/server/tracing/expected-contention";
import {
  AdmissionBudgetExpiredError,
  withAdmissionTransaction,
} from "@/server/runtime/admission-db";
import { RuntimeAlreadyConnectedError, StaleAdmissionError } from "@/server/kbs/admission-errors";
import { runtimes } from "@/server/db/schema";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { handshakeCapacitySchema } from "@/server/runtime/protocol";
import { MAX_RUNTIME_CPU_CORES, MAX_RUNTIME_TOTAL_RAM_BYTES } from "@/server/runtime/protocol";

vi.mock("@/server/engine/user-signals", () => ({
  publishForRuntime: vi.fn().mockResolvedValue(undefined),
}));

function fakeCtx(): RuntimeSignalContext {
  // Pre-handshake shape (runtimeId still null), with a spy that COMMITS —
  // a falsy return would make the handshake path skip registration.
  return testSignalContext({ runtimeId: null, acceptHandshake: vi.fn(() => true) });
}

function makeSpan() {
  return trace.getTracer("test").startSpan("test");
}

async function withAdmissionClock(run: (clock: { now: number }) => Promise<void>): Promise<void> {
  const clock = { now: performance.now() };
  const now = vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  try {
    await run(clock);
  } finally {
    now.mockRestore();
  }
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

describe("handshake capacity persistence", () => {
  it("accepts the bounded wire limits", () => {
    expect(
      handshakeCapacitySchema.parse({
        cpuCores: MAX_RUNTIME_CPU_CORES,
        totalRamBytes: MAX_RUNTIME_TOTAL_RAM_BYTES,
      }),
    ).toEqual({
      cpuCores: MAX_RUNTIME_CPU_CORES,
      totalRamBytes: MAX_RUNTIME_TOTAL_RAM_BYTES,
    });
  });

  it.each([
    { cpuCores: MAX_RUNTIME_CPU_CORES + 1, totalRamBytes: 2 ** 30 },
    { cpuCores: 1, totalRamBytes: MAX_RUNTIME_TOTAL_RAM_BYTES + 1 },
    { cpuCores: -1, totalRamBytes: 2 ** 30 },
    { cpuCores: 1.5, totalRamBytes: 2 ** 30 },
    { cpuCores: 1, totalRamBytes: -1 },
  ])("rejects invalid handshake capacity before persistence: %o", (capacity) => {
    expect(() => handshakeCapacitySchema.parse(capacity)).toThrow();
  });

  it("persists cpuCores/totalRamBytes from the handshake's capacity field", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });

      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "0.0.0-test",
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
          capacity: { cpuCores: 8, totalRamBytes: 16 * 2 ** 30 },
        },
        fakeCtx(),
        span,
      );
      span.end();

      const row = (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0];
      expect(row?.cpuCores).toBe(8);
      expect(row?.totalRamBytes).toBe(16 * 2 ** 30);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves cpuCores/totalRamBytes null when capacity is absent from the handshake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });
      // Pre-seed non-null values to prove a capacity-less handshake resets them to null
      // (an older runtime build reconnecting after a prior capacity-reporting build).
      await db
        .update(runtimes)
        .set({ cpuCores: 4, totalRamBytes: 4 * 2 * 2 ** 30 })
        .where(eq(runtimes.id, runtimeId));

      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "0.0.0-test",
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        },
        fakeCtx(),
        span,
      );
      span.end();

      const row = (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1))[0];
      expect(row?.cpuCores).toBeNull();
      expect(row?.totalRamBytes).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// Budget and fresh-transaction retry contract shared by lookup, preparation and proof.
describe("admission database budget", () => {
  it("retries lock contention in a fresh transaction and retains the deadline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await withAdmissionClock(async (clock) => {
        const deadline = clock.now + 40;
        const transactions = new Set<object>();
        let attempts = 0;
        const value = await withAdmissionTransaction(db, { admissionDeadline: deadline }, (tx) => {
          transactions.add(tx);
          clock.now += 10;
          if (++attempts === 1)
            return Promise.reject(Object.assign(new Error("busy"), { code: "55P03" }));
          return Promise.resolve("admitted");
        });
        expect(value).toBe("admitted");
        expect(attempts).toBe(2);
        expect(transactions.size).toBe(2);
        expect(clock.now).toBeLessThan(deadline);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops retrying when the socket budget expires", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await withAdmissionClock(async (clock) => {
        let attempts = 0;
        await expect(
          withAdmissionTransaction(db, { admissionDeadline: clock.now + 40 }, () => {
            attempts++;
            clock.now += 25;
            return Promise.reject(Object.assign(new Error("busy"), { code: "55P03" }));
          }),
        ).rejects.toThrow("admission_failed");
        expect(attempts).toBe(2);
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses the injected database for both pool getters", async () => {
    const { getAdmissionDb, getDb } = await import("@/server/db/client");
    const { db, pglite } = await createTestDatabase();
    try {
      expect(getAdmissionDb()).toBe(db);
      expect(getDb()).toBe(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("handshake nonwaiting admission", () => {
  it("retries the preparation gate and completes both phases", async () => {
    const gates = await import("@/server/runtime/authority-gate");
    const original = gates.lockRuntimeAuthorityGates;
    const spy = vi.spyOn(gates, "lockRuntimeAuthorityGates");
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      let first = true;
      spy.mockImplementation(async (...args) => {
        if (first) {
          first = false;
          throw Object.assign(new Error("gate busy"), { code: "55P03" });
        }
        return original(...args);
      });
      const ctx = { ...fakeCtx(), admissionDeadline: performance.now() + 2000 };
      const span = makeSpan();
      await handleHandshakeSignal(
        db,
        {
          connectionId: TEST_CONNECTION_ID,
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: [],
        },
        ctx,
        span,
      );
      span.end();
      expect(ctx.acceptHandshake).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[3]).toEqual({ noWait: true });
      expect(spy.mock.calls[1]?.[3]).toEqual({ noWait: true });
    } finally {
      spy.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("admission lock-contention telemetry", () => {
  const exporter = new InMemorySpanExporter();
  let sdk: NodeSDK;
  beforeAll(() => {
    sdk = new NodeSDK({
      // Detected resources resolve asynchronously, and SimpleSpanProcessor holds
      // every export until they do: on a loaded runner the spans would land after
      // the assertions, inside the next test's window.
      autoDetectResources: false,
      spanProcessors: [new ExpectedContentionSpanProcessor(), new SimpleSpanProcessor(exporter)],
    });
    sdk.start();
  });
  afterAll(async () => {
    await sdk.shutdown();
  });
  beforeEach(() => {
    exporter.reset();
  });

  /** What instrumentation-pg 0.70 records on a failed query span, then the query's rejection. */
  async function pgQuery(code: string, message: string): Promise<never> {
    await Promise.resolve();
    const span = trace
      .getTracer("@opentelemetry/instrumentation-pg")
      .startSpan("pg.query:SELECT unc");
    span.recordException(`PostgreSQL error of type 'error' occurred (code: ${code})`);
    span.setStatus({ code: SpanStatusCode.ERROR, message });
    span.end();
    throw Object.assign(new Error(message), { code });
  }
  const LOCKED = 'could not obtain lock on row in relation "runtime_authority_gates"';
  const spans = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);
  const admissionSpan = () => {
    const [span] = spans("runtime.admission");
    if (!span) throw new Error("runtime.admission span missing");
    return span;
  };

  async function withDb<T>(fn: (db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) => T) {
    const { db, pglite } = await createTestDatabase();
    try {
      return await fn(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  }

  it("exports a retried NOWAIT 55P03 inside admission without an ERROR span", async () => {
    await withDb(async (db) => {
      let attempts = 0;
      const value = await withAdmissionTransaction(
        db,
        { admissionDeadline: performance.now() + 1000 },
        async () => {
          if (++attempts === 1) await pgQuery("55P03", LOCKED);
          return "admitted";
        },
      );
      expect(value).toBe("admitted");
      const [pg] = spans("pg.query:SELECT unc");
      expect(pg?.status.code).toBe(SpanStatusCode.UNSET);
      expect(pg?.attributes[EXPECTED_CONTENTION_ATTRIBUTE]).toBe(true);
      expect(admissionSpan().status.code).toBe(SpanStatusCode.UNSET);
      expect(admissionSpan().attributes["admission.attempts"]).toBe(2);
      expect(
        exporter.getFinishedSpans().filter((s) => s.status.code === SpanStatusCode.ERROR),
      ).toEqual([]);
    });
  });

  it("keeps a non-55P03 failure inside admission ERROR and leaves the admission span to the caller", async () => {
    await withDb(async (db) => {
      await expect(
        withAdmissionTransaction(db, { admissionDeadline: performance.now() + 1000 }, () =>
          pgQuery("23505", "duplicate key value violates unique constraint"),
        ),
      ).rejects.toThrow("duplicate key");
      const [pg] = spans("pg.query:SELECT unc");
      expect(pg?.status.code).toBe(SpanStatusCode.ERROR);
      expect(pg?.attributes).not.toHaveProperty(EXPECTED_CONTENTION_ATTRIBUTE);
      expect(admissionSpan().status.code).toBe(SpanStatusCode.UNSET);
    });
  });

  it("keeps a 55P03 outside admission ERROR", async () => {
    await expect(pgQuery("55P03", LOCKED)).rejects.toThrow(LOCKED);
    const [pg] = spans("pg.query:SELECT unc");
    expect(pg?.status.code).toBe(SpanStatusCode.ERROR);
    expect(pg?.attributes).not.toHaveProperty(EXPECTED_CONTENTION_ATTRIBUTE);
  });

  it("exports an ERROR admission span when the budget expires under contention", async () => {
    await withDb((db) =>
      withAdmissionClock(async (clock) => {
        const error = await withAdmissionTransaction(
          db,
          { admissionDeadline: clock.now + 40 },
          () => {
            clock.now += 25;
            return pgQuery("55P03", LOCKED);
          },
        ).catch((caught: Error) => caught);
        expect(error).toBeInstanceOf(AdmissionBudgetExpiredError);
        expect((error as AdmissionBudgetExpiredError).cancelled).toBe(false);
        expect(admissionSpan().status.code).toBe(SpanStatusCode.ERROR);
        expect(admissionSpan().attributes["admission.attempts"]).toBe(2);
        const querySpans = spans("pg.query:SELECT unc");
        expect(querySpans).toHaveLength(2);
        for (const pg of querySpans) expect(pg.status.code).toBe(SpanStatusCode.UNSET);
      }),
    );
  });

  it.each(["before a retry", "after a successful run"] as const)(
    "records a cancellation %s with time left as a rejection, not an ERROR",
    async (site) => {
      await withDb(async (db) => {
        let socketValid = true;
        const error = await withAdmissionTransaction(
          db,
          { admissionDeadline: performance.now() + 5000, isSocketValid: () => socketValid },
          async () => {
            socketValid = false;
            if (site === "before a retry") await pgQuery("55P03", LOCKED);
            return "admitted";
          },
        ).catch((caught: Error) => caught);
        expect(error).toBeInstanceOf(AdmissionBudgetExpiredError);
        expect((error as Error).message).toBe("admission_failed");
        expect((error as AdmissionBudgetExpiredError).cancelled).toBe(true);
        const span = admissionSpan();
        expect(span.status.code).toBe(SpanStatusCode.UNSET);
        expect(span.attributes["rejection.reason"]).toBe("admission_cancelled");
        expect(span.attributes["admission.attempts"]).toBe(1);
      });
    },
  );

  it.each([
    ["stale token or key-set", () => new StaleAdmissionError()],
    ["superseded connection", () => new RuntimeAlreadyConnectedError()],
  ] as const)(
    "propagates a %s refusal unchanged without an ERROR admission span",
    async (_label, refusal) => {
      await withDb(async (db) => {
        const thrown = refusal();
        await expect(
          withAdmissionTransaction(db, { admissionDeadline: performance.now() + 1000 }, () =>
            Promise.reject(thrown),
          ),
        ).rejects.toBe(thrown);
        expect(admissionSpan().status.code).toBe(SpanStatusCode.UNSET);
        expect(admissionSpan().events).toEqual([]);
      });
    },
  );
});
