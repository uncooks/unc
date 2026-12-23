import { collectCommitEffects } from "@/server/task-state/effects/deferred-dispatch";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { withRuntimeSignalReceiptRetry } from "@/server/runtime/signals";
import { RuntimeCapacityRetryRequired, signalExecution } from "@/server/runtime/signal-execution";
import { OwnerContext, lockTaskOwner } from "@/server/task-state/owner-context";
import { NOW, at, safetyColumns, seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { barrier, settleState } from "../helpers/postgres";
import {
  createTestDatabase,
  destroyTestDatabase,
  disarmPgliteStatsAlarm,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import {
  DUE_WORK_CLAIM_WATCHDOG_MS,
  claimDueRows,
  claimDueRowsQuery,
  releaseDueRow,
  defineDueClaim,
  completeDueRow,
  renewDueRowLease,
  registerDueWorkJob,
  registerDueWorkPassJob,
  registeredDueWorkJobs,
  runDueWorkJobBatch,
  startDueWorkRunner,
  type DueRowKey,
  type DueWorkClaimPass,
  type DueWorkJob,
  dueWorkOutcome,
} from "@/server/scheduler/due-work";
import {
  agents,
  runtimes,
  events,
  tasks,
  documentSyncDrains,
  schedulerWakeups,
  forkSpawnAttempts,
  memoryGraphWork,
  ownerNotificationIntents,
  providerEventReceipts,
  userNotifications,
  validationRounds,
} from "@/server/db/schema";
import {
  dueWorkJobsForColumns,
  pokeDueWorkJob,
  registerDueWorkPoll,
  wakeDueWorkJobs,
} from "@/server/scheduler/due-work-poke";
import { eq, sql } from "drizzle-orm";
import { DETACHED_CLAIM_HOLD_MS, LATE_RELEASE_PHASE_MS } from "@/server/scheduler/claim-gate";
import { idleClaimProbe, readIdleCandidate } from "@/server/scheduler/idle-claim-probe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { must } from "../helpers/assert";
import { scaffoldTask } from "../helpers/fixtures";
import {
  armFollowupRepair,
  armTaskDueWork,
  armTaskQuiescence,
  collectTaskQuiescence,
  flushTaskDueWork,
} from "@/server/scheduler/due-work-producers";
import { ulid } from "ulid";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import { writeDocumentSyncDemand } from "@/server/integrations/slack/due-work/document-sync-collection";
import { canvasSyncDrainDueValues } from "@/server/integrations/slack/due-work/arm";
import { canvasSyncDrainColumns } from "@/server/integrations/slack/due-work/canvas";
import {
  quiescenceColumns,
  reviewNotifyColumns,
  runtimeSafetyColumns,
  taskConditionColumns,
} from "@/server/scheduler/due-work-columns";
import { seedAccount } from "../helpers/secrets";
import {
  claimDueWakeups,
  completeWakeup,
  requestDispatch,
  SELF_REARM_ERROR,
} from "@/server/scheduler/wakeups";
import { type RuntimeStage } from "@/server/scheduler/types";
import { runRuntimePass } from "@/server/scheduler/runtime-pass";
import { hasImmediateDispatchDemand } from "@/server/scheduler/dispatch-collection";
import { runtimeAdmissionHooks, withSchedulerAdmission } from "@/server/scheduler/admission";
import { type AppDbOrTx } from "@/server/runtime/session-authority";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Query, SQL } from "drizzle-orm";
import { compiledSqlStats, dialectOf } from "@/server/db/compiled-sql";
import { registerDueExternalPolicy } from "@/server/scheduler/due-external-policy";
import {
  createEmailOutboxJob,
  providerMergeRepairColumns,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import { emailOutboxColumns } from "@/server/email/outbox";
import { emailExternalObservation, emailExternalSuppressed } from "@/server/email/failure-policy";
import { resetServerEnvCache, serverEnv } from "@/env/server";
import {
  repositoryReachAccounts,
  repositoryRuntimeNotHeldSql,
} from "@/server/runtime/repository-reach";

describe("due-work", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const unregister: (() => void)[] = [];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    for (const id of ["a", "b", "c", "d"]) await seedSchedulerRuntime(db, id);
    await disarmPgliteStatsAlarm(pglite);
  });
  afterEach(async () => {
    unregister.splice(0).forEach((remove) => {
      remove();
    });
    vi.useRealTimers();
    await destroyTestDatabase(pglite);
  });
  const load = (id = "a") => db.select().from(runtimes).where(eq(runtimes.id, id));
  const claim = async (now = NOW) => {
    const [row] = await claimDueRows(db, { ...safetyColumns, limit: 1, now });
    if (!row?.claimToken) throw new Error("expected safety claim");
    return { ...row, claimToken: row.claimToken };
  };
  const register = (job: DueWorkJob<number>) => unregister.push(registerDueWorkJob(job));

  describe("generic due rows", () => {
    it("rechecks a positive standalone batch probe and does not lease retry-delayed work", async () => {
      const observed = observeTestDatabase(pglite);
      const columns = defineDueClaim({ ...safetyColumns, name: "test-explicit-readiness" });
      const handled: string[] = [];
      unregister.push(
        registerDueWorkJob({
          name: "test-explicit-readiness",
          pollMs: 1000,
          concurrency: 1,
          probeExplicitBatch: true,
          planCases: () => columns.planCases(),
          claim: (connection, options) => claimDueRows(connection, columns, options),
          run: (row) => {
            handled.push(row.id);
            return Promise.resolve({ next: null });
          },
          complete: () => Promise.resolve(),
        }),
      );
      await db
        .update(runtimes)
        .set({ safetyCheckAt: at(-1), safetyRetryNotBefore: at(1) })
        .where(eq(runtimes.id, "a"));
      observed.queries.length = 0;
      const poll = (now: Date) =>
        runDueWorkJobBatch(observed.db, "test-explicit-readiness", { now });
      expect(await poll(NOW)).toEqual({ claimed: 0, failed: 0, errors: [] });
      expect(observed.queries.map(({ sql: query }) => query)).toEqual([
        expect.stringContaining("AS due_candidate LIMIT 1"),
      ]);
      observed.queries.length = 0;
      expect(await poll(at(1))).toEqual({ claimed: 1, failed: 0, errors: [] });
      const statements = observed.queries.map(({ sql: query }) => query);
      expect(statements[0]).toContain("AS due_candidate LIMIT 1");
      expect(
        statements.findIndex((query) => query.includes("SET LOCAL jit = off")),
      ).toBeGreaterThan(0);
      expect(statements.some((query) => query.includes("SKIP LOCKED"))).toBe(true);
      expect(handled).toEqual(["a"]);
    });

    it("orders by due/id, applies extra predicates and limits, and decodes claim dates", async () => {
      await db.update(runtimes).set({ safetyCheckAt: at(-1000) });
      await db
        .update(runtimes)
        .set({ safetyCheckAt: at(1) })
        .where(eq(runtimes.id, "d"));
      const rows = await claimDueRows(db, {
        ...safetyColumns,
        limit: 1,
        now: NOW,
        extraPredicate: sql`${runtimes.id} != 'a'`,
      });
      expect(rows.map((row) => row.id)).toEqual(["b"]);
      expect(rows[0]).toMatchObject({ safetyCheckAt: null, claimUntil: at(60_000) });
      expect(rows[0]?.claimUntil).toBeInstanceOf(Date);
      const next = await claimDueRows(db, { ...safetyColumns, limit: 4, now: NOW });
      expect(next.map((row) => row.id)).toEqual(["a", "c"]);
      expect((await load("d"))[0]).toMatchObject({ safetyCheckAt: at(1), claimToken: null });
    });

    it("reloads only declared fields plus lease protocol columns, and completes with the token", async () => {
      await db.update(runtimes).set({ safetyCheckAt: at(-1000) });
      const fields = ["id", "claimToken"] as const;
      const [projected] = await claimDueRows(db, { ...safetyColumns, fields, limit: 1, now: NOW });
      expect(Object.keys(projected ?? {}).sort()).toEqual(
        [
          "claimToken",
          "claimUntil",
          "id",
          "safetyCheckAt",
          "safetyRetryAttempts",
          "safetyRetryLastError",
          "safetyRetryNotBefore",
        ].sort(),
      );
      expect(projected).toMatchObject({ id: "a", safetyCheckAt: null, claimUntil: at(60_000) });
      expect(
        await completeDueRow(db, {
          ...safetyColumns,
          id: "a",
          token: String(projected?.claimToken),
          nextDueAt: null,
          now: NOW,
        }),
      ).toBe(true);
      expect((await load())[0]).toMatchObject({ claimToken: null, claimUntil: null });
      const [full] = await claimDueRows(db, { ...safetyColumns, limit: 1, now: NOW });
      expect(full).toHaveProperty("name");
      expect(Object.keys(full ?? {}).length).toBeGreaterThan(Object.keys(projected ?? {}).length);
    });

    it("renews only the current live lease and preserves pending producer demand", async () => {
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
      const row = await claim();
      await db
        .update(runtimes)
        .set({ safetyCheckAt: at(500) })
        .where(eq(runtimes.id, "a"));
      expect(await renewDueRowLease(db, safetyColumns, "a", "foreign", 300_000, at(1000))).toBe(
        false,
      );
      expect(
        await renewDueRowLease(db, safetyColumns, "a", row.claimToken, 300_000, at(1000)),
      ).toBe(true);
      expect((await load())[0]).toMatchObject({
        claimUntil: at(301_000),
        safetyCheckAt: at(500),
        claimToken: row.claimToken,
      });
      expect(await renewDueRowLease(db, safetyColumns, "a", row.claimToken, 60_000, at(2000))).toBe(
        true,
      );
      expect((await load())[0]?.claimUntil).toEqual(at(301_000));
      expect(
        await renewDueRowLease(db, safetyColumns, "a", row.claimToken, 300_000, at(301_000)),
      ).toBe(false);
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: at(301_001) })).toEqual([]);
      const replacement = await claim(at(302_001));
      expect(
        await renewDueRowLease(db, safetyColumns, "a", row.claimToken, 300_000, at(302_000)),
      ).toBe(false);
      expect((await load())[0]?.claimToken).toBe(replacement.claimToken);
      await expect(
        renewDueRowLease(db, safetyColumns, "a", replacement.claimToken, 0, NOW),
      ).rejects.toThrow("invalid due row lease");
    });

    it.each([null, 500, 2000])(
      "preserves producer due against completion next deadline %s",
      async (offset) => {
        await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
        const row = await claim();
        await db.transaction((tx) =>
          tx
            .update(runtimes)
            .set({ safetyCheckAt: at(1000) })
            .where(eq(runtimes.id, "a")),
        );
        const before = await load();
        expect(
          await completeDueRow(db, {
            ...safetyColumns,
            id: "a",
            token: "foreign",
            nextDueAt: null,
            now: NOW,
          }),
        ).toBe(false);
        expect(await load()).toEqual(before);
        expect(
          await completeDueRow(db, {
            ...safetyColumns,
            id: "a",
            token: row.claimToken,
            nextDueAt: offset === null ? null : at(offset),
            now: NOW,
          }),
        ).toBe(true);
        expect((await load())[0]).toMatchObject({
          safetyCheckAt: at(offset === 500 ? 500 : 1000),
          claimToken: null,
          claimUntil: null,
        });
        expect(
          await completeDueRow(db, {
            ...safetyColumns,
            id: "a",
            token: row.claimToken,
            nextDueAt: at(9000),
            now: NOW,
          }),
        ).toBe(false);
      },
    );

    it("retains the entity on idle completion and accepts a producer after completion", async () => {
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
      const row = await claim();
      await completeDueRow(db, {
        ...safetyColumns,
        id: "a",
        token: row.claimToken,
        nextDueAt: null,
        now: NOW,
      });
      expect((await load())[0]).toMatchObject({ id: "a", safetyCheckAt: null, claimToken: null });
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: NOW })).toEqual([]);
      await db
        .update(runtimes)
        .set({ safetyCheckAt: at(1000) })
        .where(eq(runtimes.id, "a"));
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: at(999) })).toEqual([]);
      expect((await claim(at(1000))).claimToken).not.toBe(row.claimToken);
    });

    it("recovers expired NULL-due claims, fences stale tokens and stamps failure retry from injected time", async () => {
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
      const first = await claim();
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: at(59_999) })).toEqual([]);
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: at(60_001) })).toEqual([]);
      expect((await load())[0]).toMatchObject({
        safetyRetryAttempts: 1,
        safetyRetryNotBefore: at(61_001),
        safetyCheckAt: at(61_001),
        claimToken: null,
      });
      const recovered = await claim(at(61_001));
      expect(recovered.claimToken).not.toBe(first.claimToken);
      const before = await load();
      expect(
        await completeDueRow(db, {
          ...safetyColumns,
          id: "a",
          token: first.claimToken,
          nextDueAt: null,
          now: at(61_001),
        }),
      ).toBe(false);
      expect(await load()).toEqual(before);
      await completeDueRow(db, {
        ...safetyColumns,
        id: "a",
        token: recovered.claimToken,
        outcome: { retryable: "failed" },
        now: at(61_001),
      });
      expect((await load())[0]?.safetyCheckAt).toEqual(at(63_001));
      expect(await claimDueRows(db, { ...safetyColumns, limit: 1, now: at(63_000) })).toEqual([]);
      expect((await claim(at(63_001))).claimUntil).toEqual(at(123_001));
    });

    it("rolls back a producer due update and completion together", async () => {
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
      const row = await claim();
      const before = await load();
      await expect(
        db.transaction(async (tx) => {
          await tx
            .update(runtimes)
            .set({ safetyCheckAt: at(1000) })
            .where(eq(runtimes.id, "a"));
          await completeDueRow(tx, {
            ...safetyColumns,
            id: "a",
            token: row.claimToken,
            nextDueAt: null,
            now: NOW,
          });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await load()).toEqual(before);
    });

    it.each([0, -1, 1.5, Number.NaN])("rejects invalid limit %s", async (limit) => {
      await expect(claimDueRows(db, { ...safetyColumns, limit, now: NOW })).rejects.toThrow(
        RangeError,
      );
    });
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      "rejects invalid lease %s",
      async (leaseMs) => {
        await expect(
          claimDueRows(db, { ...safetyColumns, limit: 1, leaseMs, now: NOW }),
        ).rejects.toThrow(RangeError);
      },
    );
  });

  describe("compiled due claims", () => {
    const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
    const normalize = (query: Query) => ({
      sql: query.sql,
      params: query.params.map((param) =>
        typeof param === "string" && ULID.test(param) ? "<ulid>" : param,
      ),
    });
    /** Claim statements the callback executes, as the dialect rendered them. */
    const executedClaims = async (run: () => Promise<object>) => {
      const spy = vi.spyOn(dialectOf(db), "sqlToQuery");
      try {
        await run();
        return spy.mock.results
          .map((result) => result.value as Query)
          .filter((query) => query.sql.includes("candidates AS MATERIALIZED"));
      } finally {
        spy.mockRestore();
      }
    };
    const claimInstant = (query: Query | undefined) =>
      must(
        query?.params.find((param): param is Date => param instanceof Date),
        "claim instant",
      );
    /** The uncached generic path: registry resolved with the poll clock, statement at `at`. */
    const genericReference = <T extends PgTable>(
      columns: Parameters<typeof claimDueRowsQuery<T, DueRowKey<T>>>[0],
      now: Date | undefined,
      at: Date,
    ) => normalize(dialectOf(db).sqlToQuery(claimDueRowsQuery({ ...columns, now }, at)));
    const emailParts = {
      variant: () => serverEnv().EMAIL_BACKEND,
      externalObservation: (_now: Date | SQL | undefined, backend: string) =>
        emailExternalObservation(backend),
      externalSuppressed: (_now: Date | SQL | undefined, backend: string) =>
        emailExternalSuppressed(backend),
    };
    const repairPredicate = (now?: Date | SQL) =>
      repositoryRuntimeNotHeldSql(repositoryReachAccounts.providerEventReceipt, now);
    const cases = [
      { name: "plain", columns: safetyColumns, claim: {}, predicate: undefined },
      {
        name: "owners-closed",
        columns: providerMergeRepairColumns,
        claim: {},
        predicate: undefined,
      },
      {
        name: "static predicate",
        columns: safetyColumns,
        claim: { extraPredicate: sql`${runtimes.id} != 'a'` },
        predicate: () => sql`${runtimes.id} != 'a'`,
      },
      {
        name: "slow branch with predicate function",
        columns: providerMergeRepairColumns,
        claim: { extraPredicate: (now: Date | SQL | undefined) => repairPredicate(now) },
        predicate: repairPredicate,
      },
      {
        name: "email variant",
        columns: emailOutboxColumns,
        claim: emailParts,
        predicate: undefined,
      },
    ] as const;

    it.each(
      cases.flatMap((c) => [
        { ...c, now: undefined },
        { ...c, now: NOW },
      ]),
    )("$name claims with the generic statement (now $now)", async (c) => {
      const claim = defineDueClaim({ ...c.columns, name: c.name, ...c.claim } as Parameters<
        typeof defineDueClaim
      >[0]);
      const [executed] = await executedClaims(() =>
        claimDueRows(db, claim, { limit: 2, now: c.now, leaseMs: 90_000 }),
      );
      const at = claimInstant(executed);
      if (c.now) expect(at).toEqual(c.now);
      expect(normalize(must(executed, "executed claim"))).toEqual(
        genericReference(
          {
            ...(c.columns as typeof safetyColumns),
            limit: 2,
            leaseMs: 90_000,
            ...(c.predicate ? { extraPredicate: c.predicate(c.now) } : {}),
          },
          c.now,
          at,
        ),
      );
    });

    it("keeps the claim instant distinct from repository eligibility's poll clock", () => {
      const pollNow = at(-60_000);
      const claim = defineDueClaim({
        ...providerMergeRepairColumns,
        name: "distinct policy clock",
        extraPredicate: repairPredicate,
      });
      const actual = normalize(
        dialectOf(db).sqlToQuery(claim.query(db, { limit: 2, now: pollNow, at: NOW })),
      );
      const reference = (now: Date) =>
        genericReference(
          { ...providerMergeRepairColumns, limit: 2, extraPredicate: repairPredicate(now) },
          now,
          NOW,
        );
      expect(actual).toEqual(reference(pollNow));
      expect(actual).not.toEqual(reference(NOW));
      expect(actual.sql).toContain('"provider_event_receipts"."repair_retry_not_before"');
      expect(actual.sql).toContain('"provider_event_receipts"."repair_retry_gave_up_at" IS NULL');
      expect(actual.sql).toContain('"provider_event_receipts"."repair_claim_until" <');
      expect(actual.params).toContainEqual(pollNow);
      expect(actual.params).toContainEqual(NOW);
    });

    it("validates limit and lease at every entry, warm or cold", async () => {
      const claim = defineDueClaim({ ...safetyColumns, name: "validation" });
      expect(() => claimDueRowsQuery({ ...safetyColumns, limit: 0 })).toThrow(RangeError);
      expect(() => claim.query(db, { limit: 1.5, at: NOW })).toThrow(RangeError);
      await claimDueRows(db, claim, { limit: 1 });
      await claimDueRows(db, claim, { limit: 1 });
      for (const poll of [
        { limit: 0 },
        { limit: -1 },
        { limit: 1, leaseMs: 0 },
        { limit: 1, leaseMs: Number.NaN },
      ])
        await expect(claimDueRows(db, claim, poll)).rejects.toThrow(RangeError);
      expect(() =>
        claim.query(db, { limit: 1, leaseMs: Number.POSITIVE_INFINITY, at: NOW }),
      ).toThrow(RangeError);
    });

    it("builds the email claim for the configured backend on each poll of one job", async () => {
      const job = createEmailOutboxJob(db);
      const scope = async () =>
        (await executedClaims(() => job.claim(db, { limit: 1 })))[0]?.params.filter(
          (param) => typeof param === "string" && param.startsWith("email:"),
        );
      try {
        vi.stubEnv("EMAIL_BACKEND", "none");
        resetServerEnvCache();
        expect(await scope()).toContain("email:none");
        vi.stubEnv("EMAIL_BACKEND", "switched");
        vi.stubEnv("EMAIL_FROM", "unc <unc@example.com>");
        resetServerEnvCache();
        const switched = await scope();
        expect(switched).toContain("email:switched");
        expect(switched).not.toContain("email:none");
      } finally {
        vi.unstubAllEnvs();
        resetServerEnvCache();
      }
    });

    it("reuses the compiled statement and settles registered suppressed rows once", async () => {
      // Production polls read the database clock.
      await db.update(runtimes).set({ safetyCheckAt: new Date(0) });
      const registry = (
        globalThis as typeof globalThis & {
          __unc_dueExternalPolicies?: Map<string, object>;
        }
      ).__unc_dueExternalPolicies;
      const settled: string[] = [];
      registerDueExternalPolicy("runtimes", "safety_check_at", {
        sql: () => ({ externalSuppressed: sql<boolean>`runtimes.id = 'b'` }),
        externalSettlement: (_db, row) => {
          settled.push((row as { id: string }).id);
          return Promise.resolve();
        },
      });
      try {
        const claim = defineDueClaim({ ...safetyColumns, name: "registered" });
        const cold = compiledSqlStats();
        const rows = await claimDueRows(db, claim, { limit: 4 });
        const warm = compiledSqlStats();
        expect(warm.compiles - cold.compiles).toBe(1);
        expect(rows.map((row) => row.id)).toEqual(["a", "c", "d"]);
        expect(settled).toEqual(["b"]);
        await claimDueRows(db, claim, { limit: 4 });
        const after = compiledSqlStats();
        expect(after.compiles).toBe(warm.compiles);
        expect(after.hits - warm.hits).toBe(1);
        expect(settled).toEqual(["b", "b"]);

        const own: string[] = [];
        const owned = defineDueClaim({
          ...safetyColumns,
          name: "own settlement",
          externalSettlement: (_db, row) => {
            own.push(row.id);
            return Promise.resolve();
          },
        });
        await claimDueRows(db, owned, { limit: 4 });
        expect(own).toEqual(["b"]);
        expect(settled).toEqual(["b", "b"]);
      } finally {
        registry?.delete("runtimes:safety_check_at");
      }
    });
  });

  it("maps producer deadlines to registered jobs", () => {
    unregister.push(
      registerSchedulerDueWorkJobs(db, {
        includeRetention: true,
        includePlanCatalog: true,
        includeBackgroundRefresh: true,
      }),
    );
    for (const column of [
      tasks.reviewNotifyDueAt,
      tasks.quiescenceDueAt,
      tasks.conditionCheckDueAt,
      tasks.taskDataRetentionDueAt,
      tasks.conversationRetentionDueAt,
      agents.strandedRepairAt,
      validationRounds.repairDueAt,
      events.followupRepairAt,
      userNotifications.conditionCheckAt,
      ownerNotificationIntents.materializeAt,
      providerEventReceipts.repairDueAt,
      memoryGraphWork.availableAt,
    ]) {
      const registered = new Set(registeredDueWorkJobs());
      const names = dueWorkJobsForColumns([column]).filter((name) => registered.has(name));
      expect(names, column.name).not.toEqual([]);
    }
    expect(dueWorkJobsForColumns([forkSpawnAttempts.dueAt])).toEqual(
      expect.arrayContaining(["fork-spawn-reissue", "fork-slot-admission"]),
    );
  });

  describe("due-work runner", () => {
    function passJob(claim: () => Promise<DueWorkClaimPass>, options: { pollMs?: number } = {}) {
      const starts: number[] = [];
      const epoch = Date.now();
      unregister.push(
        registerDueWorkPassJob({
          name: "test-pass-cadence",
          planCases: () => [],
          pollMs: 1000,
          concurrency: 1,
          ...options,
          claim: () => {
            starts.push(Date.now() - epoch);
            return claim();
          },
        }),
      );
      return { starts, runner: startDueWorkRunner(db, { onError: vi.fn() }) };
    }

    function cadenceJob(
      claim: DueWorkJob<number>["claim"] = () => Promise.resolve([]),
      options: { pollMs?: number } = {},
    ) {
      const starts: number[] = [];
      const epoch = Date.now();
      register({
        name: "test-cadence",
        planCases: () => [],
        pollMs: 1000,
        concurrency: 1,
        ...options,
        claim: (connection, claimOptions) => {
          starts.push(Date.now() - epoch);
          return claim(connection, claimOptions);
        },
        run: () => Promise.resolve({ next: null }),
        complete: () => Promise.resolve(),
      });
      return { starts, runner: startDueWorkRunner(db, { onError: vi.fn() }) };
    }

    function sharedTurnJobs(
      names: readonly string[] = ["mcp-config-delivery", "git-push-deadline"],
    ) {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const epoch = Date.now();
      const bundled: { at: number; names: string[] }[] = [];
      const started: { at: number; name: string; probe: boolean }[] = [];
      const locked: string[] = [];
      const readAlone = vi.fn<(name: string) => Promise<boolean>>().mockResolvedValue(false);
      const beforeResult = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const hits = new Set<string>();
      const hints = new Map<string, number>();
      const onError = vi.fn<(name: string, error: Error) => void>();
      const schedulerDb = new Proxy(db, {
        get(target, key, receiver) {
          if (key !== "execute")
            return Reflect.get(target, key, receiver) as TestDb[keyof TestDb] | undefined;
          return async (query: SQL) => {
            const { params } = dialectOf(target).sqlToQuery(query);
            bundled.push({
              at: Date.now() - epoch,
              names: params.filter((_value, index) => index % 2 === 0).map(String),
            });
            await beforeResult();
            return {
              rows: params.flatMap((job, index) =>
                index % 2 === 0
                  ? [{ idle_probe_job: job, present: params[index + 1] === true }]
                  : [],
              ),
            };
          };
        },
      });
      for (const name of names) {
        unregister.push(
          registerDueWorkPassJob({
            name,
            planCases: () => [],
            concurrency: 1,
            pollMs: 1000,
            claim: async (connection) => {
              const probe = idleClaimProbe(connection);
              started.push({ at: Date.now() - epoch, name, probe });
              if (
                probe &&
                !(await readIdleCandidate(
                  connection,
                  sql`SELECT 1 WHERE ${hits.has(name)}::boolean`,
                  () => readAlone(name),
                ))
              )
                return { worked: false, nextDueInMs: hints.get(name) };
              locked.push(name);
              return { worked: hits.has(name) };
            },
          }),
        );
      }
      const runner = startDueWorkRunner(schedulerDb, { onError });
      return {
        names,
        started,
        locked,
        bundled,
        readAlone,
        beforeResult,
        hits,
        hints,
        onError,
        runner,
      };
    }

    it("runs every quiet co-due callback and never reads for a later deadline", async () => {
      const t = sharedTurnJobs([
        "project-quota-policy-publication",
        "followup-recovery",
        "goalie-owner-intents",
        "obsolete-validation-round-repair",
        "review-ready-notification",
        "task-notification-conditions",
        "notification-subject-conditions",
        "runtime-safety-check",
        "null-runtime-stranded-repair",
        "email-outbox",
        "mcp-config-delivery",
        "task-quiescence",
        "fork-spawn-reissue",
        "fork-slot-admission",
        "git-push-deadline",
        "result-input-invalidation",
      ]);
      const late = must(t.names.at(-1), "job to stagger");
      try {
        await vi.advanceTimersByTimeAsync(23_500);
        for (const name of t.names)
          expect(
            t.started.filter((p) => p.name === name).map((p) => [p.at, p.probe]),
            name,
          ).toEqual([
            [0, false],
            [1000, false],
            [3000, true],
            [7000, true],
            [15_000, true],
            [23_000, true],
          ]);
        expect(t.bundled).toEqual(
          [3000, 7000, 15_000, 23_000].map((at) => ({ at, names: t.names })),
        );

        wakeDueWorkJobs([late]);
        await vi.advanceTimersByTimeAsync(2500);
        expect(t.started.slice(-2)).toEqual([
          { at: 24_000, name: late, probe: false },
          { at: 26_000, name: late, probe: true },
        ]);
        expect(t.readAlone.mock.calls).toEqual([[late]]);
        expect(t.bundled).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(21_000);
        expect(
          t.started
            .filter((p) => p.name === late)
            .slice(-5)
            .map((p) => p.at),
        ).toEqual([26_000, 30_000, 31_000, 39_000, 47_000]);
        expect(t.bundled.slice(-3)).toEqual(
          [31_000, 39_000, 47_000].map((at) => ({ at, names: t.names })),
        );
        expect(t.readAlone.mock.calls).toEqual([[late], [late]]);

        await vi.advanceTimersByTimeAsync(500);
        t.hits.add(late);
        pokeDueWorkJob(late);
        await vi.advanceTimersByTimeAsync(0);
        expect(t.started.at(-1)).toEqual({ at: 47_500, name: late, probe: false });
        expect(t.locked.at(-1)).toBe(late);
      } finally {
        await t.runner.stop();
      }
    });

    it("realigns after a timer fires one millisecond late", async () => {
      const t = sharedTurnJobs();
      const late = must(t.names.at(-1), "job to stagger");
      try {
        await vi.advanceTimersByTimeAsync(23_500);
        wakeDueWorkJobs([late]);
        await vi.advanceTimersByTimeAsync(6000);
        // The outstanding +30s timeout is delivered late; deadlines armed
        // after that delivery still use the broker's absolute grid.
        vi.setSystemTime(Date.now() + 1);
        await vi.advanceTimersByTimeAsync(25_500);
        expect(
          t.started.filter((poll) => poll.name === late && poll.at > 23_500).map((poll) => poll.at),
        ).toEqual([24_000, 26_000, 30_001, 35_000, 39_000, 47_000, 55_000]);
        expect(t.bundled.slice(-3)).toEqual(
          [39_000, 47_000, 55_000].map((at) => ({ at, names: t.names })),
        );
        expect(t.onError).not.toHaveBeenCalled();
      } finally {
        await t.runner.stop();
      }
    });

    it.each(["hint", "failure"] as const)(
      "does not realign a capped poll after a %s",
      async (mode) => {
        const t = sharedTurnJobs();
        const late = must(t.names.at(-1), "job to stagger");
        try {
          await vi.advanceTimersByTimeAsync(23_500);
          wakeDueWorkJobs([late]);
          await vi.advanceTimersByTimeAsync(6000);
          if (mode === "hint") t.hints.set(late, 3500);
          else t.readAlone.mockRejectedValueOnce(new Error("probe failed"));
          await vi.advanceTimersByTimeAsync(4500);
          expect(
            t.started
              .filter((poll) => poll.name === late && poll.at > 23_500)
              .map((poll) => poll.at),
          ).toEqual([24_000, 26_000, 30_000, mode === "hint" ? 33_500 : 34_000]);
          expect(t.onError).toHaveBeenCalledTimes(mode === "hint" ? 0 : 1);
        } finally {
          await t.runner.stop();
        }
      },
    );

    it("sends only the positive arm to its claim", async () => {
      const t = sharedTurnJobs();
      const [a] = t.names;
      try {
        await vi.advanceTimersByTimeAsync(1000);
        t.locked.length = 0;
        t.hits.add(must(a, "first job"));
        await vi.advanceTimersByTimeAsync(2000);
        expect(t.bundled).toEqual([{ at: 3000, names: t.names }]);
        expect(t.locked).toEqual([a]);
      } finally {
        await t.runner.stop();
      }
    });

    it("falls back independently on a failed turn", async () => {
      const t = sharedTurnJobs();
      const [a, b] = t.names;
      const failure = new Error("one standalone probe unavailable");
      try {
        await vi.advanceTimersByTimeAsync(1000);
        t.locked.length = 0;
        t.beforeResult.mockRejectedValueOnce(new Error("bundle unavailable"));
        t.readAlone.mockRejectedValueOnce(failure).mockResolvedValueOnce(true);
        await vi.advanceTimersByTimeAsync(2000);
        expect(t.readAlone.mock.calls).toEqual([[a], [b]]);
        expect(t.onError).toHaveBeenCalledExactlyOnceWith(a, failure);
        expect(t.locked).toEqual([b]);
      } finally {
        await t.runner.stop();
      }
    });

    it.each(["wake", "abort"] as const)("fences a grouped verdict across %s", async (interrupt) => {
      const t = sharedTurnJobs();
      const [a, b] = t.names;
      const gate = barrier();
      const entered = barrier();
      t.beforeResult.mockImplementationOnce(async () => {
        entered.release();
        await gate.wait;
      });
      try {
        await vi.advanceTimersByTimeAsync(1000);
        if (interrupt === "abort") t.hits.add(must(b, "second job"));
        t.locked.length = 0;
        await vi.advanceTimersByTimeAsync(2000);
        await entered.wait;
        if (interrupt === "wake") {
          wakeDueWorkJobs([must(a, "first job")]);
        } else {
          await vi.advanceTimersByTimeAsync(DUE_WORK_CLAIM_WATCHDOG_MS);
          expect(t.onError.mock.calls.map(([name]) => name)).toEqual(t.names);
        }

        gate.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(t.locked).toEqual(interrupt === "wake" ? [a] : []);
      } finally {
        gate.release();
        await t.runner.stop();
      }
    });

    it("backs off only successive scheduled empty claims and caps at eight seconds", async () => {
      vi.useFakeTimers();
      const { starts, runner } = cadenceJob();
      try {
        await vi.advanceTimersByTimeAsync(23_000);
        expect(starts).toEqual([0, 1000, 3000, 7000, 15000, 23000]);
      } finally {
        await runner.stop();
      }
    });

    it.each([1000, 30_000, 60_000])(
      "probes repeated idle %i ms polls and claims directly after wake",
      async (pollMs) => {
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        const observed = observeTestDatabase(pglite);
        const steps = Array.from({ length: 6 }, () => ({ read: barrier(), finish: barrier() }));
        let index = 0;
        unregister.push(
          registerDueWorkJob({
            name: "test-probe",
            planCases: () => [],
            pollMs,
            concurrency: 1,
            claim: async (connection, opts) => {
              const step = must(steps[index++], "expected poll");
              const rows = await claimDueRows(connection, { ...safetyColumns, ...opts });
              step.read.release();
              await step.finish.wait;
              return rows;
            },
            run: () => Promise.resolve({ next: null }),
            complete: () => Promise.resolve(),
          }),
        );
        const runner = startDueWorkRunner(observed.db, { now: () => NOW });
        const verify = async (position: number, probe: boolean, lockingClaim = !probe) => {
          const step = must(steps[position], "poll");
          await step.read.wait;
          const joined = runner.poll(); // A pending claim is joined, not duplicated.
          const statements = observed.queries.splice(0).map((q) => q.sql);
          step.finish.release();
          await joined;
          expect(statements.some((s) => s.includes("AS due_candidate"))).toBe(probe);
          expect(statements.some((s) => s.includes("candidates AS MATERIALIZED"))).toBe(
            lockingClaim,
          );
        };
        try {
          await verify(0, false); // startup
          await vi.advanceTimersByTimeAsync(pollMs);
          await verify(1, false); // first scheduled claim
          await vi.advanceTimersByTimeAsync(pollMs < 8000 ? pollMs * 2 : pollMs);
          await verify(2, true);
          const poke = runner.poll();
          await verify(3, false);
          await poke;
          wakeDueWorkJobs(["test-probe"]);
          await vi.advanceTimersByTimeAsync(pollMs);
          await verify(4, false);
          // Demand from another replica need not poke this runner.
          await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
          await vi.advanceTimersByTimeAsync(pollMs < 8000 ? pollMs * 2 : pollMs);
          await verify(5, true, true);
          expect((await load())[0]?.claimToken).not.toBeNull();
        } finally {
          for (const step of steps) step.finish.release();
          await runner.stop();
        }
      },
    );

    it("preserves fixed cadence when the poll interval reaches the idle cap", async () => {
      vi.useFakeTimers();
      const { starts, runner } = cadenceJob(undefined, { pollMs: 9000 });
      try {
        await vi.advanceTimersByTimeAsync(27_000);
        expect(starts).toEqual([0, 9000, 18_000, 27_000]);
      } finally {
        await runner.stop();
      }
    });

    it("backs off idle claim-only passes like empty claims, 453 claims per idle hour", async () => {
      vi.useFakeTimers();
      const { starts, runner } = passJob(() => Promise.resolve({ worked: false }));
      try {
        await vi.advanceTimersByTimeAsync(23_000);
        expect(starts).toEqual([0, 1000, 3000, 7000, 15000, 23000]);
        await vi.advanceTimersByTimeAsync(3_600_000 - 23_000);
        expect(starts).toHaveLength(453);
      } finally {
        await runner.stop();
      }
    });

    it("keeps base cadence for claim-only passes that worked", async () => {
      vi.useFakeTimers();
      const { starts, runner } = passJob(() => Promise.resolve({ worked: true }));
      try {
        await vi.advanceTimersByTimeAsync(3000);
        expect(starts).toEqual([0, 1000, 2000, 3000]);
      } finally {
        await runner.stop();
      }
    });

    it("arms the next scheduled claim on a reported due time, never before base cadence", async () => {
      vi.useFakeTimers();
      const { starts, runner } = passJob(
        vi
          .fn<() => Promise<DueWorkClaimPass>>()
          .mockResolvedValueOnce({ worked: false })
          .mockResolvedValueOnce({ worked: false })
          // At 3000 the backoff would wait until 7000; the due time is 5500.
          .mockResolvedValueOnce({ worked: false, nextDueInMs: 2500 })
          // At 5500 a due time 200 ms away is clamped to base cadence.
          .mockResolvedValueOnce({ worked: false, nextDueInMs: 200 })
          .mockResolvedValue({ worked: false }),
      );
      try {
        await vi.advanceTimersByTimeAsync(6500);
        expect(starts).toEqual([0, 1000, 3000, 5500, 6500]);
        // Without a hint the idle gap continues from the streak.
        await vi.advanceTimersByTimeAsync(8000);
        expect(starts).toEqual([0, 1000, 3000, 5500, 6500, 14500]);
      } finally {
        await runner.stop();
      }
    });

    it("anchors a reported due time at claim start, not claim completion", async () => {
      vi.useFakeTimers();
      const { starts, runner } = passJob(
        vi
          .fn<() => Promise<DueWorkClaimPass>>()
          .mockResolvedValueOnce({ worked: false })
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1200));
            return { worked: false, nextDueInMs: 1500 };
          })
          .mockResolvedValue({ worked: false }),
      );
      try {
        await vi.advanceTimersByTimeAsync(2499);
        expect(starts).toEqual([0, 1000]);
        await vi.advanceTimersByTimeAsync(1);
        expect(starts).toEqual([0, 1000, 2500]);
      } finally {
        await runner.stop();
      }
    });

    it("retries a failed claim at a known due time on base cadence, not the idle gap", async () => {
      vi.useFakeTimers();
      const claim = vi.fn<() => Promise<DueWorkClaimPass>>().mockResolvedValue({ worked: false });
      const { starts, runner } = passJob(claim);
      try {
        await vi.advanceTimersByTimeAsync(23_000);
        expect(starts).toEqual([0, 1000, 3000, 7000, 15000, 23000]);
        claim
          .mockResolvedValueOnce({ worked: false, nextDueInMs: 3000 })
          .mockRejectedValueOnce(new Error("transient"));
        await vi.advanceTimersByTimeAsync(8000);
        expect(starts.slice(6)).toEqual([31_000]);
        await vi.advanceTimersByTimeAsync(4000);
        expect(starts.slice(6)).toEqual([31_000, 34_000, 35_000]);
      } finally {
        await runner.stop();
      }
    });

    it("measures the next interval from scheduled start and resets after a non-empty claim", async () => {
      vi.useFakeTimers();
      const gate = barrier();
      const { starts, runner } = cadenceJob(
        vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockImplementationOnce(async () => {
            await gate.wait;
            return [1];
          })
          .mockResolvedValue([]),
      );
      try {
        await vi.advanceTimersByTimeAsync(3500);
        gate.release();
        await vi.advanceTimersByTimeAsync(499);
        expect(starts).toEqual([0, 1000, 3000]);
        await vi.advanceTimersByTimeAsync(1);
        expect(starts).toEqual([0, 1000, 3000, 4000]);
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    it("throttles wakes to base cadence and keeps immediate pokes", async () => {
      vi.useFakeTimers();
      const { starts, runner } = cadenceJob();
      try {
        wakeDueWorkJobs(["test-cadence"]);
        await vi.advanceTimersByTimeAsync(1300);
        wakeDueWorkJobs(["test-cadence"]);
        await vi.advanceTimersByTimeAsync(100);
        wakeDueWorkJobs(["test-cadence"]);
        await vi.advanceTimersByTimeAsync(599);
        expect(starts).toEqual([0, 1000]);
        await vi.advanceTimersByTimeAsync(1);
        await vi.advanceTimersByTimeAsync(200);
        pokeDueWorkJob("test-cadence");
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toEqual([0, 1000, 2000, 2200]);
        await vi.advanceTimersByTimeAsync(800);
        expect(starts).toEqual([0, 1000, 2000, 2200, 3000]);
      } finally {
        await runner.stop();
      }
    });

    it("shares cadence wakes but not immediate pokes across module instances", async () => {
      vi.resetModules();
      const other = await import("@/server/scheduler/due-work-poke");
      vi.useFakeTimers();
      const { starts, runner } = cadenceJob();
      try {
        await vi.advanceTimersByTimeAsync(1300);
        other.pokeDueWorkJob("test-cadence");
        expect(starts).toEqual([0, 1000]);
        await vi.advanceTimersByTimeAsync(700);
        expect(starts).toEqual([0, 1000, 2000]);
      } finally {
        await runner.stop();
      }
    });

    it("delivers a loop-seed request from another module instance to the running job", async () => {
      const seeds = await import("@/server/integrations/routing/loop-seeds");
      const job = seeds.createIntegrationLoopSeedJob(db);
      expect(await job.claim(db, { limit: 1, now: new Date(1000) })).toEqual({ worked: false });
      const skipped = await job.claim(db, { limit: 1, now: new Date(1001) });
      expect(skipped.worked).toBe(false);
      expect(skipped.nextDueInMs).toBeGreaterThan(0);
      const resume = vi.fn();
      const stop = registerDueWorkPoll("integration-loop-seeds", () => Promise.resolve(), resume);
      try {
        vi.resetModules();
        const other = await import("@/server/integrations/routing/loop-seeds");
        expect(other).not.toBe(seeds);
        other.requestIntegrationLoopSeedReconciliation();
        expect(resume).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
      // The request reaches this instance's job: it sweeps instead of skipping to the next sweep.
      expect(await job.claim(db, { limit: 1, now: new Date(1002) })).toEqual({ worked: false });
    });

    it("does not back off an empty claim whose snapshot preceded a wake", async () => {
      vi.useFakeTimers();
      const gate = barrier();
      const { starts, runner } = cadenceJob(
        vi
          .fn()
          .mockResolvedValueOnce([])
          .mockImplementationOnce(async () => {
            await gate.wait;
            return [];
          })
          .mockResolvedValue([]),
      );
      try {
        await vi.advanceTimersByTimeAsync(1300);
        wakeDueWorkJobs(["test-cadence"]);
        gate.release();
        await vi.advanceTimersByTimeAsync(700);
        expect(starts).toEqual([0, 1000, 2000]);
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    it("rearms exactly one timeout after a failed scheduled claim and none after stop", async () => {
      vi.useFakeTimers();
      const gate = barrier();
      const { starts, runner } = cadenceJob(
        vi
          .fn()
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(new Error("claim failed"))
          .mockImplementationOnce(async () => {
            await gate.wait;
            return [];
          }),
      );
      try {
        await vi.advanceTimersByTimeAsync(1000);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(1000);
        const stopped = runner.stop();
        gate.release();
        await stopped;
        expect(starts).toEqual([0, 1000, 2000]);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    it("expires a hung run, aborts its signal and makes the slot claimable", async () => {
      vi.useFakeTimers();
      const gate = barrier();
      const deadlineMs = 100;
      let signal: AbortSignal | undefined;
      const claimJob = vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]);
      const complete = vi.fn().mockResolvedValue(undefined);
      register({
        planCases: () => [],
        name: "watchdog-run",
        pollMs: 1000,
        concurrency: 1,
        runWatchdogMs: deadlineMs,
        claim: claimJob,
        run: async (_item, abort) => {
          signal = abort;
          await gate.wait;
          return { next: null };
        },
        complete,
      });
      const runner = startDueWorkRunner(db, { onError: vi.fn(), onRetry: vi.fn() });
      try {
        await runner.poll();
        expect(signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(deadlineMs);
        expect(signal?.aborted).toBe(true);
        await runner.poll();
        expect(claimJob).toHaveBeenCalledTimes(2);
        const completions = complete.mock.calls.length;
        gate.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(complete).toHaveBeenCalledTimes(completions);
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    const watchdog = DUE_WORK_CLAIM_WATCHDOG_MS;
    const hold = DETACHED_CLAIM_HOLD_MS;
    const gateName = "watchdog-claim";

    function gatedJob(overrides: Partial<DueWorkJob<number>> = {}): DueWorkJob<number> {
      return {
        planCases: () => [],
        name: gateName,
        pollMs: hold * 2,
        concurrency: 1,
        claim: vi.fn().mockResolvedValue([]),
        run: vi.fn().mockResolvedValue({ next: null }),
        complete: vi.fn().mockResolvedValue(undefined),
        ...overrides,
      };
    }

    it.each(["older", "newer"])(
      "allows a replacement after the hold and recovers when the %s claim settles",
      async (order) => {
        vi.useFakeTimers();
        const old = barrier();
        const newer = barrier();
        const claimJob = vi
          .fn()
          .mockImplementationOnce(async () => {
            await old.wait;
            return [1];
          })
          .mockImplementationOnce(async () => {
            await newer.wait;
            return [2];
          })
          .mockResolvedValue([]);
        const job = gatedJob({ claim: claimJob });
        register(job);
        const onError = vi.fn();
        const runner = startDueWorkRunner(db, { onError });
        try {
          for (let elapsed = watchdog; elapsed < hold; elapsed += watchdog) {
            await vi.advanceTimersByTimeAsync(watchdog);
            pokeDueWorkJob(gateName);
            pokeDueWorkJob(gateName);
            expect(claimJob).toHaveBeenCalledTimes(1);
          }
          await vi.advanceTimersByTimeAsync(watchdog);
          expect(claimJob).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(hold);
          pokeDueWorkJob(gateName);
          expect(claimJob).toHaveBeenCalledTimes(2);
          expect(
            onError.mock.calls.filter(
              ([, error]) =>
                error instanceof Error && error.message.includes("detached claim hold"),
            ),
          ).toHaveLength(2);
          (order === "older" ? old : newer).release();
          await vi.advanceTimersByTimeAsync(0);
          expect(claimJob).toHaveBeenCalledTimes(3);
          (order === "older" ? newer : old).release();
          await vi.advanceTimersByTimeAsync(0);
          expect(claimJob).toHaveBeenCalledTimes(3);
          expect(job.run).not.toHaveBeenCalled();
        } finally {
          old.release();
          newer.release();
          await runner.stop();
        }
      },
    );

    it("honors the hold timer when the wall clock moved backward", async () => {
      vi.useFakeTimers();
      const epoch = Date.now();
      const late = barrier();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await late.wait;
          return [];
        })
        .mockResolvedValue([]);
      register(gatedJob({ claim: claimJob }));
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await vi.advanceTimersByTimeAsync(watchdog);
        pokeDueWorkJob(gateName);
        vi.setSystemTime(epoch);
        await vi.advanceTimersByTimeAsync(hold - watchdog);
        expect(claimJob).toHaveBeenCalledTimes(2);
      } finally {
        late.release();
        await runner.stop();
      }
    });

    it("does not start a follow-up when no request was refused", async () => {
      vi.useFakeTimers();
      const late = barrier();
      const claimJob = vi.fn(async () => {
        await late.wait;
        return [];
      });
      register(gatedJob({ claim: claimJob }));
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await vi.advanceTimersByTimeAsync(hold);
        late.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(claimJob).toHaveBeenCalledTimes(1);
      } finally {
        late.release();
        await runner.stop();
      }
    });

    it("reconciles a replacement at hold expiry with only scheduled refusals", async () => {
      vi.useFakeTimers();
      const late = barrier();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await late.wait;
          return [];
        })
        .mockResolvedValue([]);
      register(gatedJob({ claim: claimJob, pollMs: watchdog * 2 + 1000 }));
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await vi.advanceTimersByTimeAsync(hold - 1);
        expect(claimJob).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(claimJob).toHaveBeenCalledTimes(2);
      } finally {
        late.release();
        await runner.stop();
      }
    });

    it("keeps a hung claim across stop and restart, then services scheduled refusals at the hold", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const late = barrier();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await late.wait;
          return [1];
        })
        .mockResolvedValue([]);
      const job = gatedJob({ claim: claimJob, pollMs: watchdog * 2 });
      register(job);
      const first = startDueWorkRunner(db, { onError: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      const stopped = first.stop();
      expect(await settleState(stopped)).toBe("pending");
      await vi.advanceTimersByTimeAsync(watchdog);
      await stopped;
      const second = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await vi.advanceTimersByTimeAsync(hold - watchdog - 1);
        expect(claimJob).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(claimJob).toHaveBeenCalledTimes(2);
        late.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(job.run).not.toHaveBeenCalled();
      } finally {
        late.release();
        await second.stop();
      }
    });

    it("retains a pending follow-up while every work slot is occupied", async () => {
      vi.useFakeTimers();
      const old = barrier();
      const newer = barrier();
      const running = barrier();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await old.wait;
          return [1];
        })
        .mockImplementationOnce(async () => {
          await newer.wait;
          return [2];
        })
        .mockResolvedValue([]);
      const run = vi.fn(async () => {
        await running.wait;
        return { next: null };
      });
      register(gatedJob({ claim: claimJob, run }));
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await vi.advanceTimersByTimeAsync(hold);
        const replacement = runner.poll();
        await vi.advanceTimersByTimeAsync(0);
        pokeDueWorkJob(gateName);
        newer.release();
        await replacement;
        old.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(run).toHaveBeenCalledExactlyOnceWith(2, expect.any(AbortSignal));
        expect(claimJob).toHaveBeenCalledTimes(2);
        running.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(claimJob).toHaveBeenCalledTimes(3);
      } finally {
        old.release();
        newer.release();
        running.release();
        await runner.stop();
      }
    });

    it.each(["batch", "runner"])(
      "returns an expired unchanged lease after a late %s before starting another claim",
      async (mode) => {
        vi.useFakeTimers();
        await db
          .update(runtimes)
          .set({ safetyCheckAt: NOW, safetyRetryAttempts: 7 })
          .where(eq(runtimes.id, "a"));
        const claimed = barrier();
        const first = barrier();
        const releasing = barrier();
        const allowRelease = barrier();
        const followed = barrier();
        let calls = 0;
        let observedToken: string | null = null;
        const run = vi.fn().mockResolvedValue({ next: null });
        const columns = defineDueClaim({ ...safetyColumns, name: gateName });
        unregister.push(
          registerDueWorkJob({
            ...gatedJob(),
            pollMs: watchdog + 1000,
            async claim(connection, options, signal) {
              calls++;
              const rows = await claimDueRows(connection, columns, {
                ...options,
                signal,
                leaseMs: watchdog / 2,
              });
              if (calls === 1) {
                observedToken = rows[0]?.claimToken ?? null;
                claimed.release();
                await first.wait;
              } else {
                expect(rows[0]?.claimToken).not.toBe(observedToken);
                expect(rows[0]?.safetyRetryAttempts).toBe(7);
                followed.release();
              }
              return rows.map((row) => ({ row, now: options.now }));
            },
            run,
            complete: () => Promise.resolve(),
            release: ({ row }) => [
              async (tx) => {
                const timeout = await tx.execute<{ lock_timeout: string }>(sql`SHOW lock_timeout`);
                expect(timeout.rows[0]?.lock_timeout).toBe("2s");
                releasing.release();
                await allowRelease.wait;
                for (const release of releaseDueRow(
                  safetyColumns,
                  row.id,
                  row.claimToken,
                  at(Date.now() - epoch),
                ))
                  await release(tx);
              },
            ],
          }),
        );
        const epoch = Date.now();
        const clock = () => at(Date.now() - epoch);
        const batch =
          mode === "batch"
            ? runDueWorkJobBatch(db, gateName, { now: clock() }).catch((error: Error) => error)
            : undefined;
        const runner = startDueWorkRunner(db, { now: clock, onError: vi.fn() });
        try {
          await claimed.wait;
          expect(observedToken).not.toBeNull();
          await vi.advanceTimersByTimeAsync(watchdog);
          if (batch) expect(await batch).toBeInstanceOf(Error);
          first.release();
          await releasing.wait;
          await vi.advanceTimersByTimeAsync(1000);
          pokeDueWorkJob(gateName);
          expect(await runDueWorkJobBatch(db, gateName)).toEqual({
            claimed: 0,
            failed: 0,
            errors: [],
            gated: true,
          });
          expect(calls).toBe(1);
          expect(run).not.toHaveBeenCalled();
          allowRelease.release();
          await followed.wait;
          await runner.poll();
          await runner.stop();
          expect(calls).toBe(2);
          expect(run).toHaveBeenCalledTimes(1);
        } finally {
          first.release();
          allowRelease.release();
          await runner.stop();
        }
      },
    );

    it("releases a claim that settles after stop without starting a follow-up", async () => {
      vi.useFakeTimers();
      const commit = barrier();
      const release = barrier();
      const claimJob = vi.fn(async () => {
        await commit.wait;
        return [1];
      });
      const job = gatedJob({
        claim: claimJob,
        release: () => [
          () => {
            release.release();
            return Promise.resolve();
          },
        ],
      });
      register(job);
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      await vi.advanceTimersByTimeAsync(watchdog);
      pokeDueWorkJob(gateName);
      await runner.stop();
      commit.release();
      await release.wait;
      // A fresh transaction queues behind the detached release.
      await db.transaction(() => Promise.resolve());
      expect(job.run).not.toHaveBeenCalled();
      expect(claimJob).toHaveBeenCalledTimes(1);
    });

    it("returns late rows during stop without extending the drain of an already running item", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const late = barrier();
      const running = barrier();
      const returned = barrier();
      const claimJob = vi
        .fn()
        .mockResolvedValueOnce([1])
        .mockImplementationOnce(async () => {
          await late.wait;
          return [2];
        })
        .mockResolvedValue([]);
      const job = gatedJob({
        claim: claimJob,
        concurrency: 2,
        run: vi.fn(async () => {
          await running.wait;
          return { next: null };
        }),
        release: () => [
          () => {
            returned.release();
            return Promise.resolve();
          },
        ],
      });
      register(job);
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await runner.poll();
        const second = runner.poll();
        await vi.advanceTimersByTimeAsync(0);
        const stopped = runner.stop();
        await vi.advanceTimersByTimeAsync(watchdog);
        await second;
        expect(await settleState(stopped)).toBe("pending");
        late.release();
        await returned.wait;
        expect(job.run).toHaveBeenCalledExactlyOnceWith(1, expect.any(AbortSignal));
        running.release();
        await stopped;
        expect(claimJob).toHaveBeenCalledTimes(2);
        await db.transaction(() => Promise.resolve());
      } finally {
        late.release();
        running.release();
        await runner.stop();
      }
    });

    it.each(["older", "newer"])(
      "keeps the gate shut while a sibling releases when claims settle together (%s first)",
      async (order) => {
        vi.useFakeTimers();
        const first = barrier();
        const second = barrier();
        const releaseFirst = barrier();
        const releaseSecond = barrier();
        const claimJob = vi
          .fn()
          .mockImplementationOnce(async () => {
            await first.wait;
            return [1];
          })
          .mockImplementationOnce(async () => {
            await second.wait;
            return [2];
          })
          .mockResolvedValue([]);
        const job = gatedJob({
          claim: claimJob,
          release: (item) => [() => (item === 1 ? releaseFirst.wait : releaseSecond.wait)],
        });
        register(job);
        const runner = startDueWorkRunner(db, { onError: vi.fn() });
        try {
          await vi.advanceTimersByTimeAsync(hold);
          const replacement = runner.poll();
          await vi.advanceTimersByTimeAsync(watchdog);
          await replacement;
          const olderFirst = order === "older";
          (olderFirst ? first : second).release();
          (olderFirst ? second : first).release();
          pokeDueWorkJob(gateName);
          await vi.advanceTimersByTimeAsync(0);
          (olderFirst ? releaseFirst : releaseSecond).release();
          await vi.advanceTimersByTimeAsync(0);
          expect(claimJob).toHaveBeenCalledTimes(2);
          expect(await runDueWorkJobBatch(db, gateName)).toMatchObject({ gated: true });
          (olderFirst ? releaseSecond : releaseFirst).release();
          await db.transaction(() => Promise.resolve());
          await vi.advanceTimersByTimeAsync(0);
          expect(claimJob).toHaveBeenCalledTimes(3);
          expect(job.run).not.toHaveBeenCalled();
        } finally {
          first.release();
          second.release();
          releaseFirst.release();
          releaseSecond.release();
          await runner.stop();
        }
      },
    );

    it("counts partial claim errors separately from failed items and avoids an immediate refill", async () => {
      vi.useFakeTimers();
      const error = new Error("partial claim");
      const claimJob = vi.fn<DueWorkJob<number>["claim"]>((_connection, options) => {
        options.onPartialError?.(error);
        return Promise.resolve([1]);
      });
      const job = gatedJob({ claim: claimJob, drainBacklog: true });
      register(job);
      expect(await runDueWorkJobBatch(db, gateName)).toEqual({
        claimed: 1,
        failed: 0,
        errors: [error],
      });
      const onError = vi.fn();
      const runner = startDueWorkRunner(db, { onError });
      try {
        await runner.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(claimJob).toHaveBeenCalledTimes(2);
        expect(job.run).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenCalledExactlyOnceWith(gateName, error);
      } finally {
        await runner.stop();
      }
    });

    it("returns runnable rows if a post-commit settlement fails", async () => {
      const bad = new Error("settlement");
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "a"));
      await db.update(runtimes).set({ safetyCheckAt: NOW }).where(eq(runtimes.id, "b"));
      const descriptor = defineDueClaim({
        ...safetyColumns,
        name: gateName,
        externalSuppressed: sql`${runtimes.id} = 'b'`,
        externalSettlement: () => Promise.reject(bad),
      });
      const onPartialError = vi.fn();
      const options = { limit: 2, now: NOW, onPartialError };
      await expect(db.transaction((tx) => claimDueRows(tx, descriptor, options))).rejects.toBe(bad);
      expect((await load("a"))[0]?.claimToken).toBeNull();
      const rows = await claimDueRows(db, descriptor, options);
      expect(rows.map((row) => row.id)).toEqual(["a"]);
      expect((await load("a"))[0]?.claimToken).not.toBeNull();
      expect(onPartialError).toHaveBeenCalledExactlyOnceWith(bad);
    });

    it("rolls back a failed release, preserves sibling releases and unwinds the phase", async () => {
      vi.useFakeTimers();
      const first = barrier();
      const followed = barrier();
      const failure = Object.assign(new Error("locked"), { code: "55P03" });
      const buildError = new Error("entry construction");
      const report = vi.fn();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await first.wait;
          return [1, 2, 3];
        })
        .mockImplementation(() => {
          followed.release();
          return Promise.resolve([]);
        });
      const job = gatedJob({
        claim: claimJob,
        release(item) {
          if (item === 1) throw buildError;
          return [
            async (tx) => {
              if (item === 2) {
                await tx
                  .update(runtimes)
                  .set({ safetyRetryAttempts: 9 })
                  .where(eq(runtimes.id, "a"));
                throw failure;
              }
              await tx.update(runtimes).set({ safetyRetryAttempts: 4 }).where(eq(runtimes.id, "b"));
            },
          ];
        },
      });
      register(job);
      const runner = startDueWorkRunner(db, { onError: report });
      try {
        await vi.advanceTimersByTimeAsync(watchdog);
        pokeDueWorkJob(gateName);
        first.release();
        await followed.wait;
        expect((await load("a"))[0]?.safetyRetryAttempts).toBe(0);
        expect((await load("b"))[0]?.safetyRetryAttempts).toBe(4);
        expect(report).toHaveBeenCalledWith(gateName, failure);
        expect(report).toHaveBeenCalledWith(gateName, buildError);
        expect(job.run).not.toHaveBeenCalled();
      } finally {
        first.release();
        await runner.stop();
      }
    });

    function proxyReleaseTransactions(
      transaction: (work: (tx: Tx) => Promise<void>) => Promise<void>,
    ) {
      return new Proxy(db, {
        get(target, property, receiver) {
          if (property === "transaction") return transaction;
          return Reflect.get(target, property, receiver) as object;
        },
      });
    }

    function noOpReleaseTransaction() {
      return new Proxy(db, {
        get(target, property, receiver) {
          if (property === "execute") return () => Promise.resolve({ rows: [] });
          return Reflect.get(target, property, receiver) as object;
        },
      }) as AppDbOrTx as Tx;
    }

    function delayedBatch(
      db: AppDb,
      name: string,
      itemCount: number,
      handle: (item: number) => Promise<void>,
    ) {
      const finish = barrier();
      const claimJob = vi
        .fn()
        .mockImplementationOnce(async () => {
          await finish.wait;
          return Array.from({ length: itemCount }, (_, index) => index);
        })
        .mockResolvedValue([]);
      register(
        gatedJob({
          name,
          claim: claimJob,
          release: (item) => [() => handle(item)],
        }),
      );
      const batch = runDueWorkJobBatch(db, name).catch((error: Error) => error);
      return { finish, batch, claimJob };
    }

    it("caps open releases across jobs after watchdogs, drops waiting entries and recovers a physical slot", async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const tx = noOpReleaseTransaction();
      const starts = vi.fn((work: (tx: Tx) => Promise<void>) => work(tx));
      const handle = proxyReleaseTransactions(starts);
      const slots = Array.from({ length: 4 }, () => barrier());
      const a = delayedBatch(
        handle,
        "release-stall-a",
        5,
        (item) => slots[item]?.wait ?? Promise.resolve(),
      );
      const waiting = vi.fn().mockResolvedValue(undefined);
      const b = delayedBatch(handle, "release-stall-b", 3, waiting);
      try {
        await vi.advanceTimersByTimeAsync(watchdog);
        expect(await a.batch).toBeInstanceOf(Error);
        expect(await b.batch).toBeInstanceOf(Error);
        a.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        b.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toHaveBeenCalledTimes(4);
        expect(await runDueWorkJobBatch(handle, "release-stall-b")).toMatchObject({ gated: true });
        await vi.advanceTimersByTimeAsync(LATE_RELEASE_PHASE_MS);
        expect(starts).toHaveBeenCalledTimes(4);
        expect(
          log.mock.calls.filter(
            ([, error]) => error instanceof Error && error.message.includes("late release"),
          ),
        ).toHaveLength(4);
        expect(await runDueWorkJobBatch(handle, "release-stall-b")).toEqual({
          claimed: 0,
          failed: 0,
          errors: [],
        });
        const c = delayedBatch(handle, "release-stall-c", 4, waiting);
        await vi.advanceTimersByTimeAsync(watchdog);
        c.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toHaveBeenCalledTimes(4);
        expect(await runDueWorkJobBatch(handle, "release-stall-c")).toEqual({
          claimed: 0,
          failed: 0,
          errors: [],
        });
        slots[0]?.release();
        const d = delayedBatch(handle, "release-stall-d", 2, waiting);
        await vi.advanceTimersByTimeAsync(watchdog);
        d.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toHaveBeenCalledTimes(6);
        expect(waiting).toHaveBeenCalledTimes(2);
      } finally {
        for (const slot of slots) slot.release();
        a.finish.release();
        b.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        log.mockRestore();
      }
    });

    it("keeps the rotation position when a job's queue drains", async () => {
      vi.useFakeTimers();
      const tx = noOpReleaseTransaction();
      const handle = proxyReleaseTransactions((work) => work(tx));
      const slots = Array.from({ length: 4 }, () => barrier());
      const next = barrier();
      const order: string[] = [];
      const occupying = delayedBatch(
        handle,
        "release-drained-occupying",
        4,
        (item) => must(slots[item], "occupied slot").wait,
      );
      const a = delayedBatch(handle, "release-drained-a", 3, () => {
        order.push("a");
        return next.wait;
      });
      const b = delayedBatch(handle, "release-drained-b", 1, () => {
        order.push("b");
        return next.wait;
      });
      const c = delayedBatch(handle, "release-drained-c", 1, () => {
        order.push("c");
        return next.wait;
      });
      try {
        await vi.advanceTimersByTimeAsync(watchdog);
        occupying.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        for (const batch of [a, b, c]) {
          batch.finish.release();
          await vi.advanceTimersByTimeAsync(0);
        }
        slots[0]?.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual(["a"]);
        slots[1]?.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual(["a", "b"]);
        slots[2]?.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(order).toEqual(["a", "b", "c"]);
      } finally {
        for (const slot of slots) slot.release();
        next.release();
        for (const batch of [occupying, a, b, c]) batch.finish.release();
        await vi.advanceTimersByTimeAsync(0);
      }
    });

    it("takes the next job in rotation and gives up waiting after the absolute phase deadline", async () => {
      vi.useFakeTimers();
      const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const tx = noOpReleaseTransaction();
      const starts = vi.fn((work: (tx: Tx) => Promise<void>) => work(tx));
      const handle = proxyReleaseTransactions(starts);
      const slots = Array.from({ length: 4 }, () => barrier());
      const slow = barrier();
      const occupying = delayedBatch(
        handle,
        "release-rotation-occupying",
        4,
        (item) => must(slots[item], "occupied slot").wait,
      );
      const a = delayedBatch(handle, "release-rotation-a", 2, () => Promise.resolve());
      const b = delayedBatch(handle, "release-rotation-b", 1, () => slow.wait);
      const c = delayedBatch(handle, "release-rotation-c", 1, () => Promise.resolve());
      try {
        await vi.advanceTimersByTimeAsync(watchdog);
        occupying.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        for (const batch of [a, b, c]) {
          batch.finish.release();
          await vi.advanceTimersByTimeAsync(0);
        }
        await vi.advanceTimersByTimeAsync(1000);
        slots[0]?.release();
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toHaveBeenCalledTimes(6);
        // Three stalled slots and one slow slot. The waiting phases must still end.
        await vi.advanceTimersByTimeAsync(LATE_RELEASE_PHASE_MS - 1000);
        expect(starts).toHaveBeenCalledTimes(6);
        expect(await runDueWorkJobBatch(handle, "release-rotation-c")).toEqual({
          claimed: 0,
          failed: 0,
          errors: [],
        });
        expect(
          log.mock.calls.filter(
            ([, error]) => error instanceof Error && error.message.includes("late release"),
          ),
        ).toHaveLength(3);
      } finally {
        for (const slot of slots) slot.release();
        slow.release();
        for (const batch of [occupying, a, b, c]) batch.finish.release();
        await vi.advanceTimersByTimeAsync(0);
        log.mockRestore();
      }
    });

    it.each([1, 2])(
      "drops waiting releases only after two consecutive failed starts (%s)",
      async (failures) => {
        vi.useFakeTimers();
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const tx = noOpReleaseTransaction();
        let opened = 0;
        const handle = proxyReleaseTransactions((work) => {
          if (++opened <= failures) throw new Error("checkout failure");
          return work(tx);
        });
        const done = vi.fn().mockResolvedValue(undefined);
        const batch = delayedBatch(handle, gateName, 8, done);
        try {
          await vi.advanceTimersByTimeAsync(watchdog);
          batch.finish.release();
          await vi.advanceTimersByTimeAsync(0);
          expect(done).toHaveBeenCalledTimes(failures === 1 ? 7 : 3);
          expect(log).toHaveBeenCalledTimes(failures);
          expect(await runDueWorkJobBatch(handle, gateName)).toEqual({
            claimed: 0,
            failed: 0,
            errors: [],
          });
        } finally {
          batch.finish.release();
          await vi.advanceTimersByTimeAsync(0);
          log.mockRestore();
        }
      },
    );

    it("runs a late release outside the batch caller's commit collector and wakes the job", async () => {
      vi.useFakeTimers();
      const wake = barrier();
      const stop = registerDueWorkPoll(
        gateName,
        () => Promise.resolve(),
        () => {
          wake.release();
        },
      );
      try {
        const scope = await collectCommitEffects("scope", async () => {
          const batch = delayedBatch(db, gateName, 1, () => Promise.resolve());
          await vi.advanceTimersByTimeAsync(watchdog);
          expect(await batch.batch).toBeInstanceOf(Error);
          batch.finish.release();
          await wake.wait;
        });
        expect(scope.ok).toBe(true);
        if (scope.ok) expect(scope.effects.work).toHaveLength(0);
        await db.transaction(() => Promise.resolve());
      } finally {
        stop();
      }
    });

    it("applies the late-release lock timeout captured by each runner", async () => {
      vi.useFakeTimers();
      const seen: string[] = [];
      const started = [barrier(), barrier()];
      const finish = [barrier(), barrier()];
      const done = [barrier(), barrier()];
      const add = (index: number) =>
        register(
          gatedJob({
            name: `release-runner-${index}`,
            claim: vi
              .fn()
              .mockImplementationOnce(async () => {
                started[index]?.release();
                await finish[index]?.wait;
                return [index];
              })
              .mockResolvedValue([]),
            release: () => [
              async (tx) => {
                const result = await tx.execute<{ lock_timeout: string }>(sql`SHOW lock_timeout`);
                seen[index] = result.rows[0]?.lock_timeout ?? "";
                done[index]?.release();
              },
            ],
          }),
        );
      add(0);
      const first = startDueWorkRunner(db, { lateReleaseLockMs: 111, onError: vi.fn() });
      await started[0]?.wait;
      add(1);
      const second = startDueWorkRunner(db, { lateReleaseLockMs: 222, onError: vi.fn() });
      try {
        await started[1]?.wait;
        await vi.advanceTimersByTimeAsync(watchdog);
        finish.forEach((bar) => {
          bar.release();
        });
        await Promise.all(done.map((bar) => bar.wait));
        await db.transaction(() => Promise.resolve());
        expect(seen).toEqual(["111ms", "222ms"]);
      } finally {
        finish.forEach((bar) => {
          bar.release();
        });
        await first.stop();
        await second.stop();
      }
    });

    it("polls independent jobs while one slot is stalled, then drains and stops timers", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const gate = barrier();
      const slowClaim = vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]);
      const fastClaim = vi.fn().mockResolvedValue([2]);
      const slowComplete = vi.fn().mockResolvedValue(undefined);
      const fastComplete = vi.fn().mockResolvedValue(undefined);
      register({
        planCases: () => [],
        name: "slow",
        pollMs: 1000,
        concurrency: 1,
        claim: slowClaim,
        run: async () => {
          await gate.wait;
          return { next: null };
        },
        complete: slowComplete,
      });
      register({
        planCases: () => [],
        name: "fast",
        pollMs: 500,
        concurrency: 1,
        claim: fastClaim,
        run: () => Promise.resolve({ next: at(10_000) }),
        complete: fastComplete,
      });
      const runner = startDueWorkRunner(db, { now: () => NOW });
      try {
        await runner.poll();
        await vi.advanceTimersByTimeAsync(2000);
        expect(slowClaim).toHaveBeenCalledExactlyOnceWith(
          db,
          { limit: 1, now: NOW, onPartialError: expect.any(Function) as (error: Error) => void },
          expect.any(AbortSignal),
        );
        expect(fastClaim).toHaveBeenCalledTimes(5);
        expect(slowComplete).not.toHaveBeenCalled();
        expect(fastComplete).toHaveBeenCalledWith(2, dueWorkOutcome(at(10_000)));
        const stopped = runner.stop();
        expect(await settleState(stopped)).toBe("pending");
        const calls = fastClaim.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2000);
        await runner.poll();
        expect(fastClaim).toHaveBeenCalledTimes(calls);
        gate.release();
        await stopped;
        expect(vi.getTimerCount()).toBe(0);
        expect(slowComplete).toHaveBeenCalledExactlyOnceWith(1, dueWorkOutcome(null));
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    it("does not overlap claims and claims only free slots while completion still runs", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const claiming = barrier();
      const completing = barrier();
      const claimJob = vi.fn(async () => {
        await claiming.wait;
        return [1];
      });
      const complete = vi.fn(async () => {
        await completing.wait;
      });
      register({
        planCases: () => [],
        name: "claim-single-flight",
        pollMs: 1000,
        concurrency: 1,
        claim: claimJob,
        run: () => Promise.resolve({ next: null }),
        complete,
      });
      const runner = startDueWorkRunner(db, { now: () => NOW });
      try {
        await vi.advanceTimersByTimeAsync(3000);
        expect(claimJob).toHaveBeenCalledTimes(1);
        claiming.release();
        await runner.poll();
        expect(complete).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(claimJob).toHaveBeenCalledTimes(1);
        completing.release();
        await vi.advanceTimersByTimeAsync(1000);
        expect(claimJob).toHaveBeenCalledTimes(2);
      } finally {
        claiming.release();
        completing.release();
        await runner.stop();
      }
    });

    it("uses only free slots when one of several handlers remains stalled", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const held = barrier();
      const claiming = vi
        .fn()
        .mockResolvedValueOnce([1, 2, 3])
        .mockResolvedValueOnce([4])
        .mockResolvedValue([]);
      const complete = vi.fn().mockResolvedValue(undefined);
      register({
        planCases: () => [],
        name: "partial-capacity",
        pollMs: 1000,
        concurrency: 3,
        claim: claiming,
        run: async (item) => {
          if (item === 1) await held.wait;
          return { next: null };
        },
        complete,
      });
      const runner = startDueWorkRunner(db, { now: () => NOW });
      try {
        await runner.poll();
        await vi.advanceTimersByTimeAsync(1000);
        expect(claiming.mock.calls[0]?.[1]).toMatchObject({ limit: 3, now: NOW });
        expect(claiming.mock.calls[1]?.[1]).toMatchObject({ limit: 2, now: NOW });
        expect(complete).toHaveBeenCalledTimes(3);
        for (const item of [2, 3, 4])
          expect(complete).toHaveBeenCalledWith(item, dueWorkOutcome(null));
      } finally {
        held.release();
        await runner.stop();
      }
    });

    it("passes failed outcomes and retry deadlines to completion, and retries after claim errors", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const claimError = new Error("claim unavailable");
      const runError = new Error("handler failed");
      const completeError = new Error("completion failed");
      const claiming = vi
        .fn()
        .mockRejectedValueOnce(claimError)
        .mockResolvedValueOnce([1])
        .mockResolvedValueOnce([2])
        .mockResolvedValue([]);
      const run = vi.fn().mockRejectedValueOnce(runError).mockResolvedValue({ next: null });
      const complete = vi.fn().mockRejectedValueOnce(completeError).mockResolvedValue(undefined);
      const onError = vi.fn();
      register({
        planCases: () => [],
        name: "failures",
        pollMs: 1000,
        concurrency: 1,
        claim: claiming,
        run,
        complete,
      });
      const runner = startDueWorkRunner(db, { now: () => NOW, onError, onRetry: onError });
      try {
        await runner.poll();
        expect(onError).toHaveBeenCalledWith("failures", claimError);
        await vi.advanceTimersByTimeAsync(1000);
        expect(complete).toHaveBeenCalledWith(1, {
          retryable: "Internal server error",
          error: runError,
        });
        expect(onError).toHaveBeenCalledWith("failures", runError);
        expect(onError).toHaveBeenCalledWith("failures", completeError);
        await vi.advanceTimersByTimeAsync(1000);
        expect(complete).toHaveBeenCalledWith(2, dueWorkOutcome(null));
      } finally {
        await runner.stop();
      }
    });

    it("leaves DB-clock retry stamping to completion without an injected clock", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const error = new Error("retry from DB time");
      const claiming = vi.fn().mockResolvedValueOnce([1]).mockResolvedValue([]);
      const complete = vi.fn().mockResolvedValue(undefined);
      register({
        planCases: () => [],
        name: "db-clock",
        pollMs: 1000,
        concurrency: 1,
        claim: claiming,
        run: () => Promise.reject(error),
        complete,
      });
      const runner = startDueWorkRunner(db, { onError: vi.fn() });
      try {
        await runner.poll();
        await runner.stop();
        expect(claiming).toHaveBeenCalledWith(
          db,
          {
            limit: 1,
            now: undefined,
            onPartialError: expect.any(Function) as (error: Error) => void,
          },
          expect.any(AbortSignal),
        );
        expect(complete).toHaveBeenCalledExactlyOnceWith(1, {
          retryable: "Internal server error",
          error,
        });
      } finally {
        await runner.stop();
      }
    });

    it("validates registration, refuses duplicate names and unregisters without startup effects", () => {
      const job: DueWorkJob<number> = {
        planCases: () => [],
        name: "registry",
        pollMs: 1000,
        concurrency: 1,
        claim: vi.fn().mockResolvedValue([]),
        run: () => Promise.resolve({ next: null }),
        complete: () => Promise.resolve(),
      };
      const remove = registerDueWorkJob(job);
      unregister.push(remove);
      expect(registeredDueWorkJobs()).toContain("registry");
      expect(job.claim).not.toHaveBeenCalled();
      expect(() => registerDueWorkJob(job)).toThrow(/Duplicate/);
      for (const patch of [
        { concurrency: 0 },
        { concurrency: 1.5 },
        { pollMs: 0 },
        { pollMs: Number.POSITIVE_INFINITY },
      ]) {
        expect(() => registerDueWorkJob({ ...job, ...patch, name: "invalid" })).toThrow(RangeError);
      }
      remove();
      expect(registeredDueWorkJobs()).not.toContain("registry");
      const newRemove = registerDueWorkJob(job);
      unregister.push(newRemove);
      remove();
      expect(registeredDueWorkJobs()).toContain("registry");
    });
  });

  describe("opt-in due-work backlog draining", () => {
    it("drains more than four rows without advancing the poll timer", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const pending = Array.from({ length: 11 }, (_, index) => index);
      const completed: number[] = [];
      const claim = vi.fn((_db, { limit }: { limit: number }) =>
        Promise.resolve(pending.splice(0, limit)),
      );
      register({
        planCases: () => [],
        name: "finite-backlog",
        pollMs: 60_000,
        concurrency: 4,
        drainBacklog: true,
        claim,
        run: () => Promise.resolve({ next: null }),
        complete: (item) => {
          completed.push(item);
          return Promise.resolve();
        },
      });
      const runner = startDueWorkRunner(db);
      try {
        await vi.waitFor(() => {
          expect(completed).toHaveLength(11);
        });
        expect(completed.sort((a, b) => a - b)).toEqual(
          Array.from({ length: 11 }, (_, index) => index),
        );
        expect(claim.mock.calls.every(([, options]) => options.limit <= 4)).toBe(true);
        const calls = claim.mock.calls.length;
        await runner.poll();
        expect(claim).toHaveBeenCalledTimes(calls + 1);
      } finally {
        await runner.stop();
      }
    });

    it("holds capacity until completion settles, then refills the freed slots", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const gate = barrier();
      const pending = [0, 1, 2, 3, 4, 5];
      const run = vi.fn(() => Promise.resolve({ next: null }));
      const claim = vi.fn((_db, { limit }: { limit: number }) =>
        Promise.resolve(pending.splice(0, limit)),
      );
      register({
        planCases: () => [],
        name: "blocked-completion",
        pollMs: 60_000,
        concurrency: 4,
        drainBacklog: true,
        claim,
        run,
        complete: () => gate.wait,
      });
      const runner = startDueWorkRunner(db);
      try {
        await runner.poll();
        expect(run).toHaveBeenCalledTimes(4);
        expect(claim).toHaveBeenCalledTimes(1);
        gate.release();
        await vi.waitFor(() => {
          expect(run).toHaveBeenCalledTimes(6);
        });
      } finally {
        gate.release();
        await runner.stop();
      }
    });

    it.each([0, 2])("stops refilling after a short claim of %s", async (count) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const claim = vi.fn(() =>
        Promise.resolve(Array.from({ length: count }, (_, index) => index)),
      );
      register({
        planCases: () => [],
        name: "short-backlog",
        pollMs: 60_000,
        concurrency: 4,
        drainBacklog: true,
        claim,
        run: () => Promise.resolve({ next: null }),
        complete: () => Promise.resolve(),
      });
      const runner = startDueWorkRunner(db);
      await runner.poll();
      await runner.stop();
      expect(claim).toHaveBeenCalledTimes(1);
    });

    it("waits for the next poll after a refill claim fails", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const error = new Error("claim failed");
      const onError = vi.fn();
      const claim = vi
        .fn()
        .mockResolvedValueOnce([0, 1, 2, 3])
        .mockRejectedValueOnce(error)
        .mockResolvedValue([]);
      register({
        planCases: () => [],
        name: "failed-refill",
        pollMs: 60_000,
        concurrency: 4,
        drainBacklog: true,
        claim,
        run: () => Promise.resolve({ next: null }),
        complete: () => Promise.resolve(),
      });
      const runner = startDueWorkRunner(db, { onError });
      try {
        await vi.waitFor(() => {
          expect(onError).toHaveBeenCalledWith("failed-refill", error);
        });
        expect(claim).toHaveBeenCalledTimes(2);
        await runner.poll();
        expect(claim).toHaveBeenCalledTimes(3);
      } finally {
        await runner.stop();
      }
    });

    it("stops further refills while draining a refill claim already in progress", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const gate = barrier();
      const claim = vi
        .fn()
        .mockResolvedValueOnce([0, 1, 2, 3])
        .mockImplementationOnce(async () => {
          await gate.wait;
          return [4];
        })
        .mockResolvedValue([]);
      const complete = vi.fn(() => Promise.resolve());
      register({
        planCases: () => [],
        name: "stopping-refill",
        pollMs: 60_000,
        concurrency: 4,
        drainBacklog: true,
        claim,
        run: () => Promise.resolve({ next: null }),
        complete,
      });
      const runner = startDueWorkRunner(db);
      try {
        await vi.waitFor(() => {
          expect(claim).toHaveBeenCalledTimes(2);
        });
        const stopped = runner.stop();
        expect(await settleState(stopped)).toBe("pending");
        gate.release();
        await stopped;
        expect(complete).toHaveBeenCalledTimes(5);
        expect(claim).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        gate.release();
        await runner.stop();
      }
    });
  });
});

