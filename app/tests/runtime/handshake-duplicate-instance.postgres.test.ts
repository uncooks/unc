import * as runtimeRows from "@/server/runtime/runtime-row-lock";
import * as authorityGates from "@/server/runtime/authority-gate";
import WsClient from "ws";
import { flattenedDecrypt, importJWK } from "jose";
import * as trusteeVerifier from "@/server/kbs/trustee-verifier";
import { handshakeAckSchema, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { authorityForRuntime } from "@/server/runtime/connection";
import {
  createTestTrusteeAccount,
  createTestTrusteeKeyPair,
  recordTestLaunchKey,
  signTestTrusteeToken,
  TEST_LAUNCH_IMAGE_DIGEST,
} from "../fixtures/kbs";
import {
  handleAdmissionProof,
  handleHandshakeSignal as stageHandshake,
} from "@/server/runtime/signals/handshake";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import type { PendingAdmission } from "@/server/runtime/connection";
import type { HandshakeAckMessage } from "@/server/runtime/protocol";
import { admissionProofFor, issueTestAdmissionToken } from "../helpers/runtime-admission";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  appRelations,
  memories,
  memoryKinds,
  memoryStages,
  runtimeAuthorityGates,
} from "@/server/db/schema";
import { computeMemoryHealth } from "@/server/engine/memory/health";
import { searchMemoriesForRole } from "@/server/engine/memory/search";
import * as memoryEmbedding from "@/server/engine/memory/embedding/embed";
import { Pool, type PoolClient } from "pg";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import {
  withAdmissionTransaction,
  AdmissionBudgetExpiredError,
} from "@/server/runtime/admission-db";
import { describeDbError } from "@/server/db/error";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { closeProdPool, getAdmissionDb, getDb, setTestDb, type AppDb } from "@/server/db/client";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectFixture, insertTaskWithBaselineState } from "../helpers/postgres-task-state";
import { instrumentPostgresPool, trackPostgresPoolClosure } from "../helpers/postgres";
import { waitFor } from "../helpers/assert";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import RuntimeWebSocket from "../helpers/runtime-test-websocket";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";
/**
 * Real-PostgreSQL proof that two runtime processes racing for one free runtime
 * id leave exactly one authoritative session.
 *
 * Each replica runs its handshake on its own connection. The guarded sequence
 * allocation (`allocateRuntimeConnectionSeq`) keeps a second process out.
 * After the row-lock wait, PostgreSQL re-evaluates the allocation guard against
 * the committed takeover. PGlite has one backend and cannot block, so both
 * claims live here.
 *
 * Run: `pnpm test:postgres-concurrency tests/runtime/handshake-duplicate-instance.postgres.test.ts`
 */
import { and, eq, sql } from "drizzle-orm";
import { trace } from "@opentelemetry/api";
import type WebSocket from "ws";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { ulid } from "ulid";
import { runtimes } from "@/server/db/schema";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import {
  allocateRuntimeConnectionSeq,
  refreshRuntimeConnectionLease,
} from "@/server/runtime/connection-lease";
import {
  claimExpiredRuntimeConnections,
  releaseExpiredRuntimeConnection,
  resetLeaseExpiryStateForTests,
} from "@/server/runtime/connection-lease-expiry";
import { registerDueWorkJob, startDueWorkRunner } from "@/server/scheduler/due-work";
import { TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { RUNTIME_ALREADY_CONNECTED_CLOSE_CODE } from "@/server/runtime/protocol";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type ObservedPostgresQuery,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedAccount } from "../helpers/secrets";
import { testSignalContext } from "../helpers/runtime-signal";

const INSTANCE_X = "00000000-0000-4000-8000-0000000000a1";
const INSTANCE_Y = "00000000-0000-4000-8000-0000000000b2";
const API_KEY = "rt_duplicate_instance_test";

interface RuntimeRow extends Record<string, string | null> {
  active_connection_id: string | null;
  active_connection_seq: string | null;
  active_instance_id: string | null;
  status: string;
}