describe("due-work-producers", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let task: Awaited<ReturnType<typeof scaffoldTask>>;
  const now = new Date("2030-01-01T10:00:00Z");
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    task = await scaffoldTask(db, { withWorker: false });
    await db
      .update(tasks)
      .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
      .where(eq(tasks.id, task.taskId));
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  describe("socket-free due producers", () => {
    it("commits task due demand with its producer and preserves an earlier deadline", async () => {
      await db.transaction((tx) => armTaskDueWork(tx, task.taskId, { now }));
      await db.transaction((tx) =>
        armTaskDueWork(tx, task.taskId, { now: new Date(now.getTime() + 1000) }),
      );
      const row = must((await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0], "row");
      expect(row.reviewNotifyDueAt).toEqual(now);
      expect(row.conditionCheckDueAt).toEqual(now);
      const earlier = new Date(now.getTime() - 1000);
      await expect(
        db.transaction(async (tx) => {
          await armTaskDueWork(tx, task.taskId, { now: earlier });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      const after = must(
        (await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0],
        "row",
      );
      expect(after.reviewNotifyDueAt).toEqual(now);
      expect(after.conditionCheckDueAt).toEqual(now);
    });

    it("coalesces task producers into one two-phase batch at commit", async () => {
      const other = await scaffoldTask(db, { withWorker: false });
      const observed = observeTestDatabase(pglite);
      const earlier = new Date(now.getTime() - 1000);
      await observed.db.transaction(async (tx) => {
        await armTaskDueWork(tx, task.taskId, { now });
        await armTaskDueWork(tx, task.taskId, { now: earlier });
        await armTaskDueWork(tx, other.taskId, { now });
        const [before] = await tx.select().from(tasks).where(eq(tasks.id, task.taskId));
        expect(before?.reviewNotifyDueAt).toBeNull();
      });
      const batches = observed.queries.filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim()));
      expect(batches).toHaveLength(2);
      expect(batches[1]?.sql.match(/UPDATE "tasks"/g)).toHaveLength(1);
      const tables = [...(batches[1]?.sql.matchAll(/UPDATE "([^"]+)"/g) ?? [])].map(
        (match) => match[1],
      );
      expect(new Set(tables).size).toBe(tables.length);
      const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      expect(row?.reviewNotifyDueAt).toEqual(earlier);
    });

    it("binds task IDs as arrays with the same SQL for 2 or 500 tasks", async () => {
      const observed = observeTestDatabase(pglite);
      const ids = [task.taskId, ...Array.from({ length: 499 }, (_, index) => `task-${index}`)];
      async function flush(count: number) {
        const firstQuery = observed.queries.length;
        const batchIds = ids.slice(0, count);
        await observed.db.transaction(async (tx) => {
          for (const id of batchIds) await armTaskDueWork(tx, id, { now });
          await flushTaskDueWork(tx);
        });
        const batches = observed.queries
          .slice(firstQuery)
          .filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim()));
        expect(batches).toHaveLength(2);
        for (const batch of batches) {
          expect(batch.sql).toMatch(/= ANY\(\$\d+::text\[\]\)/);
          expect(batch.params).toContainEqual([...batchIds].sort((a, b) => a.localeCompare(b)));
        }
        return batches.map(({ sql }) => sql);
      }
      expect(await flush(500)).toEqual(await flush(2));
    });

    it("keeps unrelated columns and merges the database and explicit clocks", async () => {
      const quiet = await scaffoldTask(db, { withWorker: false });
      const taskDeadline = new Date("2040-01-01T10:00:00Z");
      const earlier = new Date("2000-01-01T10:00:00Z");
      await db
        .update(tasks)
        .set({ reviewNotifyDueAt: taskDeadline, quiescenceDueAt: null })
        .where(eq(tasks.id, quiet.taskId));
      await db
        .update(tasks)
        .set({ quiescenceDueAt: taskDeadline })
        .where(eq(tasks.id, task.taskId));
      const dbClock = await db.transaction(async (tx) => {
        const [stamp] = (
          await tx.execute<{ at: string }>(sql`SELECT date_trunc('milliseconds', now()) AS at`)
        ).rows;
        await armTaskDueWork(tx, task.taskId);
        await armTaskDueWork(tx, task.taskId, { now: taskDeadline });
        expect(collectTaskQuiescence(tx, quiet.taskId)).toBe(true);
        expect(collectTaskQuiescence(tx, quiet.taskId, { now: earlier })).toBe(true);
        return new Date(must(stamp, "database clock").at);
      });
      const [ordinary] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      expect(ordinary).toMatchObject({
        reviewNotifyDueAt: dbClock,
        conditionCheckDueAt: dbClock,
        quiescenceDueAt: taskDeadline,
      });
      const [quiescing] = await db.select().from(tasks).where(eq(tasks.id, quiet.taskId));
      expect(quiescing).toMatchObject({
        reviewNotifyDueAt: taskDeadline,
        quiescenceDueAt: earlier,
      });
    });

    it("does not re-arm an owner batch for same-transaction entity publication", async () => {
      const observed = observeTestDatabase(pglite);
      await observed.db.transaction(async (tx) => {
        await armTaskDueWork(tx, task.taskId, { now });
        await flushTaskDueWork(tx);
        await armTaskDueWork(tx, task.taskId, { skipIfArmed: true });
      });
      expect(
        observed.queries.filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim())),
      ).toHaveLength(2);
    });

    it("arms immediately for a root handle without an attached collection", async () => {
      await armTaskDueWork(db, task.taskId, { now });
      const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      expect(row?.reviewNotifyDueAt).toEqual(now);
      expect(row?.conditionCheckDueAt).toEqual(now);
    });

    it.each([false, true])(
      "discards savepoint demand and restores flush state (flushed=%s)",
      async (flush) => {
        await db.transaction(async (tx) => {
          await armTaskDueWork(tx, task.taskId, { now });
          await expect(
            tx.transaction(async (nested) => {
              await armTaskDueWork(nested, task.taskId, { now: new Date(now.getTime() - 1000) });
              if (flush) await flushTaskDueWork(nested);
              throw new Error("savepoint rollback");
            }),
          ).rejects.toThrow("savepoint rollback");
        });
        const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
        expect(row?.reviewNotifyDueAt).toEqual(now);
        expect(row?.conditionCheckDueAt).toEqual(now);
      },
    );

    it("discards the capacity-mode attempt's demand before restarting a receipt", async () => {
      const restarted = await scaffoldTask(db, { withWorker: false });
      await db
        .update(tasks)
        .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
        .where(eq(tasks.id, restarted.taskId));
      const observed = observeTestDatabase(pglite);
      let attempts = 0;
      await signalExecution.run(
        {
          ackAt: "effects",
          effects: [],
          deferEffects: false,
          capacityRequired: false,
          orderedSignal: null,
        },
        () =>
          withRuntimeSignalReceiptRetry(observed.db, () =>
            observed.db.transaction(async (tx) => {
              attempts += 1;
              if (attempts === 1) {
                await armTaskDueWork(tx, task.taskId, { now });
                throw new RuntimeCapacityRetryRequired();
              }
              expect(signalExecution.getStore()?.capacityRequired).toBe(true);
              await armTaskDueWork(tx, restarted.taskId, { now });
              await flushTaskDueWork(tx);
            }),
          ),
      );
      expect(attempts).toBe(2);
      const [abandoned] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      const [committed] = await db.select().from(tasks).where(eq(tasks.id, restarted.taskId));
      expect(abandoned?.reviewNotifyDueAt).toBeNull();
      expect(abandoned?.conditionCheckDueAt).toBeNull();
      expect(committed?.reviewNotifyDueAt).toEqual(now);
      const batches = observed.queries.filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim()));
      expect(batches).toHaveLength(2);
      for (const batch of batches) {
        expect(batch.params).toContainEqual([restarted.taskId]);
        expect(batch.params.flat()).not.toContain(task.taskId);
      }
    });

    it("issues no arming statements when a producer rolls back before the flush", async () => {
      const observed = observeTestDatabase(pglite);
      await expect(
        observed.db.transaction(async (tx) => {
          await armTaskDueWork(tx, task.taskId, { now });
          throw new Error("before flush");
        }),
      ).rejects.toThrow("before flush");
      expect(observed.queries.filter(({ sql }) => /^WITH\s+"?due_work_/.test(sql.trim()))).toEqual(
        [],
      );
      const [row] = await db.select().from(tasks).where(eq(tasks.id, task.taskId));
      expect(row?.reviewNotifyDueAt).toBeNull();
    });

    it("a follow-up source and its repair deadline roll back together", async () => {
      const eventId = ulid();
      const produce = async (rollback: boolean) =>
        db.transaction(async (tx) => {
          await tx.insert(events).values({
            id: eventId,
            taskId: task.taskId,
            eventType: "UserChat",
            source: "user",
            payload: {
              type: "UserChat",
              userId: task.userId,
              text: "continue",
              followupIntent: { kind: "closed_success_followup", cycle: 1 },
            },
          });
          await armFollowupRepair(tx, eventId, { now });
          if (rollback) throw new Error("rollback");
        });
      await expect(produce(true)).rejects.toThrow("rollback");
      expect(await db.select().from(events).where(eq(events.id, eventId))).toEqual([]);
      await produce(false);
      expect(
        must((await db.select().from(events).where(eq(events.id, eventId)))[0], "event")
          .followupRepairAt,
      ).toEqual(now);
    });
  });
});

describe("due-work-retry", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const start = new Date("2030-01-01T00:00:00Z");
  const at = (offset: number) => new Date(start.getTime() + offset);
  const read = async () => (await db.select().from(documentSyncDrains))[0];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await db.insert(documentSyncDrains).values({ documentId: "doc", dueAt: start });
  });
  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });
  const claim = (now = start) => claimDueRows(db, { ...canvasSyncDrainColumns, limit: 1, now });
  const fail = async (now: Date) => {
    const [row] = await claim(now);
    if (!row?.claimToken) throw new Error("claim missing");
    await completeDueRow(db, {
      ...canvasSyncDrainColumns,
      id: row.documentId,
      token: row.claimToken,
      now,
      outcome: { retryable: "provider_unavailable" },
    });
  };
  it("supports a per-job 5s base and 5min cap without changing default retries", async () => {
    const [row] = await claim(start);
    if (!row?.claimToken) throw new Error("claim missing");
    const custom = { ...canvasSyncDrainColumns, retryBaseMs: 5000, retryCapMs: 300_000 };
    await completeDueRow(db, {
      ...custom,
      id: row.documentId,
      token: row.claimToken,
      now: start,
      outcome: { retryable: "no_runtime" },
    });
    expect((await read())?.retryNotBefore).toEqual(at(5000));
    const [retry] = await claim(at(5000));
    if (!retry?.claimToken) throw new Error("retry claim missing");
    await db.update(documentSyncDrains).set({ retryAttempts: 20 });
    await completeDueRow(db, {
      ...custom,
      id: retry.documentId,
      token: retry.claimToken,
      now: at(5000),
      outcome: { retryable: "no_runtime" },
    });
    expect((await read())?.retryNotBefore).toEqual(at(305000));
    expect(retryAfterFailure({ attempts: 0, firstFailedAt: null }, start).notBefore).toEqual(
      at(1000),
    );
  });
  it("keeps producer demand behind backoff and clears the episode on fenced success", async () => {
    await fail(start);
    expect(await read()).toMatchObject({
      retryAttempts: 1,
      retryFirstFailedAt: start,
      retryNotBefore: at(1000),
      dueAt: at(1000),
    });
    await db.update(documentSyncDrains).set(canvasSyncDrainDueValues(at(1)));
    expect((await read())?.dueAt).toEqual(at(1000));
    await db.transaction((tx) => writeDocumentSyncDemand(tx, ["doc"], sql`${at(1)}::timestamptz`));
    expect(await claim(at(999))).toEqual([]);
    await fail(at(1000));
    expect((await read())?.retryNotBefore).toEqual(at(3000));
    const [row] = await claim(at(3000));
    if (!row?.claimToken) throw new Error("claim missing");
    expect(
      await completeDueRow(db, {
        ...canvasSyncDrainColumns,
        id: "doc",
        token: "stale",
        now: at(3000),
        outcome: { next: null },
      }),
    ).toBe(false);
    expect((await read())?.retryAttempts).toBe(2);
    await completeDueRow(db, {
      ...canvasSyncDrainColumns,
      id: "doc",
      token: row.claimToken,
      now: at(3000),
      outcome: { next: null },
    });
    expect(await read()).toMatchObject({
      retryAttempts: 0,
      retryFirstFailedAt: null,
      retryNotBefore: null,
      retryGaveUpAt: null,
      dueAt: null,
    });
  });
  it("settles exhaustion at claim without executing, and demand leaves due NULL", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fail(start);
      expect(await claim(at(RETRY_GIVE_UP_MS))).toEqual([]);
      expect(await read()).toMatchObject({
        retryGaveUpAt: at(RETRY_GIVE_UP_MS),
        dueAt: null,
        claimToken: null,
        claimUntil: null,
      });
      await db.update(documentSyncDrains).set(canvasSyncDrainDueValues(at(RETRY_GIVE_UP_MS + 1)));
      await db.transaction((tx) => writeDocumentSyncDemand(tx, ["doc"]));
      expect((await read())?.dueAt).toBeNull();
      expect(await claim(at(RETRY_GIVE_UP_MS + 1000))).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
  it("a projected claim still reads the first-failed column and settles the 24h fence", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await fail(start);
      const fields = ["documentId"] as const;
      const projected = (now: Date) =>
        claimDueRows(db, { ...canvasSyncDrainColumns, fields, limit: 1, now });
      expect(await projected(at(RETRY_GIVE_UP_MS))).toEqual([]);
      expect(await read()).toMatchObject({ retryGaveUpAt: at(RETRY_GIVE_UP_MS), claimToken: null });
    } finally {
      warn.mockRestore();
    }
  });
  it("descriptors sharing one field list each reload their own protocol columns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fixture = await scaffoldTask(db, { withWorker: false });
      await db
        .update(tasks)
        .set({
          reviewNotifyDueAt: start,
          conditionCheckDueAt: start,
          conditionCheckRetryAttempts: 1,
          conditionCheckRetryFirstFailedAt: start,
          conditionCheckRetryNotBefore: start,
        })
        .where(eq(tasks.id, fixture.taskId));
      const fields = ["id"] as const;
      const now = at(RETRY_GIVE_UP_MS);
      const [review] = await claimDueRows(db, { ...reviewNotifyColumns, fields, limit: 1, now });
      expect(review).toHaveProperty("reviewNotifyClaimToken");
      expect(review).not.toHaveProperty("conditionCheckRetryFirstFailedAt");
      expect(await claimDueRows(db, { ...taskConditionColumns, fields, limit: 1, now })).toEqual(
        [],
      );
      const [row] = await db
        .select({
          gaveUpAt: tasks.conditionCheckRetryGaveUpAt,
          token: tasks.conditionCheckClaimToken,
        })
        .from(tasks)
        .where(eq(tasks.id, fixture.taskId));
      expect(row).toEqual({ gaveUpAt: now, token: null });
    } finally {
      warn.mockRestore();
    }
  });
  it("records one failure per expired claim and enforces the gate even for an early due", async () => {
    const [row] = await claim();
    expect(row?.claimToken).toBeTruthy();
    expect(await claim(at(60_001))).toEqual([]);
    expect(await read()).toMatchObject({ retryAttempts: 1, retryNotBefore: at(61_001) });
    expect(await claim(at(60_002))).toEqual([]);
    await db
      .update(documentSyncDrains)
      .set({ dueAt: start })
      .where(eq(documentSyncDrains.documentId, "doc"));
    expect(await claim(at(61_000))).toEqual([]);
    expect(await claim(at(61_001))).toHaveLength(1);
  });

  it("keeps an active generic episode during a domain policy deferral", async () => {
    await fail(start);
    const [row] = await claim(at(1000));
    if (!row?.claimToken) throw new Error("claim missing");
    await completeDueRow(db, {
      ...canvasSyncDrainColumns,
      id: "doc",
      token: row.claimToken,
      now: at(1000),
      outcome: { next: at(10_000), preserveRetry: true },
    });
    expect(await read()).toMatchObject({
      retryAttempts: 1,
      retryFirstFailedAt: start,
      retryNotBefore: at(1000),
      dueAt: at(10_000),
    });
  });

  it("runtime safety keeps a capped retry gate beyond 24 hours", async () => {
    const now = at(RETRY_GIVE_UP_MS + 1000);
    await seedAccount(db, { id: "heartbeat-account", slug: "heartbeat-account" });
    await db.insert(runtimes).values({
      id: "heartbeat",
      accountId: "heartbeat-account",
      name: "heartbeat",
      apiKeyHash: "heartbeat-hash",
      status: "disconnected",
      safetyCheckAt: now,
      safetyRetryAttempts: 100,
    });
    const [row] = await claimDueRows(db, { ...runtimeSafetyColumns, limit: 1, now });
    if (!row?.claimToken) throw new Error("heartbeat claim missing");
    await completeDueRow(db, {
      ...runtimeSafetyColumns,
      id: row.id,
      token: row.claimToken,
      now,
      outcome: { retryable: "runtime_safety_failure" },
    });
    expect((await db.select().from(runtimes))[0]).toMatchObject({
      safetyRetryAttempts: 101,
      safetyRetryNotBefore: new Date(now.getTime() + 300_000),
      safetyCheckAt: new Date(now.getTime() + 300_000),
      claimToken: null,
    });
  });
});