describePostgres("runtime handshake duplicate-instance guard (PostgreSQL)", () => {
  let env: PostgresTestEnv;
  let replicaA: PostgresSession;
  let replicaB: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "handshake-duplicate-instance",
      schema: { kind: "app" },
    });
    replicaA = await env.session("replica A");
    replicaB = await env.session("replica B");
    setTestDb(replicaA.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  /** A free runtime row: never-first handshake (connectedAt set), no active session. */
  async function seedFreeRuntime(): Promise<string> {
    const runtimeId = ulid();
    const accountId = `acct-${runtimeId}`;
    await seedAccount(replicaA.db, { id: accountId, slug: accountId });
    await replicaA.db.insert(runtimes).values({
      id: runtimeId,
      accountId,
      name: runtimeId,
      apiKeyHash: hashApiKey(API_KEY),
      status: "disconnected",
      connectedAt: new Date(),
      activeConnectionSeq: 3,
      availableAdapters: [],
    });
    return runtimeId;
  }

  async function readRuntime(runtimeId: string): Promise<RuntimeRow> {
    const rows = await env.readCommitted<RuntimeRow>(
      `SELECT status, active_connection_id, active_connection_seq::text AS active_connection_seq,
              active_instance_id
         FROM runtimes WHERE id = $1`,
      [runtimeId],
    );
    const row = rows[0];
    if (!row) throw new Error(`runtime ${runtimeId} missing`);
    return row;
  }

  it("re-evaluates the guard against a takeover that committed while the allocation was blocked", async () => {
    const runtimeId = await seedFreeRuntime();
    const holdA = barrier();
    const aHolding = barrier();
    const connectionA = crypto.randomUUID();

    // Replica A: allocation + takeover in one open transaction, holding the row.
    const a = replicaA.db.transaction(async (tx) => {
      const seq = await allocateRuntimeConnectionSeq(tx, runtimeId, INSTANCE_X);
      expect(seq).toBe(4);
      await tx
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: connectionA,
          activeInstanceId: INSTANCE_X,
          connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
        })
        .where(eq(runtimes.id, runtimeId));
      aHolding.release();
      await holdA.wait;
    });

    try {
      await aHolding.wait;
      // Replica B saw a free row; its guarded allocation must wait for A.
      const b = allocateRuntimeConnectionSeq(replicaB.db, runtimeId, INSTANCE_Y);
      await env.waitUntilBlocked(replicaB);
      expect(await settleState(b)).toBe("pending");

      holdA.release();
      await a;
      expect(await b).toBeNull();
    } finally {
      holdA.release();
      await a.catch(() => undefined);
    }

    const row = await readRuntime(runtimeId);
    expect(row.active_connection_id).toBe(connectionA);
    expect(row.active_connection_seq).toBe("4");
    expect(row.active_instance_id).toBe(INSTANCE_X);
  });

  it("lets the blocked allocation through when the competing takeover rolls back", async () => {
    const runtimeId = await seedFreeRuntime();
    const holdA = barrier();
    const aHolding = barrier();

    const a = replicaA.db
      .transaction(async (tx) => {
        await allocateRuntimeConnectionSeq(tx, runtimeId, INSTANCE_X);
        await tx
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: crypto.randomUUID(),
            activeInstanceId: INSTANCE_X,
            connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
          })
          .where(eq(runtimes.id, runtimeId));
        aHolding.release();
        await holdA.wait;
        throw new Error("rollback");
      })
      .catch((err: Error) => err);

    try {
      await aHolding.wait;
      const b = allocateRuntimeConnectionSeq(replicaB.db, runtimeId, INSTANCE_Y);
      await env.waitUntilBlocked(replicaB);
      holdA.release();
      expect(await a).toBeInstanceOf(Error);
      expect(await b).toBe(4);
    } finally {
      holdA.release();
      await a;
    }
  });

  it("leaves exactly one authoritative session when two processes handshake at once", async () => {
    for (let round = 0; round < 10; round++) {
      const runtimeId = await seedFreeRuntime();
      const contenders = [
        { session: replicaA, instanceId: INSTANCE_X, connectionId: crypto.randomUUID() },
        { session: replicaB, instanceId: INSTANCE_Y, connectionId: crypto.randomUUID() },
      ].map((c) => {
        const closes: (number | undefined)[] = [];
        const closeReasons: (string | undefined)[] = [];
        const ws = {
          close: (code?: number, reason?: string) => {
            closes.push(code);
            closeReasons.push(reason);
          },
        } as Partial<WebSocket> as WebSocket;
        return { ...c, closes, closeReasons, ctx: testSignalContext({ ws }) };
      });

      await Promise.all(
        contenders.map((c) =>
          handleHandshakeSignal(
            c.session.db,
            {
              type: "Handshake",
              store: { encrypted: false, tokenKid: null },
              connectionId: c.connectionId,
              runtimeId,
              apiKey: API_KEY,
              version: "test",
              availableAdapters: [],
              instanceId: c.instanceId,
            },
            c.ctx,
            trace.getTracer("test").startSpan("handshake"),
          ),
        ),
      );

      const row = await readRuntime(runtimeId);
      const winners = contenders.filter((c) => c.connectionId === row.active_connection_id);
      expect(winners, `round ${String(round)}`).toHaveLength(1);
      const winner = winners[0];
      const loser = contenders.find((c) => c !== winner);
      if (!winner || !loser) throw new Error("contenders missing");
      expect(row.status).toBe("connected");
      expect(row.active_instance_id).toBe(winner.instanceId);
      expect(winner.closes).toHaveLength(0);
      // A process can lose during handshake allocation or during proof verification.
      // Proof rejection is a policy close with the generic admission reason.
      expect(loser.closes).toHaveLength(1);
      expect([undefined, RUNTIME_ALREADY_CONNECTED_CLOSE_CODE, 1008]).toContain(loser.closes[0]);
      if (loser.closes[0] === 1008) expect(loser.closeReasons).toEqual(["admission_failed"]);
    }
  });
});