describe("self-rearm", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    await seedSchedulerRuntime(db, "a");
    await seedSchedulerRuntime(db, "b");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await destroyTestDatabase(pglite);
  });
  const session = { runtimeId: "a", connectionId: "a-connection", activeConnectionSeq: 1 };
  const connect = (now: Date) =>
    db.update(runtimes).set({ connectionLeaseAt: now }).where(eq(runtimes.id, "a"));
  const claim = async (now: Date) => {
    const [row] = await claimDueWakeups(db, { localSessions: [session], limit: 1, now });
    if (!row) throw new Error("expected due wakeup");
    return row;
  };
  const load = async () =>
    (await db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, "a")))[0];

  describe("self re-arm backoff", () => {
    it("doubles the gate from 1 s to the 300 s cap, warns once at the cap, and resets after a quiet pass", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let clock = NOW;
      await requestDispatch(db, "a", { now: clock });
      for (const [index, seconds] of [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300].entries()) {
        await connect(clock);
        const row = await claim(clock);
        // The pass's own work asks to run the runtime again now.
        await requestDispatch(db, "a", { now: clock });
        await completeWakeup(db, "a", row.leaseToken, {
          nextDueAt: null,
          failed: false,
          selfRearm: true,
          now: clock,
        });
        const gate = new Date(clock.getTime() + seconds * 1000);
        expect(await load()).toMatchObject({
          attempts: index + 1,
          dueAt: gate,
          retryNotBefore: gate,
          retryLastError: SELF_REARM_ERROR,
        });
        expect(
          await claimDueWakeups(db, { localSessions: [session], limit: 1, now: clock }),
        ).toEqual([]);
        clock = gate;
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain(SELF_REARM_ERROR);
      await connect(clock);
      const quiet = await claim(clock);
      await completeWakeup(db, "a", quiet.leaseToken, {
        nextDueAt: at(3_600_000),
        failed: false,
        selfRearm: false,
        now: clock,
      });
      expect(await load()).toMatchObject({
        attempts: 0,
        retryNotBefore: null,
        retryLastError: null,
        dueAt: at(3_600_000),
      });
    });

    it("keeps the row behind the gate even when the pass left no demand and no deadline", async () => {
      await requestDispatch(db, "a", { now: NOW });
      const row = await claim(NOW);
      await completeWakeup(db, "a", row.leaseToken, {
        nextDueAt: null,
        failed: false,
        selfRearm: true,
        now: NOW,
      });
      expect(await load()).toMatchObject({
        attempts: 1,
        dueAt: at(1000),
        retryNotBefore: at(1000),
      });
    });

    it("clamps external due-now demand to the gate and admits it once the gate opens", async () => {
      await requestDispatch(db, "a", { now: NOW });
      const row = await claim(NOW);
      await completeWakeup(db, "a", row.leaseToken, {
        nextDueAt: null,
        failed: false,
        selfRearm: true,
        now: NOW,
      });
      await requestDispatch(db, "a", { now: at(500) });
      expect(await load()).toMatchObject({ dueAt: at(1000), retryNotBefore: at(1000) });
      await connect(at(999));
      expect(
        await claimDueWakeups(db, { localSessions: [session], limit: 1, now: at(999) }),
      ).toEqual([]);
      await connect(at(1000));
      const external = await claim(at(1000));
      await completeWakeup(db, "a", external.leaseToken, {
        nextDueAt: null,
        failed: false,
        now: at(1000),
      });
      expect(await load()).toBeUndefined();
    });
  });

  describe("self re-arm detection", () => {
    it("marks collected demand immediate only when it is due at the producer clock", async () => {
      await db.transaction(async (tx) => {
        await requestDispatch(tx, "a", { now: NOW, dueAt: at(5000) });
        await requestDispatch(tx, "b", { now: NOW, dueAt: NOW });
        expect(hasImmediateDispatchDemand(tx, "a")).toBe(false);
        expect(hasImmediateDispatchDemand(tx, "b")).toBe(true);
        await requestDispatch(tx, "a", { now: NOW });
        expect(hasImmediateDispatchDemand(tx, "a")).toBe(true);
      });
    });

    const pass = async (stage: RuntimeStage) => {
      await requestDispatch(db, "a", { now: NOW });
      const wakeup = await claim(NOW);
      return runRuntimePass(wakeup, { db, now: () => NOW, stages: [stage] });
    };
    const admitted = (ctx: Parameters<RuntimeStage>[0], write: (tx: AppDbOrTx) => Promise<void>) =>
      withSchedulerAdmission(ctx.db, runtimeAdmissionHooks(ctx)).transaction(write);

    it("reports a self re-arm for due-now demand an admission transaction wrote for its own runtime", async () => {
      const result = await pass(async (ctx) => {
        await admitted(ctx, (tx) => requestDispatch(tx, "a", { now: ctx.now }));
        return { more: false, nextDueAt: null };
      });
      expect(result.selfRearm).toBe(true);
    });

    it.each([
      ["another runtime's demand", "b", undefined],
      ["a future deadline", "a", at(60_000)],
    ] as const)("does not count %s as a self re-arm", async (_label, runtimeId, dueAt) => {
      const result = await pass(async (ctx) => {
        await admitted(ctx, (tx) =>
          requestDispatch(tx, runtimeId, dueAt ? { now: ctx.now, dueAt } : { now: ctx.now }),
        );
        return { more: false, nextDueAt: null };
      });
      expect(result.selfRearm).toBe(false);
    });

    it("does not count due-now demand written outside the pass's admission transactions", async () => {
      const result = await pass(async (ctx) => {
        await requestDispatch(ctx.db, "a", { now: ctx.now });
        return { more: false, nextDueAt: null };
      });
      expect(result.selfRearm).toBe(false);
    });

    it.each([
      ["a stage reporting more", { more: true, nextDueAt: null }],
      ["a stage deadline already due", { more: false, nextDueAt: NOW }],
    ] as const)("reports a self re-arm for %s", async (_label, outcome) => {
      const result = await pass(() => Promise.resolve(outcome));
      expect(result.selfRearm).toBe(true);
    });
  });
});

describe("retry-policy", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  describe("retry policy", () => {
    it("doubles from one second and caps at five minutes", () => {
      let state = { attempts: 0, firstFailedAt: null as Date | null };
      for (const seconds of [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300]) {
        const next = retryAfterFailure(state, now);
        expect(next.notBefore).toEqual(new Date(now.getTime() + seconds * 1000));
        expect(next.gaveUpAt).toBeNull();
        expect(next.firstFailedAt).toEqual(now);
        state = next;
      }
    });
    it("clamps to the deadline and gives up at exactly 24 hours", () => {
      const deadline = new Date(now.getTime() + RETRY_GIVE_UP_MS);
      const state = { attempts: 100, firstFailedAt: now };
      expect(retryAfterFailure(state, new Date(deadline.getTime() - 10))).toMatchObject({
        notBefore: deadline,
        gaveUpAt: null,
      });
      expect(retryAfterFailure(state, deadline)).toMatchObject({
        attempts: 101,
        firstFailedAt: now,
        notBefore: null,
        gaveUpAt: deadline,
      });
    });
    it("heartbeats continue past 24 hours and a reset starts at one second", () => {
      const afterDeadline = new Date(now.getTime() + RETRY_GIVE_UP_MS + 1000);
      expect(
        retryAfterFailure({ attempts: 100, firstFailedAt: now }, afterDeadline, {
          giveUp: false,
        }),
      ).toMatchObject({
        notBefore: new Date(afterDeadline.getTime() + 300_000),
        gaveUpAt: null,
      });
      expect(retryAfterFailure({ attempts: 0, firstFailedAt: null }, afterDeadline)).toMatchObject({
        attempts: 1,
        firstFailedAt: afterDeadline,
        notBefore: new Date(afterDeadline.getTime() + 1000),
        gaveUpAt: null,
      });
    });
  });
});