describePostgres("bounded runtime authority and admission guardrails", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  const actors: PostgresSession[] = [];
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "runtime-admission-bounds",
      schema: { kind: "app" },
    });
    seed = await env.session("guardrail fixture");
  }, 180_000);
  afterEach(async () => {
    setTestDb(seed.db);
    for (const actor of actors.splice(0)) await actor.end();
    vi.unstubAllEnvs();
    resetRuntimeConnectionsForTests();
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });
  async function actor(name: string) {
    const session = await env.session(name);
    actors.push(session);
    return session;
  }
  async function fixture() {
    setTestDb(seed.db);
    const project = await seedProjectFixture(seed);
    const runtime = await createTestRuntime(seed.db, {
      accountId: project.accountId,
    });
    // Avoid first-ever role repair: the proof still commits a new authority tuple.
    await seed.db
      .update(runtimes)
      .set({ connectedAt: new Date() })
      .where(eq(runtimes.id, runtime.runtimeId));
    return { ...runtime, taskId: await insertTaskWithBaselineState(seed, project, { number: 1 }) };
  }
  function context(budgetMs = 10_000) {
    const close = vi.fn();
    return {
      close,
      ...testSignalContext({
        admissionDeadline: performance.now() + budgetMs,
        isSocketValid: () => true,
        ws: { close } as Partial<WebSocket> as WebSocket,
        acceptHandshake: vi.fn(() => true),
      }),
    };
  }
  async function admit(db: AppDb, runtime: { runtimeId: string; apiKey: string }, ctx = context()) {
    const span = trace.getTracer("test").startSpan("bounded-handshake");
    try {
      await handleHandshakeSignal(
        db,
        {
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          ...runtime,
          connectionId: crypto.randomUUID(),
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          version: "test",
          availableAdapters: [],
        },
        ctx,
        span,
      );
      return ctx;
    } finally {
      span.end();
    }
  }
  async function lockTimeout(tx: AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0]) {
    const rows = await tx.execute<{ value: string }>(
      sql`SELECT current_setting('lock_timeout') AS value`,
    );
    return rows.rows[0]?.value;
  }

  function admissionAttempts(
    queries: readonly ObservedPostgresQuery[],
    target: "gate" | "runtime",
  ) {
    return queries.filter(
      (q) =>
        q.sql.includes(target === "gate" ? '"runtime_authority_gates"' : '"runtimes"') &&
        /skip locked/i.test(q.sql) &&
        q.completedAt !== undefined,
    );
  }

  function rolledBackAdmissionAttempts(
    queries: readonly ObservedPostgresQuery[],
    target: "gate" | "runtime",
  ) {
    return admissionAttempts(queries, target).filter(
      (probe) =>
        probe.rowCount === 0 &&
        queries.some(
          (q) =>
            q.transaction === probe.transaction &&
            q.kind === "rollback" &&
            q.completedAt !== undefined,
        ),
    );
  }

  function expectCommittedAdmissionAttempt(
    queries: readonly ObservedPostgresQuery[],
    target: "gate" | "runtime",
  ) {
    expect(
      admissionAttempts(queries, target).some(
        (probe) =>
          probe.rowCount === 1 &&
          queries.some(
            (q) =>
              q.transaction === probe.transaction &&
              q.kind === "commit" &&
              q.completedAt !== undefined,
          ),
      ),
    ).toBe(true);
  }

  function expectAdmissionBusy(
    lock:
      | MockInstance<typeof lockRuntimeAuthorityGates>
      | MockInstance<typeof runtimeRows.claimRuntimeAdmissionRow>,
    target: "gate" | "runtime",
  ) {
    const refusals = lock.mock.settledResults.filter((result) => result.type === "rejected");
    expect(refusals.length).toBeGreaterThanOrEqual(2);
    for (const refusal of refusals) {
      expect(refusal.value).toBeInstanceOf(RowLockBusyError);
      expect(refusal.value).toMatchObject({
        code: "55P03",
        site: target === "gate" ? "runtime authority gate" : "runtime admission row",
      });
    }
  }

  function observeAdmissionRetries(admission: PostgresSession, target: "gate" | "runtime") {
    const retried = barrier();
    const observed = instrumentPostgresPool(admission.db.$client, {
      observe: ({ type, query }) => {
        if (
          type === "query-end" &&
          query?.kind === "rollback" &&
          rolledBackAdmissionAttempts(observed.queries, target).length >= 2
        ) {
          retried.release();
        }
      },
    });
    return {
      observed,
      waitForRetries: (work: Promise<object> | Promise<void>) =>
        Promise.race([
          retried.wait,
          work.then(() => {
            throw new Error("admission completed before two skipped attempts rolled back");
          }),
        ]),
    };
  }

  async function expectAuthorityUnchanged(runtimeId: string, admissionOrdinal: number) {
    const [row] = await seed.db
      .select({
        activeConnectionId: runtimes.activeConnectionId,
        admissionOrdinal: runtimes.admissionOrdinal,
      })
      .from(runtimes)
      .where(eq(runtimes.id, runtimeId));
    expect(row).toEqual({ activeConnectionId: null, admissionOrdinal });
  }

  it("releases an incident-shaped gate/task wait with 55P03 and admits a concurrent Handshake", async () => {
    const runtime = await fixture();
    const retention = await actor("retention task holder");
    const upload = await actor("snapshot task waiter");
    const admission = await actor("concurrent admission");
    const held = barrier(),
      release = barrier();
    const holder = retention.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${runtime.taskId} FOR UPDATE`);
      held.release();
      await release.wait;
    });
    const holderDone = Promise.allSettled([holder]);
    let waiter: Promise<void> | undefined;
    let handshake: ReturnType<typeof admit> | undefined;
    try {
      await held.wait;
      const started = performance.now();
      waiter = upload.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [runtime.runtimeId]);
        await tx.execute(
          sql`SELECT project_id FROM tasks WHERE id=${runtime.taskId} LIMIT 1 FOR NO KEY UPDATE`,
        );
      });
      const failed = waiter.catch((error: Error) => error);
      expect(await env.waitUntilBlocked(upload, { operation: waiter })).toContain(retention.pid);
      handshake = admit(admission.db, runtime);
      const error = await failed;
      expect(describeDbError(error)?.code).toBe("55P03");
      expect(performance.now() - started).toBeLessThan(2500);
      const ctx = await handshake;
      expect(ctx.acceptHandshake).toHaveBeenCalledOnce();
      expect(ctx.close).not.toHaveBeenCalled();
      // The unrelated task holder is still open when admission finishes.
      expect(await settleState(holder)).toBe("pending");
    } finally {
      release.release();
      await holderDone;
      await Promise.allSettled([...(waiter ? [waiter] : []), ...(handshake ? [handshake] : [])]);
    }
  });

  it.each(["gate", "runtime"] as const)(
    "retries a skipped Handshake %s lock after rollback and succeeds on release",
    async (target) => {
      const runtime = await fixture();
      const holding = await actor("gate holder");
      const admission = await actor("retrying admission");
      const held = barrier(),
        release = barrier();
      const holder = holding.db.transaction(async (tx) => {
        if (target === "gate") await lockRuntimeAuthorityGates(tx, [runtime.runtimeId]);
        else
          await tx
            .select({ id: runtimes.id })
            .from(runtimes)
            .where(eq(runtimes.id, runtime.runtimeId))
            .for("update");
        held.release();
        await release.wait;
      });
      const holderDone = Promise.allSettled([holder]);
      const { observed, waitForRetries } = observeAdmissionRetries(admission, target);
      const lock =
        target === "gate"
          ? vi.spyOn(authorityGates, "lockRuntimeAuthorityGates")
          : vi.spyOn(runtimeRows, "claimRuntimeAdmissionRow");
      observed.start();
      let handshake: ReturnType<typeof admit> | undefined;
      try {
        await Promise.race([held.wait, holder]);
        handshake = admit(admission.db, runtime);
        const done = Promise.allSettled([handshake]);
        await waitForRetries(handshake);
        expectAdmissionBusy(lock, target);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        expect(await settleState(handshake)).toBe("pending");
        await expectAuthorityUnchanged(runtime.runtimeId, 0);
        release.release();
        await holder;
        const ctx = await handshake;
        await done;
        expect(ctx.acceptHandshake).toHaveBeenCalledOnce();
        expectCommittedAdmissionAttempt(observed.queries, target);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        release.release();
        await holderDone;
        if (handshake) await Promise.allSettled([handshake]);
        lock.mockRestore();
        observed.restore();
      }
    },
  );

  it.each([
    ["gate", "commit"],
    ["gate", "deadline"],
    ["runtime", "commit"],
    ["runtime", "deadline"],
  ] as const)(
    "retries the AdmissionProof %s lock until %s without installing a losing proof",
    async (target, outcome) => {
      const runtime = await fixture();
      const holding = await actor("proof gate holder"),
        admission = await actor("proof admission");
      const pair = await generateAccountKeyPair();
      const token = await issueTestAdmissionToken(admission.db, runtime, pair.publicKey);
      const ctx = context();
      let staged: { pending: PendingAdmission; ack: HandshakeAckMessage } | undefined;
      const span = trace.getTracer("test").startSpan("proof gate staging");
      try {
        await stageHandshake(
          admission.db,
          {
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId: runtime.runtimeId,
            admission: { kind: "local", admissionToken: token, runtimePublicKey: pair.publicKey },
            connectionId: crypto.randomUUID(),
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            availableAdapters: [],
          },
          {
            ...ctx,
            stageAdmission: (pending, ack) => {
              staged = { pending, ack };
              return true;
            },
          },
          span,
        );
      } finally {
        span.end();
      }
      if (!staged) throw new Error("Handshake did not stage admission");
      const pending = staged.pending,
        proof = await admissionProofFor(staged.ack, pair.privateKey, token);
      const held = barrier(),
        release = barrier();
      const holder = holding.db.transaction(async (tx) => {
        if (target === "gate") await lockRuntimeAuthorityGates(tx, [runtime.runtimeId]);
        else
          await tx
            .select({ id: runtimes.id })
            .from(runtimes)
            .where(eq(runtimes.id, runtime.runtimeId))
            .for("update");
        held.release();
        await release.wait;
      });
      const holderDone = Promise.allSettled([holder]);
      const { observed, waitForRetries } = observeAdmissionRetries(admission, target);
      const lock =
        target === "gate"
          ? vi.spyOn(authorityGates, "lockRuntimeAuthorityGates")
          : vi.spyOn(runtimeRows, "claimRuntimeAdmissionRow");
      observed.start();
      let work: Promise<void> | undefined;
      try {
        await Promise.race([held.wait, holder]);
        work = handleAdmissionProof(admission.db, proof, pending, {
          ...ctx,
          admissionDeadline: performance.now() + (outcome === "deadline" ? 250 : 3000),
        });
        const done = Promise.allSettled([work]);
        await waitForRetries(work);
        expectAdmissionBusy(lock, target);
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        expect(ctx.acceptHandshake).not.toHaveBeenCalled();
        await expectAuthorityUnchanged(runtime.runtimeId, pending.admissionOrdinal);
        if (outcome === "commit") {
          release.release();
          await holder;
          await work;
          expect(ctx.acceptHandshake).toHaveBeenCalledOnce();
          expectCommittedAdmissionAttempt(observed.queries, target);
        } else {
          await expect(work).rejects.toBeInstanceOf(AdmissionBudgetExpiredError);
          expect(ctx.acceptHandshake).not.toHaveBeenCalled();
          await expectAuthorityUnchanged(runtime.runtimeId, pending.admissionOrdinal);
        }
        await done;
        expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
      } finally {
        release.release();
        await holderDone;
        if (work) await Promise.allSettled([work]);
        lock.mockRestore();
        observed.restore();
        pending.pop.fill(0);
        pair.privateKey.fill(0);
      }
    },
  );

  it("closes failed Handshake admission without installing authority when the gate budget expires", async () => {
    const runtime = await fixture();
    const holding = await actor("deadline gate holder"),
      admission = await actor("deadline admission");
    const held = barrier(),
      release = barrier();
    const holder = holding.db.transaction(async (tx) => {
      await lockRuntimeAuthorityGates(tx, [runtime.runtimeId]);
      held.release();
      await release.wait;
    });
    const done = Promise.allSettled([holder]);
    try {
      await held.wait;
      const ctx = context(300);
      await admit(admission.db, runtime, ctx);
      expect(ctx.close).toHaveBeenCalledWith(1008, "admission_failed");
      expect(ctx.acceptHandshake).not.toHaveBeenCalled();
      const [row] = await seed.db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId));
      expect(row?.activeConnectionId).toBeNull();
      expect(row?.admissionOrdinal).toBe(0);
    } finally {
      release.release();
      await done;
    }
  });

  it("bounds a queued checkout by the remaining deadline and releases the late checkout", async () => {
    const admission = await actor("checkout deadline");
    const pool = admission.db.$client;
    const client = await pool.connect();
    let ran = false;
    try {
      const started = performance.now();
      await expect(
        withAdmissionTransaction(admission.db, context(150), () => {
          ran = true;
          return Promise.resolve();
        }),
      ).rejects.toBeInstanceOf(AdmissionBudgetExpiredError);
      expect(performance.now() - started).toBeLessThan(1000);
      expect(ran).toBe(false);
      expect(pool.waitingCount).toBe(1);
    } finally {
      client.release();
    }
    await waitFor(() => pool.waitingCount === 0 && pool.idleCount === 1);
    expect((await admission.query("SELECT 1 AS n"))[0]?.n).toBe(1);
  });

  it("aborts SQL blocked beyond the admission budget and rolls back its writes", async () => {
    const runtime = await fixture();
    const holding = await actor("SQL deadline holder"),
      admission = await actor("SQL deadline admission");
    const held = barrier(),
      release = barrier();
    const holder = holding.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${runtime.taskId} FOR UPDATE`);
      held.release();
      await release.wait;
    });
    const holderDone = Promise.allSettled([holder]);
    let work: Promise<void> | undefined;
    try {
      await held.wait;
      const started = performance.now();
      work = withAdmissionTransaction(admission.db, context(500), async (tx) => {
        await tx.execute(
          sql`UPDATE runtimes SET name='must roll back' WHERE id=${runtime.runtimeId}`,
        );
        await tx.execute(sql`SELECT id FROM tasks WHERE id=${runtime.taskId} FOR NO KEY UPDATE`);
      });
      const result = work.catch((error: Error) => error);
      expect(await env.waitUntilBlocked(admission, { operation: work })).toContain(holding.pid);
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(performance.now() - started).toBeLessThan(1200);
      expect(await settleState(holder)).toBe("pending");
      expect(
        (await seed.db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId)))[0]?.name,
      ).not.toBe("must roll back");
    } finally {
      release.release();
      await holderDone;
      if (work) await Promise.allSettled([work]);
    }
  });

  it("reports budget expiry when the deadline timer ends the session before remaining() reaches zero", async () => {
    const runtime = await fixture();
    const holding = await actor("early timer holder"),
      admission = await actor("early timer admission");
    const held = barrier(),
      release = barrier();
    const holder = holding.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${runtime.taskId} FOR UPDATE`);
      held.release();
      await release.wait;
    });
    const holderDone = Promise.allSettled([holder]);
    const realNow = performance.now.bind(performance);
    let clock: { mockRestore: () => void } | undefined;
    let work: Promise<void> | undefined;
    try {
      await held.wait;
      work = withAdmissionTransaction(admission.db, context(500), async (tx) => {
        // Only the deadline timer's session termination can end this wait.
        await tx.execute(sql`SET LOCAL statement_timeout='30s'`);
        await tx.execute(sql`SET LOCAL lock_timeout='30s'`);
        await tx.execute(sql`SELECT id FROM tasks WHERE id=${runtime.taskId} FOR NO KEY UPDATE`);
      });
      const result = work.catch((error: Error) => error);
      expect(await env.waitUntilBlocked(admission, { operation: work })).toContain(holding.pid);
      // The timer is armed; a lagging clock leaves remaining() positive when it fires.
      clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() - 60_000);
      expect(await result).toBeInstanceOf(AdmissionBudgetExpiredError);
    } finally {
      clock?.mockRestore();
      release.release();
      await holderDone;
      if (work) await Promise.allSettled([work]);
    }
  });

  it("reapplies the cap after savepoint rollback, retains it through RELEASE, and preserves an outer cap", async () => {
    const runtime = await fixture();
    const session = await actor("savepoint cap");
    await session.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await expect(
        tx.transaction(async (sp) => {
          await lockRuntimeAuthorityGates(sp, [runtime.runtimeId]);
          expect(await lockTimeout(sp)).toBe("2s");
          throw new Error("rollback cap");
        }),
      ).rejects.toThrow("rollback cap");
      expect(await lockTimeout(tx)).toBe("5s");
      await tx.transaction(async (sp) => {
        await lockRuntimeAuthorityGates(sp, [runtime.runtimeId]);
        expect(await lockTimeout(sp)).toBe("2s");
      });
      expect(await lockTimeout(tx)).toBe("2s");
      await expect(
        tx.transaction(async (sp) => {
          await sp.execute(sql`SET LOCAL lock_timeout='75ms'`);
          await lockRuntimeAuthorityGates(sp, [runtime.runtimeId]);
          expect(await lockTimeout(sp)).toBe("75ms");
          throw new Error("inner rollback");
        }),
      ).rejects.toThrow("inner rollback");
      expect(await lockTimeout(tx)).toBe("2s");
      await lockRuntimeAuthorityGates(tx, [runtime.runtimeId]);
      expect(await lockTimeout(tx)).toBe("2s");
    });
    expect((await session.query("SHOW lock_timeout"))[0]?.lock_timeout).toBe("0");
  });

  it("executes staged search/detail and health nearest-neighbor reads under the session statement_timeout", async () => {
    const fixture = await seedProjectFixture(seed);
    const taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1 });
    const kindId = ulid();
    const vector = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
    await seed.db.insert(memoryKinds).values({
      id: kindId,
      projectId: fixture.projectId,
      name: "guardrail",
      description: "Test knowledge",
    });
    await seed.db.insert(memories).values({
      id: ulid(),
      projectId: fixture.projectId,
      kindId,
      seq: 1,
      description: "timeoutknowledge shared",
      content: "A shared fact",
      descriptionEmbedding: vector,
    });
    await seed.db.insert(memoryStages).values({
      id: ulid(),
      projectId: fixture.projectId,
      ownerTaskId: taskId,
      cycle: 1,
      seq: 2,
      op: "create",
      baseKind: "none",
      description: "timeoutknowledge staged",
      content: "A staged fact",
      kindId,
      descriptionEmbedding: vector,
    });
    const pool = env.pool(1);
    const seen: { sql: string; timeout: string }[] = [];
    pool.on("connect", (client) => {
      const query = client.query.bind(client);
      client.query = new Proxy(query, {
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- preserve pg query overloads while probing on the same backend before a selected read.
        apply(target, receiver, args: unknown[]) {
          const input = args[0];
          const text =
            typeof input === "string"
              ? input
              : input && typeof input === "object" && "text" in input
                ? String(input.text)
                : "";
          if (!/visible_memory_heads|nn_candidates/i.test(text))
            return Reflect.apply(target, receiver, args) as object | undefined;
          return query<{ value: string }>(
            "SELECT current_setting('statement_timeout') AS value",
          ).then((settings) => {
            seen.push({ sql: text, timeout: settings.rows[0]?.value ?? "missing" });
            return Reflect.apply(target, receiver, args) as Promise<object>;
          });
        },
      });
    });
    const db = drizzle({ client: pool, relations: appRelations });
    await db.execute(sql`SET statement_timeout='30s'`);
    const embed = vi.spyOn(memoryEmbedding, "embedOne").mockResolvedValue(vector);
    try {
      const input = {
        projectId: fixture.projectId,
        roleKind: null,
        query: "timeoutknowledge",
        limit: 10,
        skip: 0,
        visibleStageOwnerIds: [taskId],
      };
      for (const mode of ["rrf", "lexical", "embedding"] as const)
        for (const searchChunks of [false, true]) {
          const rows = await searchMemoriesForRole(db, { ...input, mode, searchChunks });
          expect(rows.map((row) => row.seq)).toContain(2);
          expect(
            (await pool.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0]
              ?.statement_timeout,
          ).toBe("30s");
        }
      expect(
        await computeMemoryHealth(db, fixture.projectId, { visibleStageOwnerIds: [taskId] }),
      ).toHaveLength(2);
      expect(seen.some((read) => read.sql.includes("nn_candidates"))).toBe(true);
      expect(seen.some((read) => read.sql.includes("SELECT mc.char_start"))).toBe(true);
      expect(seen.length).toBeGreaterThan(8);
      expect(new Set(seen.map((read) => read.timeout))).toEqual(new Set(["30s"]));
      expect(
        (await pool.query<{ statement_timeout: string }>("SHOW statement_timeout")).rows[0]
          ?.statement_timeout,
      ).toBe("30s");
    } finally {
      embed.mockRestore();
    }
  });

  it("uses real guarded pools and admits over WebSocket while every main checkout is held", async () => {
    setTestDb(seed.db);
    expect(getDb()).toBe(seed.db);
    expect(getAdmissionDb()).toBe(seed.db);
    await closeProdPool();
    vi.stubEnv("DATABASE_URL", env.url);
    setTestDb(null);
    const main = getDb(),
      admission = getAdmissionDb();
    if (!(main.$client instanceof Pool) || !(admission.$client instanceof Pool))
      throw new Error("expected actual production pools");
    const mainPool = main.$client,
      admissionPool = admission.$client;
    const closeMain = trackPostgresPoolClosure(mainPool),
      closeAdmission = trackPostgresPoolClosure(admissionPool);
    const held: PoolClient[] = [];
    let server: Awaited<ReturnType<typeof startRuntimeWsTestServer>> | undefined;
    let ws: RuntimeWebSocket | undefined;
    try {
      expect(admissionPool).not.toBe(mainPool);
      for (const [pool, max, application] of [
        [mainPool, 20, "unc-app"],
        [admissionPool, 4, "unc-admission"],
      ] as const) {
        expect(pool.options.max).toBe(max);
        expect(pool.options.keepAlive).toBe(true);
        expect(pool.options.keepAliveInitialDelayMillis).toBe(10_000);
        const result = await pool.query<{
          name: string;
          setting: string;
          client_address: string | null;
        }>(
          "SELECT name, setting, inet_client_addr()::text AS client_address FROM pg_settings WHERE name = ANY($1::text[])",
          [
            [
              "statement_timeout",
              "idle_in_transaction_session_timeout",
              "client_connection_check_interval",
              "tcp_keepalives_idle",
              "tcp_keepalives_interval",
              "tcp_keepalives_count",
              "application_name",
            ],
          ],
        );
        const unixSocket = result.rows[0]?.client_address === null;
        expect(Object.fromEntries(result.rows.map((row) => [row.name, row.setting]))).toEqual({
          statement_timeout: "30000",
          idle_in_transaction_session_timeout: "30000",
          client_connection_check_interval: "5000",
          tcp_keepalives_idle: unixSocket ? "0" : "30",
          tcp_keepalives_interval: unixSocket ? "0" : "10",
          tcp_keepalives_count: unixSocket ? "0" : "3",
          application_name: application,
        });
      }
      const runtime = await createTestRuntime(main, {
        accountId: crypto.randomUUID(),
      });
      await main
        .update(runtimes)
        .set({ connectedAt: new Date() })
        .where(eq(runtimes.id, runtime.runtimeId));
      for (let i = 0; i < 20; i++) held.push(await mainPool.connect());
      expect(mainPool.idleCount).toBe(0);
      const pendingMain = mainPool.query("SELECT 1");
      const queued = Promise.allSettled([pendingMain]);
      expect(mainPool.waitingCount).toBe(1);
      let pingCompleted = false;
      server = await startRuntimeWsTestServer({
        afterPing: () => {
          pingCompleted = true;
        },
      });
      ws = new RuntimeWebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
      await new Promise<void>((resolve, reject) => {
        ws?.once("open", resolve);
        ws?.once("error", reject);
      });
      await ws.issueAdmission(admission, runtime);
      const started = performance.now();
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            ...runtime,
            connectionId: crypto.randomUUID(),
            instanceId: TEST_RUNTIME_INSTANCE_ID,
            version: "test",
            availableAdapters: [],
          }),
        ),
      );
      await ws.waitForAdmission();
      expect(performance.now() - started).toBeLessThan(3000);
      ws.ping(Buffer.from("admission pool ping"));
      await waitFor(() => pingCompleted, { timeout: 2000 });
      expect(mainPool.waitingCount).toBeGreaterThan(0);
      expect(mainPool.idleCount).toBe(0);
      for (const client of held.splice(0)) client.release();
      await queued;
      await server.settle();
    } finally {
      for (const client of held.splice(0)) client.release();
      ws?.terminate();
      await server?.close();
      await closeProdPool();
      await closeMain();
      await closeAdmission();
      setTestDb(seed.db);
    }
  });
});

describePostgres("Trustee refresh versus takeover", () => {
  let env: PostgresTestEnv;
  let refresher: PostgresSession;
  let replacement: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "trustee-refresh-takeover",
      schema: { kind: "app" },
    });
    refresher = await env.session("refresh fence");
    replacement = await env.session("takeover gate");
  }, 180_000);
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });
  it("serializes a takeover behind refresh and routes only to the replacement after proof", async () => {
    setTestDb(refresher.db);
    const account = await createTestTrusteeAccount(refresher.db);
    const { runtimeId } = await createTestRuntime(refresher.db, {
      accountId: account.accountId,
    });
    await refresher.db
      .update(runtimes)
      .set({ launchImageDigest: TEST_LAUNCH_IMAGE_DIGEST })
      .where(eq(runtimes.id, runtimeId));
    const tee = createTestTrusteeKeyPair();
    await recordTestLaunchKey(refresher.db, runtimeId, tee.publicKey);
    const instanceId = crypto.randomUUID();
    const makeToken = (seconds: number) =>
      signTestTrusteeToken({
        accountId: account.accountId,
        runtimeId,
        teePublicKey: tee.publicKey,
        privateKey: account.authority.privateKey,
        claims: { exp: Math.floor(Date.now() / 1000) + seconds },
      });
    const server = await startRuntimeWsTestServer();
    const clients: WsClient[] = [];
    const waitMessage = (ws: WsClient, kind: string) =>
      new Promise<string>((resolve, reject) => {
        const listener = (raw: WsClient.RawData) => {
          const text = Array.isArray(raw)
            ? Buffer.concat(raw).toString()
            : Buffer.from(raw as ArrayBuffer).toString();
          if ((JSON.parse(text) as { kind: string }).kind === kind) {
            ws.off("message", listener);
            ws.off("close", failed);
            resolve(text);
          }
        };
        const failed = () => {
          ws.off("message", listener);
          reject(new Error(`Closed before ${kind}`));
        };
        ws.on("message", listener);
        ws.once("close", failed);
      });
    const start = async (token: string) => {
      const ws = new WsClient(`ws://127.0.0.1:${server.port}/ws/runtime`);
      clients.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const connectionId = crypto.randomUUID();
      const ack = waitMessage(ws, "handshakeAck");
      ws.send(
        JSON.stringify(
          signalEnvelope({
            type: "Handshake",
            store: { encrypted: false, tokenKid: null },
            runtimeId,
            connectionId,
            instanceId,
            admission: { kind: "trustee", admissionToken: token, teePublicKey: tee.publicKey },
            version: "pg-trustee",
            availableAdapters: [],
          }),
        ),
      );
      return { ws, connectionId, token, ack };
    };
    const prove = async (staged: Awaited<ReturnType<typeof start>>) => {
      const ack = handshakeAckSchema.parse(JSON.parse(await staged.ack));
      if (!ack.popChallengeJwe) throw new Error("Expected Trustee challenge");
      const { plaintext } = await flattenedDecrypt(
        ack.popChallengeJwe,
        await importJWK(tee.privateKey.export({ format: "jwk" }), "ECDH-ES+A256KW"),
      );
      staged.ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "admissionProof",
          connectionId: staged.connectionId,
          admissionToken: staged.token,
          pop: Buffer.from(plaintext).toString("base64url"),
        }),
      );
      await waitFor(() => authorityForRuntime(runtimeId)?.connectionId === staged.connectionId);
    };
    const entered = barrier();
    const release = barrier();
    try {
      const first = await start(await makeToken(300));
      await prove(first);
      const original = trusteeVerifier.verifyTrusteeAdmission;
      vi.spyOn(trusteeVerifier, "verifyTrusteeAdmission").mockImplementationOnce(
        async (...args) => {
          entered.release();
          await release.wait;
          return original(...args);
        },
      );
      const refreshed = waitMessage(first.ws, "tokenRefreshAck");
      const refreshOutcome = refreshed.then(
        () => "ack",
        () => "closed",
      );
      first.ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "tokenRefresh",
          admissionToken: await makeToken(600),
        }),
      );
      await entered.wait;
      setTestDb(replacement.db);
      const contended = barrier();
      const lockGates = authorityGates.lockRuntimeAuthorityGates;
      vi.spyOn(authorityGates, "lockRuntimeAuthorityGates").mockImplementation(async (...args) => {
        try {
          return await lockGates(...args);
        } catch (error) {
          if (describeDbError(error)?.code === "55P03") contended.release();
          throw error;
        }
      });
      const second = await start(await makeToken(600));
      const ackOutcome = second.ack.then(
        () => "ack",
        () => "closed",
      );
      await contended.wait;
      expect(authorityForRuntime(runtimeId)?.connectionId).toBe(first.connectionId);
      release.release();
      expect(await refreshOutcome).toBe("ack");
      expect(await ackOutcome).toBe("ack");
      await prove(second);
      await waitFor(() => first.ws.readyState === WsClient.CLOSED);
      expect(authorityForRuntime(runtimeId)?.connectionId).toBe(second.connectionId);
      const rows = await env.readCommitted<{ active_connection_id: string }>(
        "SELECT active_connection_id FROM runtimes WHERE id = $1",
        [runtimeId],
      );
      expect(rows[0]?.active_connection_id).toBe(second.connectionId);
    } finally {
      release.release();
      vi.restoreAllMocks();
      for (const ws of clients) ws.terminate();
      await server.close();
      resetRuntimeConnectionsForTests();
      setTestDb(null);
    }
  });
});