describe("transactional task quiescence demand", () => {
  it.each(["share", "no_key_update"] as const)(
    "uses only a covering exact-Tx task owner for quiescence: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const task = await scaffoldTask(db, { withWorker: false });
        const observed = observeTestDatabase(pglite);
        await observed.db.transaction(async (tx) => {
          const owners = OwnerContext.open(tx);
          await lockTaskOwner(tx, owners, task.taskId, mode);
          observed.queries.length = 0;
          await armTaskQuiescence(tx, task.taskId, { now: NOW });
          expect(observed.queries.filter((q) => /FOR NO KEY UPDATE/i.test(q.sql))).toHaveLength(
            mode === "share" ? 1 : 0,
          );
        });
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0]?.quiescenceDueAt,
        ).toEqual(NOW);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rolls back with its owner, coalesces, and preserves demand produced during a claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const task = await scaffoldTask(db, { withWorker: false });
      const load = async () => (await db.select().from(tasks).where(eq(tasks.id, task.taskId)))[0];
      await expect(
        db.transaction(async (tx) => {
          await armTaskQuiescence(tx, task.taskId, { now: NOW });
          throw new Error("receipt rollback");
        }),
      ).rejects.toThrow("receipt rollback");
      expect((await load())?.quiescenceDueAt).toBeNull();
      await armTaskQuiescence(db, task.taskId, { now: NOW });
      await armTaskQuiescence(db, task.taskId, { now: at(1000) });
      expect((await load())?.quiescenceDueAt).toEqual(NOW);
      const [claimed] = await claimDueRows(db, { ...quiescenceColumns, limit: 1, now: NOW });
      const token = must(claimed?.quiescenceClaimToken, "quiescence claim token");
      await armTaskQuiescence(db, task.taskId, { now: at(1000) });
      await completeDueRow(db, {
        ...quiescenceColumns,
        id: task.taskId,
        token,
        nextDueAt: null,
        now: at(2000),
      });
      expect(await load()).toMatchObject({ quiescenceDueAt: at(1000), quiescenceClaimToken: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