describePostgres("runtime connection lease expiry (PostgreSQL)", () => {
  let env: PostgresTestEnv;
  let sweeper: PostgresSession;
  let other: PostgresSession;
  const STALE = sql`date_trunc('milliseconds', now()) - interval '120 seconds'`;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "lease-expiry", schema: { kind: "app" } });
    sweeper = await env.session("lease sweeper");
    other = await env.session("lease contender");
    setTestDb(sweeper.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    resetLeaseExpiryStateForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A connected runtime whose session (seq 7) another replica left with a stale lease. */
  async function seedStaleSession(): Promise<{ runtimeId: string; connectionId: string }> {
    const runtimeId = ulid();
    const accountId = `acct-${runtimeId}`;
    const connectionId = crypto.randomUUID();
    await seedAccount(sweeper.db, { id: accountId, slug: accountId });
    await sweeper.db.insert(runtimes).values({
      id: runtimeId,
      accountId,
      name: runtimeId,
      apiKeyHash: hashApiKey(API_KEY),
      status: "connected",
      connectedAt: new Date(),
      activeConnectionId: connectionId,
      activeConnectionSeq: 7,
      activeInstanceId: INSTANCE_X,
      connectionLeaseAt: STALE,
      availableAdapters: [],
    });
    await sweeper.db.insert(runtimeAuthorityGates).values({ runtimeId });
    return { runtimeId, connectionId };
  }

  async function claimOne(runtimeId: string) {
    const items = await claimExpiredRuntimeConnections(sweeper.db, { limit: 100 });
    const item = items.find((candidate) => candidate.runtimeId === runtimeId);
    if (!item) throw new Error(`runtime ${runtimeId} was not claimed`);
    return item;
  }

  async function readSession(runtimeId: string) {
    const rows = await env.readCommitted<RuntimeRow>(
      `SELECT status, active_connection_id, active_connection_seq::text AS active_connection_seq,
              active_instance_id
         FROM runtimes WHERE id = $1`,
      [runtimeId],
    );
    const row = rows[0];
    if (!row) throw new Error(`runtime ${runtimeId} missing`);
    return row;
  }

  /**
   * Parks the sweeper's next transaction (the expiry's phase 1): before its
   * commit, or after it and before phase 2.
   */
  function parkNextTransaction(at: "before commit" | "after commit"): {
    reached: Promise<void>;
    resume: () => void;
  } {
    const reached = barrier();
    const resume = barrier();
    const transaction = sweeper.db.transaction.bind(sweeper.db);
    vi.spyOn(sweeper.db, "transaction").mockImplementationOnce(async (fn, config) => {
      if (at === "before commit") {
        return transaction(async (tx) => {
          const result = await fn(tx);
          reached.release();
          await resume.wait;
          return result;
        }, config);
      }
      const result = await transaction(fn, config);
      reached.release();
      await resume.wait;
      return result;
    });
    return {
      reached: reached.wait,
      resume: () => {
        resume.release();
      },
    };
  }

  it("a refresh that holds the row before phase 1 keeps the session", async () => {
    const { runtimeId, connectionId } = await seedStaleSession();
    const item = await claimOne(runtimeId);
    const holding = barrier();
    const hold = barrier();
    const refresh = other.db.transaction(async (tx) => {
      const refreshed = await refreshRuntimeConnectionLease(tx, runtimeId, connectionId, 7);
      holding.release();
      await hold.wait;
      return refreshed;
    });
    try {
      await holding.wait;
      const release = releaseExpiredRuntimeConnection(sweeper.db, item);
      void Promise.allSettled([release]);
      await env.waitUntilBlocked(sweeper);
      hold.release();
      expect(await refresh).toBe(true);
      await release;
    } finally {
      hold.release();
      await refresh.catch(() => undefined);
    }
    expect(await readSession(runtimeId)).toMatchObject({
      status: "connected",
      active_connection_id: connectionId,
      active_connection_seq: "7",
    });
  });

  it("a refresh blocked behind phase 1 matches no row and the session is released", async () => {
    const { runtimeId, connectionId } = await seedStaleSession();
    const item = await claimOne(runtimeId);
    const parked = parkNextTransaction("before commit");
    const release = releaseExpiredRuntimeConnection(sweeper.db, item);
    void Promise.allSettled([release]);
    let refresh: Promise<boolean> | undefined;
    try {
      await parked.reached;
      refresh = refreshRuntimeConnectionLease(other.db, runtimeId, connectionId, 7);
      void Promise.allSettled([refresh]);
      await env.waitUntilBlocked(other);
    } finally {
      parked.resume();
    }
    await release;
    expect(await refresh).toBe(false);
    expect(await readSession(runtimeId)).toMatchObject({
      status: "disconnected",
      active_connection_id: null,
      active_connection_seq: "8",
    });
  });

  it("a refresh that ignores the sequence between the phases cannot keep the session", async () => {
    const { runtimeId, connectionId } = await seedStaleSession();
    const item = await claimOne(runtimeId);
    const parked = parkNextTransaction("after commit");
    const release = releaseExpiredRuntimeConnection(sweeper.db, item);
    void Promise.allSettled([release]);
    try {
      await parked.reached;
      const refreshed = await other.db
        .update(runtimes)
        .set({ connectionLeaseAt: sql`date_trunc('milliseconds', now())` })
        .where(and(eq(runtimes.id, runtimeId), eq(runtimes.activeConnectionId, connectionId)))
        .returning({ id: runtimes.id });
      expect(refreshed).toHaveLength(1);
    } finally {
      parked.resume();
    }
    await release;
    expect(await readSession(runtimeId)).toMatchObject({
      status: "disconnected",
      active_connection_id: null,
    });
  });

  it("a takeover between the phases supersedes the release", async () => {
    const { runtimeId } = await seedStaleSession();
    const item = await claimOne(runtimeId);
    const parked = parkNextTransaction("after commit");
    const release = releaseExpiredRuntimeConnection(sweeper.db, item);
    void Promise.allSettled([release]);
    const replacement = crypto.randomUUID();
    try {
      await parked.reached;
      await other.db.transaction(async (tx) => {
        expect(await allocateRuntimeConnectionSeq(tx, runtimeId, INSTANCE_Y)).toBe(9);
        await tx
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: replacement,
            activeInstanceId: INSTANCE_Y,
            connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
          })
          .where(eq(runtimes.id, runtimeId));
      });
    } finally {
      parked.resume();
    }
    await release;
    expect(await readSession(runtimeId)).toMatchObject({
      status: "connected",
      active_connection_id: replacement,
      active_connection_seq: "9",
      active_instance_id: INSTANCE_Y,
    });
  });

  it("an abort while phase 2 waits for the gate rolls back the clear and the next run releases it", async () => {
    const { runtimeId, connectionId } = await seedStaleSession();
    const item = await claimOne(runtimeId);
    const parked = parkNextTransaction("after commit");
    const controller = new AbortController();
    const release = releaseExpiredRuntimeConnection(sweeper.db, item, controller.signal);
    void Promise.allSettled([release]);
    const holding = barrier();
    const hold = barrier();
    let held: Promise<void> | undefined;
    try {
      await parked.reached;
      // Phase 1 committed; a fenced reader holds the gate so the clear waits.
      held = other.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [runtimeId], "share");
        holding.release();
        await hold.wait;
      });
      void Promise.allSettled([held]);
      await holding.wait;
      parked.resume();
      await env.waitUntilBlocked(sweeper);
      controller.abort();
    } finally {
      parked.resume();
      hold.release();
    }
    await held;
    await release;
    expect(await readSession(runtimeId)).toMatchObject({
      status: "connected",
      active_connection_id: connectionId,
      active_connection_seq: "8",
    });
    const [lease] = await env.readCommitted<{ cleared: boolean }>(
      "SELECT connection_lease_at IS NULL AS cleared FROM runtimes WHERE id = $1",
      [runtimeId],
    );
    expect(lease?.cleared).toBe(true);

    await releaseExpiredRuntimeConnection(sweeper.db, await claimOne(runtimeId));
    expect(await readSession(runtimeId)).toMatchObject({
      status: "disconnected",
      active_connection_id: null,
      active_connection_seq: "9",
    });
  });

  it("a run whose watchdog fired while it waited for the gate rolls back once the gate frees", async () => {
    const { runtimeId, connectionId } = await seedStaleSession();
    const holding = barrier();
    const hold = barrier();
    const held = other.db.transaction(async (tx) => {
      await lockRuntimeAuthorityGates(tx, [runtimeId], "share");
      holding.release();
      await hold.wait;
    });
    const watchdogFired = barrier();
    const unregister = registerDueWorkJob({
      planCases: () => [],
      name: "runtime-connection-lease-expiry-watchdog-test",
      pollMs: 600_000,
      concurrency: 4,
      runWatchdogMs: 200,
      claim: async (db, options) => {
        const items = await claimExpiredRuntimeConnections(db, options);
        return items.filter((item) => item.runtimeId === runtimeId);
      },
      run: (item, signal) => releaseExpiredRuntimeConnection(sweeper.db, item, signal),
      complete: () => Promise.resolve(),
    });
    let runner: ReturnType<typeof startDueWorkRunner> | undefined;
    try {
      await holding.wait;
      runner = startDueWorkRunner(sweeper.db, {
        onError: (_job, error) => {
          if (error instanceof TickWatchdogExpiredError) watchdogFired.release();
        },
      });
      await env.waitUntilBlocked(sweeper);
      await watchdogFired.wait;
      await runner.stop();
      hold.release();
      await held;
      // The run settled: its runtime is claimable again, still holding the session.
      await waitFor(
        async () =>
          (await claimExpiredRuntimeConnections(sweeper.db, { limit: 100 })).some(
            (item) => item.runtimeId === runtimeId,
          ),
        { message: "the aborted run never settled" },
      );
      expect(await readSession(runtimeId)).toMatchObject({
        status: "connected",
        active_connection_id: connectionId,
        active_connection_seq: "7",
      });
    } finally {
      hold.release();
      await held.catch(() => undefined);
      await runner?.stop();
      unregister();
    }
  });
});
