import { SHARED_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { externalFailureRouter } from "@/server/trpc/routers/external-failure";
import {
  forgeAccountCommitted,
  runWithForgeOAuthContext,
  recordForgeOAuthExchange,
  forgeOAuthCredentialWritten,
} from "@/server/auth/forge-oauth-context";
import { settleReleasedSlackBlock } from "@/server/integrations/slack/external-work";
import {
  credentialAccounts,
  members,
  providerScopes,
  documentBindings,
  documentBindingWork,
} from "@/server/db/schema";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import {
  externalMutationTransaction,
  lockExternalCauseMutation,
} from "@/server/external-failure/mutation-fence";
import { withExternalAttempt, withExternalReadAttempt } from "@/server/external-failure/attempt";
import {
  EXPIRED_LEASE_PAGE_SIZE,
  sweepExpiredLeases,
  type SweepExpiredLeasesOptions,
} from "@/server/task-state/effects/recovery";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import {
  seedProjectFixture,
  insertTaskWithBaselineState,
  insertPendingEffect,
} from "../helpers/postgres-task-state";
import { sealTestSecret, seedTestGitPat } from "../helpers/secrets";
import { replaceVerifiedPatSlot } from "@/server/git/pat-lifecycle";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { SECRET_NAMES } from "@/server/kbs/secret-names";
import { repositoryCoordinates } from "@/server/git/repo-url";
import {
  tasks,
  taskStates,
  taskEffects,
  projects,
  projectGitRemotes,
  secrets,
  taskChannels,
  integrationOutbox,
} from "@/server/db/schema";
import { ensureExternalEffectsRegistered } from "@/server/task-state/effects/external";
import { claimEffects, prepareEffectClaims, leaseEffects } from "@/server/task-state/effects/claim";
import {
  withExternalEffect,
  runEffectExternalOperation,
} from "@/server/task-state/effects/external";
import { repositoryWorkSuppressedSql } from "@/server/runtime/repository-reach";
import {
  outboxOperationAdmission,
  startExternalOutboxAttempt,
  outboxExternalKey,
} from "@/server/integrations/outbound/external-failure";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { must } from "../helpers/assert";
import { runDueWorkJobBatch, type DueWorkOutcome } from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import { resultAttempts, taskResults } from "@/server/db/schema";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it, vi, type Mock } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import {
  accounts,
  accountIntegrations,
  externalFailureCredentialEpochs as epochs,
  externalFailureCauses as causes,
  externalFailureBlockedWork as links,
} from "@/server/db/schema";
import {
  externalCauseBlockedSql,
  externalCauseKeyPredicate,
  externalBlockedWorkSql,
  EXTERNAL_WORK_KINDS,
  repositoryScopeKey,
  repositoryRepairWorkSql,
  repositoryRepairAuthorizedSql,
  promoteRepositoryUrlCauses,
  ExternalAdmissionSupersededError,
  bumpCredentialEpoch,
  clearExternalFailureCause,
  clearExternalFailureCauses,
  externalCauseGate,
  externalFailureReport,
  linkBlockedWork,
  lockOwnersSkipLocked,
  markUnblockPending,
  recordExternalFailure,
  registerExternalEffectAdmission,
  registerExternalWorkKind,
  type ExternalCauseKey,
  type ExternalAdmission,
  type BlockedExternalWork,
} from "@/server/external-failure";
import { createExternalFailureUnblockSweepJob } from "@/server/external-failure/unblock-sweep";
import { GitProviderError } from "@/server/git/errors";
import { nodes, planRoot, type ExplainRow } from "../helpers/postgres-plan";
import {
  instrumentPostgresPool,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

function recovering(session: PostgresSession, accountId: string | null) {
  return {
    transaction: <T>(
      run: (tx: Parameters<Parameters<typeof session.db.transaction>[0]>[0]) => Promise<T>,
    ) =>
      externalMutationTransaction(
        session.db,
        (tx) => run(tx as Parameters<Parameters<typeof session.db.transaction>[0]>[0]),
        () => Promise.resolve([accountId]),
      ),
  };
}

// Stub owner contract: no runtime selection or provider I/O is available to these hooks.
const owners = pgTable("test_external_owners", {
  id: text("id").primaryKey(),
  causeId: text("cause_id"),
  scopeKey: text("scope_key").notNull(),
  status: text("status").notNull(),
  claimUntil: timestamp("claim_until", { withTimezone: true }),
});
import * as runtimeCommands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";

const clock = new Date("2026-11-07T00:00:00.123Z");
const unavailable = new GitProviderError("synthetic unavailable", 503, "transient");
const denied = new GitProviderError("synthetic denied", 403, "forbidden");

describePostgres("external cause serialization and replay fences", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let a: PostgresSession;
  let b: PostgresSession;
  let key: ExternalCauseKey;
  const original = { ...EXTERNAL_WORK_KINDS.email_delivery };
  let wake: Mock<typeof runtimeCommands.sendRuntimeCommand>;
  beforeAll(async () => {
    wake = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");
    env = await createPostgresTestEnv({ label: "external_causes", schema: { kind: "app" } });
    seed = await env.session("seed");
    a = await env.session("first");
    b = await env.session("second");
    await seed.query(
      `CREATE TABLE test_external_owners (id text PRIMARY KEY, cause_id text, scope_key text NOT NULL, status text NOT NULL, claim_until timestamptz)`,
    );
  }, 180_000);
  afterAll(async () => {
    wake.mockRestore();
    Object.assign(must(EXTERNAL_WORK_KINDS.email_delivery, "email registry"), original);
    await env.destroy();
  });
  beforeEach(async () => {
    wake.mockClear();
    const accountId = randomUUID();
    await seed.db.insert(accounts).values({ id: accountId, slug: accountId, createdAt: clock });
    key = {
      accountId,
      system: "email",
      scopeKey: `smtp:${accountId}`,
      workKind: "email_delivery:sendMail",
      credentialKey: `smtp:${accountId}`,
    };
    registerExternalWorkKind("email_delivery", {
      settleOutstanding: async (tx, cause) => {
        const rows = await tx.select().from(owners).where(eq(owners.scopeKey, cause.scopeKey));
        const locked = await lockOwnersSkipLocked(
          tx,
          owners,
          rows.map((row) => row.id),
        );
        for (const row of rows) {
          await linkBlockedWork(
            tx,
            cause.id,
            { workKind: "test_external_owners", workId: row.id },
            clock,
          );
          if (locked.locked.includes(row.id))
            await tx
              .update(owners)
              .set({ causeId: cause.id, status: "blocked", claimUntil: null })
              .where(eq(owners.id, row.id));
        }
      },
      lockUnblockOwners: async (tx, pending) => {
        const locked = await lockOwnersSkipLocked(
          tx,
          owners,
          pending.map((row) => row.workId),
        );
        return {
          locked: pending.filter((row) => locked.locked.includes(row.workId)),
          skipped: pending.filter((row) => !locked.locked.includes(row.workId)),
        };
      },
      unblock: async (tx, pending) => {
        const locked = await lockOwnersSkipLocked(
          tx,
          owners,
          pending.map((row) => row.workId),
        );
        for (const row of pending) {
          if (!locked.locked.includes(row.workId)) await markUnblockPending(tx, [row]);
          else
            await tx
              .update(owners)
              .set({ status: "ready", claimUntil: null })
              .where(and(eq(owners.id, row.workId), eq(owners.status, "blocked")));
        }
      },
    });
  });
  async function current() {
    const rows = await seed.db.select().from(causes).where(eq(causes.scopeKey, key.scopeKey));
    expect(rows).toHaveLength(1);
    return must(rows[0], "cause");
  }
  function fail(
    session: PostgresSession,
    admission: ExternalAdmission,
    error = unavailable,
    firstFailedAt?: Date,
  ) {
    return recordExternalFailure(session.db, externalFailureReport(admission, error), {
      now: clock,
      firstFailedAt,
    });
  }
  async function owner(admission: ExternalAdmission, status = "ready") {
    const id = randomUUID();
    await seed.db
      .insert(owners)
      .values({ id, causeId: admission.causeId, scopeKey: admission.key.scopeKey, status });
    return id;
  }
  async function reset(session = seed) {
    await clearExternalFailureCauses(
      session.db,
      { accountId: key.accountId, credentialKey: key.credentialKey },
      "retry",
    );
  }
  // Observe the contender in PostgreSQL, not a JavaScript promise queue; always drain on failure.
  async function ordered<T, U>(
    holder: (tx: Parameters<Parameters<typeof a.db.transaction>[0]>[0]) => Promise<T>,
    contender: () => Promise<U>,
  ) {
    const entered = barrier();
    const release = barrier();
    const first = a.db.transaction(async (tx) => {
      await holder(tx);
      entered.release();
      await release.wait;
    });
    const drainedFirst = Promise.allSettled([first]);
    await Promise.race([entered.wait, first]);
    const second = contender();
    const drainedSecond = Promise.allSettled([second]);
    try {
      await expect(second).rejects.toBeInstanceOf(ExternalCauseBusyError);
    } finally {
      release.release();
      await Promise.all([drainedFirst, drainedSecond]);
    }
    await first;
    return contender();
  }

  it("serializes reversed reset/admission operation sets across released savepoints and absent inserts", async () => {
    const keys = [
      key,
      { ...key, scopeKey: `${key.scopeKey}:B` },
      { ...key, scopeKey: `${key.scopeKey}:absent` },
    ] as const;
    const snapshots: ExternalAdmission[] = [];
    for (const operation of keys.slice(0, 2)) {
      const admission = await externalCauseGate(seed.db, operation);
      await recordExternalFailure(seed.db, externalFailureReport(admission, unavailable), {
        now: clock,
      });
      snapshots.push(await externalCauseGate(seed.db, operation));
    }
    const first = must(snapshots[0], "first"),
      second = must(snapshots[1], "second");
    const resetHeld = barrier(),
      admissionTried = barrier(),
      resetTrying = barrier();
    const resetOperation: Promise<void> = a.db.transaction(async (tx) => {
      await clearExternalFailureCause(tx, first, clock);
      resetHeld.release();
      await admissionTried.wait;
      resetTrying.release();
      await clearExternalFailureCause(tx, second, clock);
    });
    const resetDrained = Promise.allSettled([resetOperation]);
    await resetHeld.wait;
    const admitAll = async () =>
      b.db.transaction(async (tx) => {
        try {
          await externalCauseGate(tx, keys[1], { firstFailedAt: clock });
          await externalCauseGate(tx, keys[2], { firstFailedAt: clock });
        } finally {
          admissionTried.release();
        }
        await resetTrying.wait;
        // Without the mutation fence, reset waits for B while admission retains B and waits for A.
        await env.waitUntilBlocked(a, { operation: resetOperation });
        await externalCauseGate(tx, keys[0], { firstFailedAt: clock });
      });
    let conflict: Error | undefined;
    try {
      await admitAll();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      conflict = error;
    } finally {
      admissionTried.release();
      await resetDrained;
    }
    await resetOperation;
    expect(conflict).toBeInstanceOf(ExternalCauseBusyError);
    // Retry the entire losing owner, not a savepoint, after the reset commits.
    await b.db.transaction(async (tx) => {
      for (const operation of [keys[1], keys[2], keys[0]])
        await externalCauseGate(tx, operation, { firstFailedAt: new Date(clock.getTime() + 1) });
    });
    const rows = await seed.db
      .select()
      .from(causes)
      .where(eq(causes.credentialKey, key.credentialKey));
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.episode === 1)).toHaveLength(2);
    expect(rows.every((row) => row.firstFailedAt !== null)).toBe(true);
  });

  it("reacquires after savepoint rollback and isolates account/null-account domains", async () => {
    await a.db.transaction(async (tx) => {
      await expect(
        tx.transaction(async (nested) => {
          await lockExternalCauseMutation(nested, key.accountId);
          throw new Error("rollback savepoint");
        }),
      ).rejects.toThrow("rollback savepoint");
      await b.db.transaction(async (other) => lockExternalCauseMutation(other, key.accountId));
      await tx.transaction(async (nested) => lockExternalCauseMutation(nested, key.accountId));
      await expect(
        b.db.transaction(async (other) => lockExternalCauseMutation(other, key.accountId)),
      ).rejects.toBeInstanceOf(ExternalCauseBusyError);
      await b.db.transaction(async (other) => {
        await lockExternalCauseMutation(other, randomUUID());
        await lockExternalCauseMutation(other, null);
      });
    });
    await a.db.transaction(async (tx) => {
      await lockExternalCauseMutation(tx, null);
      await expect(
        b.db.transaction((other) => lockExternalCauseMutation(other, "")),
      ).rejects.toBeInstanceOf(ExternalCauseBusyError);
    });
  });

  it("propagates inherited read settlement contention to the complete owner without waiting or replay", async () => {
    const held = barrier(),
      release = barrier();
    let holderDrained: Promise<PromiseSettledResult<void>[]> | undefined;
    let calls = 0;
    const operation = b.db.transaction((tx) =>
      withExternalReadAttempt({
        db: tx,
        key,
        run: async () => {
          calls++;
          holderDrained = Promise.allSettled([
            a.db.transaction(async (holder) => {
              await lockExternalCauseMutation(holder, key.accountId);
              held.release();
              await release.wait;
            }),
          ]);
          await held.wait;
          throw unavailable;
        },
      }),
    );
    const drained = Promise.allSettled([operation]);
    try {
      await expect(operation).rejects.toBeInstanceOf(ExternalCauseBusyError);
      expect(calls).toBe(1);
      expect(await seed.db.select().from(causes).where(externalCauseKeyPredicate(key))).toEqual([]);
    } finally {
      release.release();
      await holderDrained;
      await drained;
    }
    await expect(
      b.db.transaction((tx) =>
        withExternalReadAttempt({
          db: tx,
          key,
          run: () => {
            calls++;
            return Promise.reject(unavailable);
          },
        }),
      ),
    ).rejects.toBe(unavailable);
    // This failed owner's caller rolls its cause write back as well.
    expect(await seed.db.select().from(causes).where(externalCauseKeyPredicate(key))).toEqual([]);
    expect(calls).toBe(2);
  });

  it.each([
    ["success", "retry"],
    ["success", "recovery"],
    ["failure", "recovery"],
  ] as const)("settles post-I/O %s once through %s without replay", async (outcome, mode) => {
    const healthy = await externalCauseGate(seed.db, key);
    await fail(seed, healthy);
    const held = barrier(),
      release = barrier();
    let holderDrained: Promise<PromiseSettledResult<void>[]> | undefined;
    let calls = 0;
    let rollbacks = 0;
    const trace = instrumentPostgresPool(b.db.$client, {
      observe: (event) => {
        if (
          calls &&
          event.type === "query-end" &&
          event.query?.sql.trim().toLowerCase() === "rollback"
        ) {
          rollbacks++;
          if (mode === "retry") release.release();
        }
      },
    });
    trace.start();
    const contention = useFakeContentionClock();
    const operation = withExternalAttempt({
      db: b.db,
      key,
      now: clock,
      run: async () => {
        calls++;
        holderDrained = Promise.allSettled([
          a.db.transaction(async (tx) => {
            await lockExternalCauseMutation(tx, key.accountId);
            held.release();
            await release.wait;
          }),
        ]);
        await held.wait;
        return outcome === "success"
          ? Promise.resolve("provider accepted")
          : Promise.reject(unavailable);
      },
    });
    const drained = Promise.allSettled([operation]);
    try {
      if (mode === "recovery")
        expect(await env.waitUntilBlocked(b, { operation })).toContain(a.pid);
      else expect(await operation).toBe("provider accepted");
      expect(calls).toBe(1);
      expect(rollbacks).toBe(mode === "retry" ? 1 : SHARED_POLICY_ATTEMPTS);
    } finally {
      contention.restore();
      release.release();
      await holderDrained;
      await drained;
      trace.restore();
    }
    if (outcome === "success") {
      expect(await operation).toBe("provider accepted");
      expect((await current()).firstFailedAt).toBeNull();
    } else {
      await expect(operation).rejects.toBe(unavailable);
      expect((await current()).failureCount).toBe(2);
    }
    expect(calls).toBe(1);
  });

  it("recovers multi-account OAuth invalidation after credential commit and exhausted contention", async () => {
    const f = await seedProjectFixture(seed);
    const other = await seedProjectFixture(seed);
    const accountIds = [f.accountId, other.accountId].sort();
    const linkId = randomUUID();
    await seed.db.insert(credentialAccounts).values({
      id: linkId,
      userId: f.userId,
      accountId: "provider-user",
      providerId: "github",
      scope: "repo",
    });
    await seed.db.insert(members).values(
      accountIds.map((accountId) => ({
        id: randomUUID(),
        userId: f.userId,
        organizationId: accountId,
        role: "owner",
        createdAt: clock,
      })),
    );
    const admissions: ExternalAdmission[] = [];
    for (const accountId of accountIds) {
      const operation = {
        ...key,
        accountId,
        scopeKey: `oauth:${accountId}`,
        credentialKey: `user:${linkId}`,
      };
      const admission = await externalCauseGate(seed.db, operation);
      await recordExternalFailure(seed.db, externalFailureReport(admission, denied), {
        now: clock,
      });
      admissions.push(admission);
    }
    // The replacement credential metadata is committed before the postcommit hook runs.
    await seed.db
      .update(credentialAccounts)
      .set({ scope: "repo read:org" })
      .where(eq(credentialAccounts.id, linkId));
    const held = barrier(),
      release = barrier();
    const holder = a.db.transaction(async (tx) => {
      await lockExternalCauseMutation(tx, must(accountIds[1], "later account"));
      held.release();
      await release.wait;
    });
    const holderDrained = Promise.allSettled([holder]);
    await held.wait;
    let completed = false;
    const invalidation = runWithForgeOAuthContext(async () => {
      recordForgeOAuthExchange("github", "repo read:org", "github-client");
      expect(forgeOAuthCredentialWritten()).toBe(false);
      await forgeAccountCommitted(b.db, { userId: f.userId, providerId: "github" });
      completed = forgeOAuthCredentialWritten();
    });
    const drained = Promise.allSettled([invalidation]);
    try {
      expect(await env.waitUntilBlocked(b, { operation: invalidation })).toContain(a.pid);
      expect(completed).toBe(false);
      const rows = await seed.db
        .select()
        .from(epochs)
        .where(eq(epochs.credentialKey, `user:${linkId}`));
      expect(rows.map((row) => row.epoch)).toEqual([0, 0]);
      expect(
        (
          await seed.db
            .select()
            .from(causes)
            .where(eq(causes.credentialKey, `user:${linkId}`))
        ).every((row) => row.blockedAt !== null),
      ).toBe(true);
    } finally {
      release.release();
      await holderDrained;
      await drained;
    }
    await invalidation;
    expect(completed).toBe(true);
    expect(
      (
        await seed.db
          .select()
          .from(epochs)
          .where(eq(epochs.credentialKey, `user:${linkId}`))
      ).map((row) => row.epoch),
    ).toEqual([1, 1]);
    for (const admission of admissions) {
      expect(
        await recordExternalFailure(seed.db, externalFailureReport(admission, denied)),
      ).toBeNull();
    }
    const reset = await seed.db
      .select()
      .from(causes)
      .where(eq(causes.credentialKey, `user:${linkId}`));
    expect(
      reset.every(
        (row) => row.episode === 1 && row.blockedAt === null && row.firstFailedAt === null,
      ),
    ).toBe(true);
  });

  it("released Canvas multi-cause settlement recovers behind a multi-operation reset without replay", async () => {
    const f = await seedProjectFixture(seed);
    const installationId = randomUUID(),
      scopeId = randomUUID(),
      bindingId = randomUUID(),
      workId = randomUUID();
    await seed.db.insert(accountIntegrations).values({
      id: installationId,
      accountId: f.accountId,
      provider: "slack",
      displayName: "Canvas fixture",
    });
    await seed.db
      .insert(providerScopes)
      .values({ id: scopeId, accountId: f.accountId, provider: "slack", externalScopeId: "TEAM" });
    await seed.db.insert(documentBindings).values({
      id: bindingId,
      accountId: f.accountId,
      projectId: f.projectId,
      accountIntegrationId: installationId,
      providerScopeId: scopeId,
      state: "provisioning",
      creationProvenance: "test",
    });
    await seed.db.insert(documentBindingWork).values({
      id: workId,
      bindingId,
      projectId: f.projectId,
      workKind: "push",
      leaseToken: "live-pass",
      leaseExpiresAt: new Date(Date.now() + 60000),
    });
    const admissions: ExternalAdmission[] = [];
    for (const operation of ["canvases.sections.lookup", "canvases.edit"]) {
      const scoped: ExternalCauseKey = {
        accountId: f.accountId,
        system: "slack",
        scopeKey: `integration:${installationId}`,
        credentialKey: `slack:${installationId}`,
        workKind: `slack_canvas_sync:${operation}`,
      };
      const admission = await externalCauseGate(seed.db, scoped);
      await recordExternalFailure(seed.db, externalFailureReport(admission, denied));
      admissions.push(await externalCauseGate(seed.db, scoped));
    }
    expect((await seed.db.select().from(links).where(eq(links.workId, workId))).length).toBe(2);
    await seed.db
      .update(documentBindingWork)
      .set({ leaseToken: null, leaseExpiresAt: null })
      .where(eq(documentBindingWork.id, workId));
    const held = barrier(),
      release = barrier();
    const reset = a.db.transaction(async (tx) => {
      for (const admission of [...admissions].reverse())
        await clearExternalFailureCause(tx, admission);
      held.release();
      await release.wait;
    });
    const holderDrained = Promise.allSettled([reset]);
    await held.wait;
    const settlement = settleReleasedSlackBlock(b.db, workId);
    const drained = Promise.allSettled([settlement]);
    try {
      expect(await env.waitUntilBlocked(b, { operation: settlement })).toContain(a.pid);
    } finally {
      release.release();
      await holderDrained;
      await drained;
    }
    await settlement;
    expect(
      (
        await seed.db.select().from(documentBindingWork).where(eq(documentBindingWork.id, workId))
      )[0]?.lastErrorCode,
    ).toBeNull();
    expect(await seed.db.select().from(links).where(eq(links.workId, workId))).toEqual([]);
  });

  it("admin grouped Retry exhausts busy atomically and succeeds from a fresh request", async () => {
    const f = await seedProjectFixture(seed);
    await seed.db.insert(members).values({
      id: randomUUID(),
      userId: f.userId,
      organizationId: f.accountId,
      role: "owner",
      createdAt: clock,
    });
    for (const scope of ["A", "B"]) {
      const admission = await externalCauseGate(
        seed.db,
        { ...key, accountId: f.accountId, scopeKey: `admin:${scope}` },
        { projectId: f.projectId },
      );
      await recordExternalFailure(seed.db, externalFailureReport(admission, denied));
    }
    const caller = externalFailureRouter.createCaller({
      db: b.db,
      session: {
        session: {
          id: "test",
          userId: f.userId,
          token: "test",
          createdAt: clock,
          updatedAt: clock,
          expiresAt: new Date(Date.now() + 86400000),
          activeOrganizationId: f.accountId,
        },
        user: {
          id: f.userId,
          name: "admin",
          email: "admin@example.com",
          emailVerified: true,
          image: null,
          createdAt: clock,
          updatedAt: clock,
        },
      },
    });
    const noticeKey = `externalFailureBlocked:${f.accountId}:email:project:${f.projectId}`;
    const held = barrier(),
      release = barrier();
    const holder = a.db.transaction(async (tx) => {
      await lockExternalCauseMutation(tx, f.accountId);
      held.release();
      await release.wait;
    });
    const holderDrained = Promise.allSettled([holder]);
    await held.wait;
    try {
      await expect(caller.retry({ noticeKey })).rejects.toMatchObject({
        message: "External cause busy, try again",
      });
      const rows = await seed.db.select().from(causes).where(eq(causes.accountId, f.accountId));
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.episode === 0 && row.blockedAt !== null)).toBe(true);
    } finally {
      release.release();
      await holderDrained;
    }
    expect(await caller.retry({ noticeKey })).toEqual({ ok: true });
    expect(
      (await seed.db.select().from(causes).where(eq(causes.accountId, f.accountId))).every(
        (row) => row.episode === 1 && row.blockedAt === null,
      ),
    ).toBe(true);
  });

  it("the shared counter includes PG controls and zero-row writes under the exact key/lease tag", async () => {
    const pool = env.pool(1);
    const counter = createSqlStatementCounter();
    const trace = instrumentPostgresPool(pool, { observe: counter.observe });
    const tag = { key: JSON.stringify(key), lease: "counter/lease:1" };
    try {
      trace.start();
      await counter.run(tag, async () => {
        const client = await pool.connect();
        try {
          for (const statement of [
            "BEGIN",
            "SELECT 1",
            "SAVEPOINT counter_probe",
            "UPDATE accounts SET slug = slug WHERE false",
            "DELETE FROM accounts WHERE false",
            "RELEASE SAVEPOINT counter_probe",
            "COMMIT",
          ])
            await client.query(statement);
        } finally {
          client.release();
        }
      });
      expect(counter.counts(tag)).toEqual({
        statements: 7,
        transactions: 1,
        commits: 1,
        rollbacks: 0,
        savepoints: 1,
        releases: 1,
        reads: 1,
        writes: 2,
        locks: 0,
      });
      expect(
        counter.queries
          .filter((query) => /^(UPDATE|DELETE)/.test(query.sql))
          .map((query) => query.rowCount),
      ).toEqual([0, 0]);
      expect(counter.counts({ ...tag, lease: "counter/lease:2" }).statements).toBe(0);
    } finally {
      trace.restore();
    }
  });

  it("concurrent same-key admissions and failures retain one row and earliest persisted clock", async () => {
    const [left, right] = await Promise.all([
      externalCauseGate(a.db, key),
      externalCauseGate(b.db, key),
    ]);
    expect(left.causeId).toBeNull();
    expect(right.causeId).toBeNull();
    expect(left).toMatchObject({ credentialEpoch: 0, episode: 0, failureRevision: 0 });
    expect(right).toMatchObject({ credentialEpoch: 0, episode: 0, failureRevision: 0 });
    expect(await seed.db.select().from(causes).where(eq(causes.scopeKey, key.scopeKey))).toEqual(
      [],
    );
    const early = new Date(clock.getTime() - 2000);
    await ordered(
      (tx) =>
        recordExternalFailure(tx, externalFailureReport(left, unavailable), {
          now: clock,
          firstFailedAt: new Date(clock.getTime() - 1000),
        }),
      () => fail(b, right, unavailable, early),
    );
    expect(await current()).toMatchObject({
      firstFailedAt: early,
      failureCount: 2,
      failureRevision: 2,
      blockedAt: null,
    });
  });

  it.each(["block-first", "producer-first"] as const)(
    "an uncommitted producer vs cause-first block suppresses claim/demand, then settles (%s)",
    async (order) => {
      const admitted = await externalCauseGate(seed.db, key, { now: clock });
      const id = randomUUID();
      const entered = barrier();
      const release = barrier();
      const producer = (tx: Parameters<Parameters<typeof a.db.transaction>[0]>[0]) =>
        tx.insert(owners).values({ id, causeId: null, scopeKey: key.scopeKey, status: "ready" });
      const held = a.db.transaction(async (tx) => {
        if (order === "block-first")
          await recordExternalFailure(tx, externalFailureReport(admitted, denied), { now: clock });
        else await producer(tx);
        entered.release();
        await release.wait;
      });
      const drained = Promise.allSettled([held]);
      await Promise.race([entered.wait, held]);
      try {
        if (order === "block-first") {
          await b.db.transaction(async (tx) => {
            await producer(tx);
            const snapshot = await externalCauseGate(tx, key, {
              now: clock,
              owner: { workKind: "test_external_owners", workId: id },
            });
            expect(snapshot).toMatchObject({ causeId: null, blocked: false });
          });
        } else await fail(b, admitted, denied);
      } finally {
        release.release();
        await drained;
      }
      await held;
      const runnable = and(
        eq(owners.id, id),
        eq(owners.status, "ready"),
        sql`NOT ${externalCauseBlockedSql(key, clock)}`,
        sql`NOT ${externalBlockedWorkSql("test_external_owners", sql`${owners.id}`)}`,
      );
      expect(await b.db.select().from(owners).where(runnable)).toEqual([]);
      const demand = await b.db.execute<{ demand: boolean }>(sql`
        SELECT EXISTS(SELECT 1 FROM ${owners} WHERE ${runnable}) AS demand`);
      expect(demand.rows).toEqual([{ demand: false }]);
      expect(await seed.db.select().from(links).where(eq(links.workId, id))).toEqual([]);
      const blocked = await current();
      await seed.db.transaction((tx) =>
        must(EXTERNAL_WORK_KINDS.email_delivery, "email registry").settleOutstanding(tx, blocked),
      );
      expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]).toMatchObject({
        status: "blocked",
      });
      expect(await seed.db.select().from(links).where(eq(links.workId, id))).toHaveLength(1);
      expect(wake).not.toHaveBeenCalled();
    },
  );

  it("the full-key predicate suppresses an exhausted cause with NULL blocked_at before materialization", async () => {
    const admitted = await externalCauseGate(seed.db, key, { now: clock });
    const id = await owner(admitted);
    const first = new Date(clock.getTime() - 86400000 - 1);
    await recordExternalFailure(seed.db, externalFailureReport(admitted, unavailable), {
      now: first,
    });
    expect((await current()).blockedAt).toBeNull();
    const rows = await seed.db
      .select()
      .from(owners)
      .where(and(eq(owners.id, id), sql`NOT ${externalCauseBlockedSql(key, clock)}`));
    expect(rows).toEqual([]);
    expect((await current()).blockedAt).toBeNull();
    expect(await externalCauseGate(seed.db, key, { now: clock })).toMatchObject({ blocked: true });
    expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]?.status).toBe(
      "blocked",
    );
    expect(wake).not.toHaveBeenCalled();
  });

  it("Retry fences an in-flight stale failure at the same millisecond", async () => {
    const old = await externalCauseGate(seed.db, key, { now: clock });
    await fail(seed, old);
    const persisted = await current();
    const result = await ordered(
      (tx) =>
        clearExternalFailureCauses(
          tx,
          { accountId: key.accountId, causeId: persisted.id },
          "retry",
        ),
      () => fail(b, old, denied),
    );
    expect(result).toBeNull();
    expect(await current()).toMatchObject({
      episode: old.episode + 1,
      firstFailedAt: null,
      blockedAt: null,
      failureCount: 0,
    });
  });

  it.each([unavailable, denied])(
    "stale success cannot erase a newer failure/block at equal milliseconds (%j)",
    async (error) => {
      const initial = await externalCauseGate(seed.db, key, { now: clock });
      await fail(seed, initial);
      const stale = await externalCauseGate(seed.db, key, { now: clock });
      const cleared = await ordered(
        (tx) => recordExternalFailure(tx, externalFailureReport(stale, error), { now: clock }),
        () => clearExternalFailureCause(b.db, stale, clock),
      );
      expect(cleared).toEqual({ outcome: "stale" });
      expect(await current()).toMatchObject({
        firstFailedAt: clock,
        failureCount: 2,
        failureRevision: 2,
        blockedAt: error === denied ? clock : null,
      });
    },
  );

  it("rotation between fast admission and first failure creates no cause", async () => {
    const stale = await externalCauseGate(seed.db, key, { now: clock });
    const result = await ordered(
      async (tx) => {
        await bumpCredentialEpoch(tx, must(key.accountId, "account scope"), key.credentialKey);
        await clearExternalFailureCauses(
          tx,
          { accountId: key.accountId, credentialKey: key.credentialKey },
          "rotation",
        );
      },
      () => fail(b, stale, denied),
    );
    expect(result).toBeNull();
    expect(await seed.db.select().from(causes).where(eq(causes.scopeKey, key.scopeKey))).toEqual(
      [],
    );
    expect(await externalCauseGate(seed.db, key)).toMatchObject({
      blocked: false,
      credentialEpoch: stale.credentialEpoch + 1,
    });
  });

  it("settles a dead claimant with expired claim on a blocked cause while runtime sleeps", async () => {
    const admitted = await externalCauseGate(seed.db, key);
    const id = await owner(admitted, "claimed");
    await seed.db
      .update(owners)
      .set({ claimUntil: new Date(clock.getTime() - 1) })
      .where(eq(owners.id, id));
    await fail(a, admitted, denied);
    expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]).toMatchObject({
      status: "blocked",
      claimUntil: null,
    });
    expect(await seed.db.select().from(links).where(eq(links.workId, id))).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(["rotation", "block"] as const)(
    "%s skips a locked owner prefix while owner completion waits for epoch/cause (no deadlock)",
    async (mode) => {
      const admitted = await externalCauseGate(seed.db, key);
      const id = await owner(admitted, mode === "rotation" ? "blocked" : "claimed");
      if (mode === "rotation") await fail(seed, admitted, denied);
      const ownerLocked = barrier();
      const settle = barrier();
      const completed = recovering(a, key.accountId).transaction(async (tx) => {
        await tx.select().from(owners).where(eq(owners.id, id)).for("update");
        ownerLocked.release();
        await settle.wait;
        await recordExternalFailure(tx, externalFailureReport(admitted, unavailable), {
          now: clock,
        });
        await tx
          .update(owners)
          .set({ status: "completed", claimUntil: null })
          .where(eq(owners.id, id));
      });
      const drained = Promise.allSettled([completed]);
      await ownerLocked.wait;
      try {
        await b.db.transaction(async (tx) => {
          if (mode === "rotation") {
            await bumpCredentialEpoch(tx, must(key.accountId, "account scope"), key.credentialKey);
            await clearExternalFailureCauses(
              tx,
              { accountId: key.accountId, credentialKey: key.credentialKey },
              "rotation",
            );
          } else
            await recordExternalFailure(tx, externalFailureReport(admitted, denied), {
              now: clock,
            });
          settle.release();
          expect(await env.waitUntilBlocked(a, { operation: completed })).toContain(b.pid);
        });
      } finally {
        settle.release();
        await drained;
      }
      await completed;
      const pending = await seed.db.select().from(links).where(eq(links.workId, id));
      expect(pending).toHaveLength(1);
      if (mode === "rotation") {
        expect(pending[0]?.unblockPendingAt).toBeInstanceOf(Date);
        const sweep = createExternalFailureUnblockSweepJob(seed.db);
        await sweep.run(must(pending[0], "pending unblock"));
        expect(await seed.db.select().from(links).where(eq(links.workId, id))).toEqual([]);
      }
      expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]?.status).toBe(
        "completed",
      );
    },
  );

  it("a sweep snapshot cannot revive work across a superseding reset and reblock", async () => {
    const admitted = await externalCauseGate(seed.db, key);
    const id = await owner(admitted, "blocked");
    await fail(seed, admitted, denied);
    const ownerLocked = barrier();
    const release = barrier();
    const held = a.db.transaction(async (tx) => {
      await tx.select().from(owners).where(eq(owners.id, id)).for("update");
      ownerLocked.release();
      await release.wait;
    });
    const drained = Promise.allSettled([held]);
    await ownerLocked.wait;
    let snapshot: BlockedExternalWork;
    try {
      await reset(b);
      const sweep = createExternalFailureUnblockSweepJob(seed.db);
      [snapshot] = (await sweep.claim(seed.db, { limit: 100 })) as [BlockedExternalWork];
      expect(snapshot).toBeDefined();
      await reset(b);
      const fresh = await externalCauseGate(b.db, key);
      await fail(b, fresh, denied);
    } finally {
      release.release();
      await drained;
    }
    await held;
    await createExternalFailureUnblockSweepJob(seed.db).run(must(snapshot, "sweep snapshot"));
    expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]?.status).toBe(
      "blocked",
    );
    expect((await seed.db.select().from(links).where(eq(links.workId, id)))[0]).toMatchObject({
      unblockPendingAt: null,
      unblockEpisode: null,
    });
    expect((await current()).blockedAt).not.toBeNull();
  });
  it("a sweep holding the owner rechecks a concurrently superseding block under the epoch lock", async () => {
    const admitted = await externalCauseGate(seed.db, key);
    const id = await owner(admitted, "blocked");
    await fail(seed, admitted, denied);
    const locked = barrier();
    const release = barrier();
    const holding = a.db.transaction(async (tx) => {
      await tx.select().from(owners).where(eq(owners.id, id)).for("update");
      locked.release();
      await release.wait;
    });
    const drainedHolder = Promise.allSettled([holding]);
    await locked.wait;
    let pending: BlockedExternalWork;
    try {
      await reset(b);
      [pending] = (await seed.db.select().from(links).where(eq(links.workId, id))) as [
        BlockedExternalWork,
      ];
    } finally {
      release.release();
      await drainedHolder;
    }
    await holding;
    const fresh = await externalCauseGate(seed.db, key);
    let running: Promise<DueWorkOutcome> | undefined;
    let drained: Promise<PromiseSettledResult<DueWorkOutcome>[]> | undefined;
    try {
      await b.db.transaction(async (tx) => {
        await lockExternalCauseMutation(tx, key.accountId);
        await tx
          .select()
          .from(epochs)
          .where(
            and(
              eq(epochs.accountId, must(key.accountId, "account scope")),
              eq(epochs.credentialKey, key.credentialKey),
            ),
          )
          .for("update");
        running = createExternalFailureUnblockSweepJob(a.db).run(must(pending, "pending link"));
        drained = Promise.allSettled([running]);
        expect(await env.waitUntilBlocked(a, { operation: running })).toContain(b.pid);
        await recordExternalFailure(tx, externalFailureReport(fresh, denied), { now: clock });
      });
    } finally {
      await drained;
    }
    await running;
    expect((await seed.db.select().from(owners).where(eq(owners.id, id)))[0]?.status).toBe(
      "blocked",
    );
    expect((await seed.db.select().from(links).where(eq(links.workId, id)))[0]).toMatchObject({
      unblockPendingAt: null,
      unblockEpisode: null,
    });
    expect(wake).not.toHaveBeenCalled();
  });
});

async function seedUrlRemote(
  session: PostgresSession,
  owner: { accountId: string; projectId: string },
  url: string,
  forgeRepoId: string | null = null,
) {
  const [remote] = await session.db
    .insert(projectGitRemotes)
    .values({
      ...owner,
      id: randomUUID(),
      ...repositoryCoordinates(url),
      defaultBranch: "main",
      name: "origin",
      forgeRepoId,
      state: forgeRepoId === null ? "quarantined" : "attached",
      isDefault: forgeRepoId !== null,
    })
    .returning();
  return must(remote, "URL provenance row");
}

async function seedPatIdentity(
  session: PostgresSession,
  remote: typeof projectGitRemotes.$inferSelect,
  plaintext: string,
) {
  const integrationId = await seedTestGitPat(session.db, {
    accountId: remote.accountId,
    gitProvider: remote.gitProvider,
    origin: remote.origin,
    projectIds: [remote.projectId],
    repositories: [{ ...remote, forgeRepoId: remote.forgeRepoId ?? "7" }],
    plaintext,
  });
  const identity = {
    accountId: remote.accountId,
    scope: "account" as const,
    scopeId: integrationId,
    name: SECRET_NAMES.gitPatToken,
  };
  const secret = must(
    (await session.db.select().from(secrets).where(eq(secrets.scopeId, integrationId)))[0],
    "fixture PAT",
  );
  return { identity, secret };
}

describePostgres("repository repair provenance and serialization", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let repairSession: PostgresSession;
  let failureSession: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "repository_repair", schema: { kind: "app" } });
    seed = await env.session("repair seed");
    repairSession = await env.session("repair commit");
    failureSession = await env.session("concurrent failure or rotation");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  async function fixture() {
    const f = await seedProjectFixture(seed);
    const repoUrl = `https://github.com/repair/${f.projectId}`;
    const remote = await seedUrlRemote(seed, f, repoUrl);
    const { identity, secret } = await seedPatIdentity(seed, remote, "repair-initial");
    const key: ExternalCauseKey = {
      accountId: f.accountId,
      system: "github",
      credentialKey: `pat:${secret.id}`,
      scopeKey: repositoryScopeKey({ provider: "github", repoUrl }),
      workKind: "forge_repository_id_repair:probe",
    };
    const scopes = {
      accountId: f.accountId,
      credentialKey: key.credentialKey,
      urlScopeKey: key.scopeKey,
      repositoryScopeKey: repositoryScopeKey({ provider: "github", repoUrl, repoId: "7" }),
    };
    return {
      ...f,
      remote,
      key,
      scopes,
      identity,
      repoUrl,
      admission: await externalCauseGate(seed.db, key),
      rotation: {
        ...identity,
        ...(await sealTestSecret(
          seed.db,
          f.accountId,
          "repair-rotated",
          gitTokenBinding(remote.origin),
        )),
      },
    };
  }
  type RepairFixture = Awaited<ReturnType<typeof fixture>>;
  type Tx = Parameters<Parameters<typeof repairSession.db.transaction>[0]>[0];
  // Exercise the production folded authorization and fenced promotion inside the business project transaction.
  async function commitRepair(tx: Tx, f: RepairFixture) {
    await tx.execute(sql`SELECT id FROM account_integrations
      WHERE account_id = ${f.accountId} AND id = ${f.rotation.scopeId} FOR SHARE`);
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, f.projectId))
      .for("no key update");
    const observation = {
      forgeRepoId: projectGitRemotes.forgeRepoId,
      repairWork: repositoryRepairWorkSql(f.scopes),
      repairAuthorized: repositoryRepairAuthorizedSql(f.admission),
    };
    const [updated] = await tx
      .update(projectGitRemotes)
      .set({ forgeRepoId: "7", state: "attached" })
      .where(
        and(eq(projectGitRemotes.id, f.remote.id), sql`${projectGitRemotes.forgeRepoId} IS NULL`),
      )
      .returning(observation);
    const current =
      updated ??
      (
        await tx
          .select(observation)
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.id, f.remote.id))
      )[0];
    if (current?.forgeRepoId !== "7" || !current.repairAuthorized)
      throw new ExternalAdmissionSupersededError("key");
    if (
      current.repairWork &&
      !(await promoteRepositoryUrlCauses(tx, { ...f.scopes, admission: f.admission }))
    )
      throw new ExternalAdmissionSupersededError("key");
  }
  async function projectId(f: RepairFixture) {
    return (
      await seed.db.select().from(projectGitRemotes).where(eq(projectGitRemotes.id, f.remote.id))
    )[0]?.forgeRepoId;
  }
  async function scopedRows(f: RepairFixture) {
    return seed.db
      .select()
      .from(causes)
      .where(and(eq(causes.accountId, f.accountId), eq(causes.credentialKey, f.key.credentialKey)));
  }

  it.each(["failure", "reset", "rotation"] as const)(
    "rejects a stale absent repair after %s before commit",
    async (change) => {
      const f = await fixture();
      const entered = barrier(),
        release = barrier();
      const holder = failureSession.db.transaction(async (tx) => {
        if (change === "rotation")
          await replaceVerifiedPatSlot(tx, f.accountId, f.rotation.scopeId, f.rotation);
        else {
          await recordExternalFailure(tx, externalFailureReport(f.admission, unavailable), {
            now: clock,
          });
          if (change === "reset")
            await clearExternalFailureCauses(
              tx,
              { accountId: f.accountId, credentialKey: f.key.credentialKey },
              "retry",
            );
        }
        entered.release();
        await release.wait;
      });
      const held = Promise.allSettled([holder]);
      await Promise.race([entered.wait, holder]);
      const repair = recovering(repairSession, f.accountId).transaction((tx) =>
        commitRepair(tx, f),
      );
      const drained = Promise.allSettled([repair]);
      try {
        expect(await env.waitUntilBlocked(repairSession, { operation: repair })).toContain(
          failureSession.pid,
        );
      } finally {
        release.release();
        await held;
      }
      await holder;
      await expect(repair).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
      await drained;
      expect(await projectId(f)).toBeNull();
      if (change === "failure") expect((await scopedRows(f))[0]?.firstFailedAt).toEqual(clock);
      const fresh = { ...f, admission: await externalCauseGate(seed.db, f.key) };
      await repairSession.db.transaction((tx) => commitRepair(tx, fresh));
      expect(await projectId(f)).toBe("7");
    },
  );

  it.each(["failure-first", "repair-first"] as const)(
    "never strands the first late URL failure (%s)",
    async (order) => {
      const f = await fixture();
      const operation = await externalCauseGate(seed.db, {
        ...f.key,
        workKind: "forge_review_request:request_reviewers",
      });
      const entered = barrier(),
        release = barrier();
      const holderSession = order === "repair-first" ? repairSession : failureSession;
      const contenderSession = order === "repair-first" ? failureSession : repairSession;
      const fail = (tx: Tx) =>
        recordExternalFailure(tx, externalFailureReport(operation, denied), {
          now: clock,
          owner: { workKind: "repair_test", workId: f.projectId },
        });
      const holder = holderSession.db.transaction(async (tx) => {
        if (order === "repair-first") await commitRepair(tx, f);
        else await fail(tx);
        entered.release();
        await release.wait;
      });
      const held = Promise.allSettled([holder]);
      await Promise.race([entered.wait, holder]);
      const contender = contenderSession.db.transaction(async (tx) => {
        if (order === "repair-first") await fail(tx);
        else await commitRepair(tx, f);
      });
      const drained = Promise.allSettled([contender]);
      try {
        expect(await env.waitUntilBlocked(contenderSession, { operation: contender })).toContain(
          holderSession.pid,
        );
      } finally {
        release.release();
        await Promise.all([held, drained]);
      }
      await holder;
      await contender;
      expect(await projectId(f)).toBe("7");
      const rows = await scopedRows(f);
      const failed = must(
        rows.find((row) => row.firstFailedAt !== null),
        "promoted failure",
      );
      expect(failed).toMatchObject({
        scopeKey: f.scopes.repositoryScopeKey,
        firstFailedAt: clock,
        blockedAt: clock,
      });
      expect(rows.filter((row) => row.scopeKey === f.key.scopeKey && row.firstFailedAt)).toEqual(
        [],
      );
      expect(
        (await seed.db.select().from(links).where(eq(links.workId, f.projectId)))[0]?.causeId,
      ).toBe(failed.id);
    },
  );

  it("holds project authority across authorization and promotion", async () => {
    const f = await fixture();
    const unrelated = await externalCauseGate(seed.db, {
      ...f.key,
      workKind: "forge_review_request:request_reviewers",
    });
    await recordExternalFailure(seed.db, externalFailureReport(unrelated, unavailable), {
      now: clock,
    });
    const entered = barrier(),
      release = barrier();
    const repair = recovering(repairSession, f.accountId).transaction(async (tx) => {
      await lockExternalCauseMutation(tx, f.accountId);
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, f.projectId))
        .for("no key update");
      expect(
        (
          await tx
            .select({ authorized: repositoryRepairAuthorizedSql(f.admission) })
            .from(projects)
            .where(eq(projects.id, f.projectId))
        )[0]?.authorized,
      ).toBe(true);
      await tx
        .update(projectGitRemotes)
        .set({ forgeRepoId: "7", state: "attached" })
        .where(eq(projectGitRemotes.id, f.remote.id));
      entered.release();
      await release.wait;
      expect(await promoteRepositoryUrlCauses(tx, { ...f.scopes, admission: f.admission })).toBe(
        true,
      );
    });
    const held = Promise.allSettled([repair]);
    await Promise.race([entered.wait, repair]);
    const failure = recovering(failureSession, f.accountId).transaction((tx) =>
      recordExternalFailure(tx, externalFailureReport(f.admission, unavailable), { now: clock }),
    );
    const drained = Promise.allSettled([failure]);
    try {
      expect(await env.waitUntilBlocked(failureSession, { operation: failure })).toContain(
        repairSession.pid,
      );
    } finally {
      release.release();
      await Promise.all([held, drained]);
    }
    await repair;
    await failure;
    expect(await projectId(f)).toBe("7");
    expect(
      (await scopedRows(f))
        .filter((row) => row.firstFailedAt)
        .every((row) => row.scopeKey === f.scopes.repositoryScopeKey),
    ).toBe(true);
  });

  it("a tombstone Retry during a healthy repair leaves the committed identity unblocked", async () => {
    const f = await fixture();
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, unavailable), {
      now: clock,
    });
    await clearExternalFailureCauses(
      seed.db,
      { accountId: f.accountId, credentialKey: f.key.credentialKey },
      "retry",
    );
    f.admission = await externalCauseGate(seed.db, f.key);
    const entered = barrier(),
      release = barrier();
    const repair = recovering(repairSession, f.accountId).transaction(async (tx) => {
      await commitRepair(tx, f);
      entered.release();
      await release.wait;
    });
    const held = Promise.allSettled([repair]);
    await Promise.race([entered.wait, repair]);
    try {
      await clearExternalFailureCauses(
        failureSession.db,
        { accountId: f.accountId, credentialKey: f.key.credentialKey },
        "retry",
      );
    } finally {
      release.release();
      await held;
    }
    await repair;
    expect(await projectId(f)).toBe("7");
    expect(
      (await scopedRows(f)).every((row) => row.firstFailedAt === null && row.blockedAt === null),
    ).toBe(true);
    expect(await seed.db.select().from(links).where(eq(links.workId, f.projectId))).toEqual([]);
  });

  it("PAT rotation waits behind a healthy repair without deadlocking", async () => {
    const f = await fixture();
    const entered = barrier(),
      release = barrier();
    const repair = recovering(repairSession, f.accountId).transaction(async (tx) => {
      await commitRepair(tx, f);
      entered.release();
      await release.wait;
    });
    const held = Promise.allSettled([repair]);
    await Promise.race([entered.wait, repair]);
    const rotation = failureSession.db.transaction((tx) =>
      replaceVerifiedPatSlot(tx, f.accountId, f.rotation.scopeId, f.rotation),
    );
    const drained = Promise.allSettled([rotation]);
    try {
      expect(await env.waitUntilBlocked(failureSession, { operation: rotation })).toContain(
        repairSession.pid,
      );
    } finally {
      release.release();
      await Promise.all([held, drained]);
    }
    await repair;
    await rotation;
    expect(await projectId(f)).toBe("7");
    expect(await scopedRows(f)).toEqual([]);
  });

  it.each(["repair", "generation", "two-identities"] as const)(
    "refreshes an ambiguous witness after waiting for project locks (%s)",
    async (change) => {
      const f = await fixture();
      const otherId = randomUUID();
      await seed.db
        .insert(projects)
        .values({ id: otherId, slug: randomUUID(), accountId: f.accountId });
      const other = await seedUrlRemote(
        seed,
        { accountId: f.accountId, projectId: otherId },
        f.repoUrl,
      );
      const admission = await externalCauseGate(seed.db, {
        ...f.key,
        workKind: "forge_review_request:request_reviewers",
      });
      expect(admission.repositoryScope).toBeUndefined();
      expect(admission.repositoryWitness).toHaveLength(2);
      const entered = barrier(),
        release = barrier();
      const repair = recovering(repairSession, f.accountId).transaction(async (tx) => {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, f.projectId))
          .for("no key update");
        if (change === "generation") {
          await tx
            .update(projectGitRemotes)
            .set({ forgeRepoId: "7", state: "attached", forgeAutomationEpoch: randomUUID() })
            .where(eq(projectGitRemotes.id, f.remote.id));
        } else {
          await commitRepair(tx, f);
          if (change === "two-identities")
            await tx
              .update(projectGitRemotes)
              .set({ forgeRepoId: "8", state: "attached" })
              .where(eq(projectGitRemotes.id, other.id));
        }
        entered.release();
        await release.wait;
      });
      const held = Promise.allSettled([repair]);
      await Promise.race([entered.wait, repair]);
      const failure = recordExternalFailure(
        failureSession.db,
        externalFailureReport(admission, denied),
        { now: clock },
      );
      const drained = Promise.allSettled([failure]);
      try {
        expect(await env.waitUntilBlocked(failureSession, { operation: failure })).toContain(
          repairSession.pid,
        );
      } finally {
        release.release();
        await Promise.all([held, drained]);
      }
      await repair;
      if (change === "repair") {
        expect(await failure).toMatchObject({
          scopeKey: f.scopes.repositoryScopeKey,
          firstFailedAt: clock,
          blockedAt: clock,
          failureCount: 1,
        });
        expect(await scopedRows(f)).toHaveLength(1);
      } else {
        await expect(failure).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
        expect(await scopedRows(f)).toEqual([]);
      }
      expect((await scopedRows(f)).filter((row) => row.scopeKey === f.key.scopeKey)).toEqual([]);
    },
  );

  it("rejects repointed evidence but charges an unchanged ambiguous project witness", async () => {
    const f = await fixture();
    await seed.db
      .update(projectGitRemotes)
      .set({ forgeAutomationEpoch: randomUUID(), forgeRepoId: "8", state: "attached" })
      .where(eq(projectGitRemotes.id, f.remote.id));
    await expect(
      recordExternalFailure(failureSession.db, externalFailureReport(f.admission, denied)),
    ).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
    const otherId = randomUUID();
    await seed.db
      .insert(projects)
      .values({ id: otherId, slug: randomUUID(), accountId: f.accountId });
    await seedUrlRemote(seed, { accountId: f.accountId, projectId: otherId }, f.repoUrl);
    expect(await scopedRows(f)).toEqual([]);
    const ambiguous = await externalCauseGate(seed.db, f.key);
    expect(ambiguous.repositoryScope).toBeUndefined();
    expect(ambiguous.repositoryWitness).toHaveLength(2);
    expect(
      await recordExternalFailure(failureSession.db, externalFailureReport(ambiguous, denied), {
        now: clock,
      }),
    ).toMatchObject({
      scopeKey: f.key.scopeKey,
      firstFailedAt: clock,
      blockedAt: clock,
      failureCount: 1,
    });
    expect(await scopedRows(f)).toHaveLength(1);
  });
});

// These cases use the production secret writer and task-effect/outbox owner hooks.
describePostgres("external cause real-owner hooks", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let ownerSession: PostgresSession;
  let causeSession: PostgresSession;
  let claimant: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "external_real", schema: { kind: "app" } });
    seed = await env.session("real seed");
    ownerSession = await env.session("real owner");
    causeSession = await env.session("cause reset/block");
    claimant = await env.session("effect claimant");
    ensureExternalEffectsRegistered();
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  async function fixture() {
    const f = await seedProjectFixture(seed);
    const repoUrl = `https://github.com/fixture/${f.projectId}`;
    const remote = await seedUrlRemote(seed, f, repoUrl, "7");
    const { identity, secret } = await seedPatIdentity(seed, remote, "synthetic-initial");
    const taskId = await insertTaskWithBaselineState(seed, f, { number: 1 });
    const state = must(
      (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0],
      "task state",
    );
    const lifecycleEventId = must(state.lastLifecycleEventId, "baseline event");
    const effectId = await insertPendingEffect(seed, {
      taskId,
      lifecycleEventId,
      kind: "commit_artifact_reconcile",
      target: randomUUID(),
      availableInSeconds: -1,
    });
    // A local branch walk records its exact operation and credential at arm.
    await seed.db
      .update(tasks)
      .set({ remoteId: remote.id, baseBranch: remote.defaultBranch })
      .where(eq(tasks.id, taskId));
    await seed.db
      .update(taskEffects)
      .set({
        payload: {
          agentId: 1,
          branch: "work",
          baseBranch: remote.defaultBranch,
          observedHead: "a".repeat(40),
          repository: {
            repoUrl,
            verifiedOwner: { provider: "github", forgeOrigin: remote.origin, repositoryId: "7" },
          },
          pinned: { executionGeneration: 0, credentialKey: `pat:${secret.id}` },
        },
      })
      .where(eq(taskEffects.id, effectId));
    const now = must(
      (await seed.query<{ now: Date }>("SELECT clock_timestamp() AS now"))[0],
      "DB clock",
    ).now;
    const key: ExternalCauseKey = {
      accountId: f.accountId,
      system: "git",
      scopeKey: repositoryScopeKey({ provider: "github", repoUrl, repoId: "7" }),
      credentialKey: `pat:${secret.id}`,
      workKind: "commit_artifact_reconcile:ListBranchCommits",
    };
    const admission = await externalCauseGate(seed.db, key, { now, projectId: f.projectId });
    const sealed = await sealTestSecret(
      seed.db,
      f.accountId,
      "synthetic-rotated",
      gitTokenBinding(remote.origin),
    );
    return {
      ...f,
      taskId,
      lifecycleEventId,
      effectId,
      admission,
      key,
      now,
      rotation: { ...identity, ...sealed },
      secret,
    };
  }
  async function effect(id: string) {
    return must(
      (await seed.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0],
      "effect",
    );
  }
  async function pending(id: string) {
    return must(
      (await seed.db.select().from(links).where(eq(links.workId, id)))[0],
      "blocked work",
    );
  }

  it.each(["gate-first", "delete-first"] as const)(
    "Slack failure association tolerates a concurrent delete (%s)",
    async (order) => {
      const f = await fixture();
      const installationId = randomUUID();
      await seed.db.insert(accountIntegrations).values({
        id: installationId,
        accountId: f.accountId,
        provider: "slack",
        displayName: "Concurrent deletion",
      });
      const channelId = randomUUID();
      await seed.db.insert(taskChannels).values({
        id: channelId,
        taskId: f.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: channelId,
        coordinates: {},
      });
      const [op] = await seed.db
        .insert(integrationOutbox)
        .values({
          accountId: f.accountId,
          projectId: f.projectId,
          taskId: f.taskId,
          channelId,
          destination: {
            provider: "slack",
            kind: "thread",
            connection: {
              accountId: f.accountId,
              provider: "slack",
              connectionKey: installationId,
            },
            coordinates: {},
            logicalKey: channelId,
          },
          op: "post",
          payload: { op: "post", text: "synthetic" },
          idempotencyKey: randomUUID(),
        })
        .returning();
      const row = must(op, "outbox");
      const admitted = barrier();
      const release = barrier();
      const gate = async (db: Parameters<typeof externalCauseGate>[0]) => {
        startExternalOutboxAttempt(row, "send", f.now);
        const admission = must(
          await outboxOperationAdmission(db, row, "chat.postMessage"),
          "admission",
        );
        await recordExternalFailure(db, externalFailureReport(admission, unavailable), {
          now: f.now,
        });
        return externalCauseGate(db, admission.key, { now: f.now });
      };
      const remove = async (db: Parameters<typeof externalCauseGate>[0]) => {
        await db.delete(accountIntegrations).where(eq(accountIntegrations.id, installationId));
      };
      const first = ownerSession.db.transaction(async (tx) => {
        if (order === "gate-first") {
          await gate(tx);
          expect(
            await tx.select().from(causes).where(eq(causes.integrationId, installationId)),
          ).toHaveLength(1);
        } else await remove(tx);
        admitted.release();
        await release.wait;
      });
      const drainedFirst = Promise.allSettled([first]);
      await Promise.race([admitted.wait, first]);
      const second = order === "gate-first" ? remove(causeSession.db) : gate(causeSession.db);
      const drainedSecond = Promise.allSettled([second]);
      try {
        expect(await env.waitUntilBlocked(causeSession, { operation: second })).toContain(
          ownerSession.pid,
        );
      } finally {
        release.release();
        await Promise.all([drainedFirst, drainedSecond]);
      }
      await first;
      await second;
      const admission = must(await gate(seed.db), "gate");
      expect(
        (
          await seed.db
            .select()
            .from(causes)
            .where(eq(causes.id, must(admission.causeId, "persisted cause")))
        )[0],
      ).toMatchObject({
        scopeKey: `integration:${installationId}`,
        credentialKey: `slack:${installationId}`,
        integrationId: null,
      });
      // Reusing the stable credential identity repairs only the optional display association.
      await seed.db.insert(accountIntegrations).values({
        id: installationId,
        accountId: f.accountId,
        provider: "slack",
        displayName: "Reconnected",
      });
      expect((await gate(seed.db)).causeId).toBe(admission.causeId);
      expect(
        (
          await seed.db
            .select()
            .from(causes)
            .where(eq(causes.id, must(admission.causeId, "persisted cause")))
        )[0],
      ).toMatchObject({
        integrationId: installationId,
        episode: admission.episode,
      });
    },
  );

  it("verified PAT replacement atomically fences a stale-epoch failure and leaves its cause cleared", async () => {
    const f = await fixture();
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, denied));
    const rotated = barrier();
    const release = barrier();
    const rotation = ownerSession.db.transaction(async (tx) => {
      await replaceVerifiedPatSlot(tx, f.accountId, f.rotation.scopeId, f.rotation);
      rotated.release();
      await release.wait;
    });
    const drainedRotation = Promise.allSettled([rotation]);
    await rotated.wait;
    const stale = recovering(causeSession, f.accountId).transaction((tx) =>
      recordExternalFailure(tx, externalFailureReport(f.admission, denied), { now: f.now }),
    );
    const drainedStale = Promise.allSettled([stale]);
    try {
      expect(await env.waitUntilBlocked(causeSession, { operation: stale })).toContain(
        ownerSession.pid,
      );
    } finally {
      release.release();
      await Promise.all([drainedRotation, drainedStale]);
    }
    await rotation;
    expect(await stale).toBeNull();
    const saved = must(
      (await seed.db.select().from(causes).where(eq(causes.scopeKey, f.key.scopeKey)))[0],
      "cause",
    );
    expect(saved).toMatchObject({
      episode: f.admission.episode + 1,
      firstFailedAt: null,
      failureCount: 0,
      blockedAt: null,
    });
    const secret = must(
      (await seed.db.select().from(secrets).where(eq(secrets.id, f.secret.id)))[0],
      "rotated PAT",
    );
    expect(secret.ciphertext).toBe(`${f.rotation.envelope.enc}.${f.rotation.envelope.ct}`);
    expect(secret.ciphertext).not.toBe(f.secret.ciphertext);
    expect(await externalCauseGate(seed.db, f.key)).toMatchObject({
      credentialEpoch: f.admission.credentialEpoch + 1,
      blocked: false,
    });
  });

  it.each(["task", "state", "effect"] as const)(
    "cause-first reset skips a locked %s prefix and the sweep revives only the current episode",
    async (level) => {
      const f = await fixture();
      await recordExternalFailure(seed.db, externalFailureReport(f.admission, denied));
      expect(await effect(f.effectId)).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
      });
      const locked = barrier();
      const release = barrier();
      const holder = ownerSession.db.transaction(async (tx) => {
        if (level === "task")
          await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("no key update");
        else if (level === "state")
          await tx.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)).for("update");
        else
          await tx.select().from(taskEffects).where(eq(taskEffects.id, f.effectId)).for("update");
        locked.release();
        await release.wait;
      });
      const drained = Promise.allSettled([holder]);
      await locked.wait;
      let snapshot: BlockedExternalWork;
      try {
        await clearExternalFailureCauses(
          causeSession.db,
          {
            accountId: f.accountId,
            causeId: must(
              (
                await seed.db
                  .select()
                  .from(causes)
                  .where(
                    and(eq(causes.accountId, f.accountId), eq(causes.scopeKey, f.key.scopeKey)),
                  )
              )[0],
              "persisted cause",
            ).id,
          },
          "retry",
        );
        snapshot = await pending(f.effectId);
        expect(snapshot.unblockPendingAt).toBeInstanceOf(Date);
        expect(snapshot).toMatchObject({
          unblockEpisode: f.admission.episode + 1,
        });
        expect((await effect(f.effectId)).state).toBe("dead");
        await createExternalFailureUnblockSweepJob(seed.db).run(snapshot);
        expect((await effect(f.effectId)).state).toBe("dead");
      } finally {
        release.release();
        await drained;
      }
      await holder;
      // A superseding episode invalidates the saved link revision, even at equal timestamps.
      await seed.db
        .update(causes)
        .set({ episode: f.admission.episode + 2 })
        .where(and(eq(causes.accountId, f.accountId), eq(causes.scopeKey, f.key.scopeKey)));
      const sweep = createExternalFailureUnblockSweepJob(seed.db);
      await sweep.run(must(snapshot, "snapshot"));
      expect((await effect(f.effectId)).state).toBe("dead");
      expect((await pending(f.effectId)).unblockEpisode).toBe(f.admission.episode + 2);
      await sweep.run(must(snapshot, "snapshot"));
      expect(await effect(f.effectId)).toMatchObject({
        state: "pending",
        retryLastError: null,
        retryGaveUpAt: null,
        leaseToken: null,
      });
      expect(await seed.db.select().from(links).where(eq(links.workId, f.effectId))).toEqual([]);
    },
  );

  it("block settlement racing an effect claim does not lease or dispatch the blocked effect", async () => {
    const f = await fixture();
    const blocked = barrier();
    const release = barrier();
    const blocking = causeSession.db.transaction(async (tx) => {
      await recordExternalFailure(tx, externalFailureReport(f.admission, denied));
      blocked.release();
      await release.wait;
    });
    const drainedBlock = Promise.allSettled([blocking]);
    await blocked.wait;
    const claimed = claimEffects(claimant.db, { effectIds: [f.effectId], limit: 1, lane: "db" });
    const drainedClaim = Promise.allSettled([claimed]);
    try {
      // The block transaction holds the owner row: the folded claim skips it before commit.
      await env.assertNotBlocked(claimant);
      expect(await claimed).toEqual([]);
    } finally {
      release.release();
      await Promise.all([drainedBlock, drainedClaim]);
    }
    await blocking;
    expect(await claimed).toEqual([]);
    expect(await effect(f.effectId)).toMatchObject({
      state: "dead",
      attempts: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    expect(await claimEffects(seed.db, { effectIds: [f.effectId], limit: 1, lane: "db" })).toEqual(
      [],
    );
  });

  it.each(["due", "exhausted"] as const)(
    "a busy account cause fence defers only its own %s effect",
    async (retry) => {
      const busy = await fixture();
      const free = await fixture();
      for (const f of [busy, free]) {
        await recordExternalFailure(seed.db, externalFailureReport(f.admission, unavailable), {
          now: f.now,
        });
        // The shared cause started later than the exhausted effect, so admission decides its fate.
        const failure =
          f === busy && retry === "exhausted" ? new Date(f.now.getTime() - 25 * 3_600_000) : f.now;
        await seed.db
          .update(taskEffects)
          .set({
            retryAttempts: 1,
            retryFirstFailedAt: failure,
            retryLastError: "external_operation:commit_artifact_reconcile:ListBranchCommits",
          })
          .where(eq(taskEffects.id, f.effectId));
      }
      const before = await effect(busy.effectId);
      const options = {
        effectIds: [busy.effectId, free.effectId],
        limit: 4,
        lane: "db" as const,
      };
      const held = barrier();
      const release = barrier();
      const holder = ownerSession.db.transaction(async (tx) => {
        await lockExternalCauseMutation(tx, busy.accountId);
        held.release();
        await release.wait;
      });
      const drained = Promise.allSettled([holder]);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        await Promise.race([held.wait, holder]);
        const claimed = await claimEffects(claimant.db, options);
        expect(claimed.map(({ id }) => id)).toEqual([free.effectId]);
        expect(warn.mock.calls).toEqual([
          [
            "[task-effect] contention_waiting",
            {
              effectId: busy.effectId,
              effectKind: "commit_artifact_reconcile",
              site: "external_admission",
            },
          ],
        ]);
        expect(error).not.toHaveBeenCalled();
        expect(await effect(busy.effectId)).toEqual(before);
      } finally {
        release.release();
        await drained;
        warn.mockRestore();
        error.mockRestore();
      }
      await holder;
      const after = await claimEffects(claimant.db, options);
      expect(after.map(({ id }) => id)).toEqual([busy.effectId]);
      expect(after[0]).toMatchObject({ attempts: 1, retryAttempts: 1 });
    },
  );

  it("a genuine admission failure still rejects the claim pass", async () => {
    const f = await fixture();
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, unavailable));
    const restore = registerExternalEffectAdmission("commit_artifact_reconcile", () =>
      Promise.reject(new Error("synthetic admission failure")),
    );
    try {
      await expect(
        claimEffects(claimant.db, { effectIds: [f.effectId], limit: 1, lane: "db" }),
      ).rejects.toThrow("synthetic admission failure");
    } finally {
      restore();
    }
    expect(await effect(f.effectId)).toMatchObject({ state: "pending", leaseToken: null });
  });

  it("a busy row met inside claim admission still rejects the claim pass", async () => {
    const f = await fixture();
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, unavailable));
    const busy = new RowLockBusyError("synthetic admission row");
    const restore = registerExternalEffectAdmission("commit_artifact_reconcile", () =>
      Promise.reject(busy),
    );
    try {
      await expect(
        claimEffects(claimant.db, { effectIds: [f.effectId], limit: 1, lane: "db" }),
      ).rejects.toBe(busy);
    } finally {
      restore();
    }
  });

  /**
   * Turn the fixture's effect into `count` expired leases, one microsecond apart and
   * `hours` past expiry, so they sort ahead of every other lease in this database.
   */
  async function expireLeases(f: { effectId: string; now: Date }, count: number, hours: number) {
    const row = await effect(f.effectId);
    const start = new Date(f.now.getTime() - hours * 3_600_000);
    const leases = Array.from({ length: count }, (_, index) => ({
      ...row,
      id: index === 0 ? row.id : randomUUID(),
      target: randomUUID(),
      state: "leased" as const,
      attemptState: "claimed" as const,
      attempts: 1,
      leaseToken: randomUUID(),
      leaseExpiresAt: sql`${start}::timestamptz + ${index}::int * interval '1 microsecond'`,
    }));
    await seed.db.delete(taskEffects).where(eq(taskEffects.id, row.id));
    await seed.db.insert(taskEffects).values(leases);
    return leases.map(({ id }) => id);
  }
  function effects(ids: readonly string[]) {
    return seed.db
      .select()
      .from(taskEffects)
      .where(inArray(taskEffects.id, [...ids]))
      .orderBy(taskEffects.leaseExpiresAt, taskEffects.id);
  }
  const waiting = (ids: readonly string[], effectKind = "commit_artifact_reconcile") =>
    ids.map((effectId) => [
      "[task-effect] contention_waiting",
      { effectId, effectKind, site: "expired_lease" },
    ]);
  /** A fixture whose shared cause already failed, so admission needs the account fence. */
  async function failingFixture() {
    const f = await fixture();
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, unavailable), {
      now: f.now,
    });
    return f;
  }
  type HolderTx = Parameters<Parameters<typeof ownerSession.db.transaction>[0]>[0];
  /** Run `body` while another session keeps `hold` uncommitted, then let it commit. */
  async function whileHeld(
    hold: (tx: HolderTx) => Promise<void>,
    body: (warn: Mock) => Promise<void>,
  ) {
    const held = barrier();
    const release = barrier();
    const holder = ownerSession.db.transaction(async (tx) => {
      await hold(tx);
      held.release();
      await release.wait;
    });
    const drained = Promise.allSettled([holder]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await Promise.race([held.wait, holder]);
      // The holder logs its own settlement; `body` sees only what the sweeps log.
      warn.mockClear();
      await body(warn);
      expect(error).not.toHaveBeenCalled();
    } finally {
      release.release();
      await drained;
      warn.mockRestore();
      error.mockRestore();
    }
    await holder;
  }
  type LeasePosition = NonNullable<SweepExpiredLeasesOptions["position"]>;

  it("lease recovery reads past a page of leases behind one busy account", async () => {
    const busy = await failingFixture();
    const free = await failingFixture();
    const busyIds = await expireLeases(busy, EXPIRED_LEASE_PAGE_SIZE + 1, 2);
    const [freeId] = await expireLeases(free, 1, 1);
    const before = await effects(busyIds);
    await whileHeld(
      (tx) => lockExternalCauseMutation(tx, busy.accountId),
      async (warn) => {
        expect(await sweepExpiredLeases(claimant.db, { limit: 1 })).toEqual({
          inspected: busyIds.length + 1,
          rearmed: 1,
          succeeded: 0,
          ambiguous: 0,
          lostLease: 0,
        });
        expect(warn.mock.calls).toEqual(waiting(busyIds));
        expect(await effects(busyIds)).toEqual(before);
        expect(await effect(must(freeId, "free lease"))).toMatchObject({
          state: "pending",
          leaseToken: null,
        });
      },
    );
    expect(await sweepExpiredLeases(claimant.db, { limit: busyIds.length })).toMatchObject({
      inspected: busyIds.length,
      rearmed: busyIds.length,
    });
    expect((await effects(busyIds)).map(({ state, leaseToken }) => [state, leaseToken])).toEqual(
      busyIds.map(() => ["pending", null]),
    );
  });

  it("lease recovery does not wait for the owners a block settlement holds", async () => {
    const busy = await fixture();
    const free = await failingFixture();
    const busyIds = await expireLeases(busy, 2, 2);
    const [freeId] = await expireLeases(free, 1, 1);
    const before = await effects(busyIds);
    await whileHeld(
      async (tx) => {
        await recordExternalFailure(tx, externalFailureReport(busy.admission, denied));
      },
      async (warn) => {
        expect(await sweepExpiredLeases(claimant.db, { limit: 1 })).toMatchObject({
          inspected: 3,
          rearmed: 1,
        });
        expect(warn.mock.calls).toEqual(waiting(busyIds));
        expect(await effects(busyIds)).toEqual(before);
        expect((await effect(must(freeId, "free lease"))).state).toBe("pending");
      },
    );
    for (const row of await effects(busyIds))
      expect(row).toMatchObject({
        state: "dead",
        retryLastError: "external_cause_blocked",
        leaseToken: null,
      });
  });

  it("lease recovery does not wait for the project a URL cause writer holds", async () => {
    const project = await seedProjectFixture(seed);
    const repoUrl = `https://github.com/fixture/${project.projectId}`;
    const remote = await seedUrlRemote(seed, project, repoUrl);
    const { secret } = await seedPatIdentity(seed, remote, "synthetic-url");
    const admission = await externalCauseGate(seed.db, {
      accountId: project.accountId,
      system: "github",
      scopeKey: repositoryScopeKey({ provider: "github", repoUrl }),
      credentialKey: `pat:${secret.id}`,
      workKind: "forge_repository_id_repair:probe",
    });
    const taskId = await insertTaskWithBaselineState(seed, project, { number: 1 });
    const [state] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
    const effectId = await insertPendingEffect(seed, {
      taskId,
      lifecycleEventId: must(state?.lastLifecycleEventId, "baseline event"),
      kind: "git_push",
      target: randomUUID(),
    });
    const free = await failingFixture();
    const pushIds = await expireLeases({ effectId, now: free.now }, 1, 2);
    const [freeId] = await expireLeases(free, 1, 1);
    const before = await effects(pushIds);
    await whileHeld(
      async (tx) => {
        await recordExternalFailure(tx, externalFailureReport(admission, unavailable));
      },
      async (warn) => {
        expect(await sweepExpiredLeases(claimant.db, { limit: 1 })).toMatchObject({
          inspected: 2,
          rearmed: 1,
        });
        expect(warn.mock.calls).toEqual(waiting(pushIds, "git_push"));
        expect(await effects(pushIds)).toEqual(before);
        expect((await effect(must(freeId, "free lease"))).state).toBe("pending");
      },
    );
    expect(await sweepExpiredLeases(claimant.db, { limit: 1 })).toMatchObject({
      inspected: 1,
      rearmed: 1,
    });
    expect((await effect(effectId)).state).toBe("pending");
  });

  it("recovery passes finish while a cause writer holds a retained document application", async () => {
    const busy = await fixture();
    const free = await failingFixture();
    const attemptId = randomUUID();
    const resultId = randomUUID();
    const owner = { taskId: busy.taskId, projectId: busy.projectId };
    await seed.db.insert(taskResults).values({ ...owner, id: resultId, cycle: 1, number: 1 });
    await seed.db.insert(resultAttempts).values({
      ...owner,
      id: attemptId,
      resultId,
      cycle: 1,
      attemptNumber: 1,
      commandId: attemptId,
      summary: "Apply a document",
      requestHash: "0".repeat(64),
      validationRequired: false,
      state: "submitted",
    });
    await seed.db
      .update(taskResults)
      .set({ currentAttemptId: attemptId })
      .where(eq(taskResults.id, resultId));
    const applicationId = await insertPendingEffect(seed, {
      taskId: busy.taskId,
      lifecycleEventId: busy.lifecycleEventId,
      kind: "result_document_apply",
      target: attemptId,
      availableInSeconds: -1,
    });
    await seed.db
      .update(taskEffects)
      .set({
        state: "dead",
        dispatchedAt: busy.now,
        ambiguousAt: busy.now,
        retryGaveUpAt: busy.now,
        lastError: "synthetic started application",
      })
      .where(eq(taskEffects.id, applicationId));
    const application = await effect(applicationId);
    // One pass recovers four leases.
    const freeIds = await expireLeases(free, 6, 1);
    const unregister = registerSchedulerDueWorkJobs(claimant.db);
    const pass = () => runDueWorkJobBatch(claimant.db, "effect-lease-recovery");
    const states = async () => (await effects(freeIds)).map(({ state }) => state).sort();
    try {
      await whileHeld(
        async (tx) => {
          await recordExternalFailure(tx, externalFailureReport(busy.admission, denied));
        },
        async (warn) => {
          await pass();
          expect(await states()).toEqual([
            "leased",
            "leased",
            "pending",
            "pending",
            "pending",
            "pending",
          ]);
          await pass();
          expect(await states()).toEqual(freeIds.map(() => "pending"));
          const skipped = [
            "[task-effect] contention_waiting",
            {
              effectId: applicationId,
              effectKind: "result_document_apply",
              site: "retained_document_application",
            },
          ];
          expect(warn.mock.calls).toEqual([skipped, skipped]);
          expect(await effect(applicationId)).toEqual(application);
        },
      );
      await pass();
      expect(await effect(applicationId)).toMatchObject({
        state: "pending",
        lastError: "application_reconcile_required",
      });
    } finally {
      unregister();
    }
  });

  it("lease recovery that runs out of time continues after the last lease it tried", async () => {
    const busy = await failingFixture();
    const free = await failingFixture();
    const busyIds = await expireLeases(busy, 2, 2);
    const [freeId] = await expireLeases(free, 1, 1);
    const position: LeasePosition = { after: null };
    // No budget: every sweep stops after one lease.
    const sweep = () => sweepExpiredLeases(claimant.db, { limit: 1, budgetMs: 0, position });
    await whileHeld(
      (tx) => lockExternalCauseMutation(tx, busy.accountId),
      async (warn) => {
        for (const id of busyIds) {
          expect(await sweep()).toMatchObject({ inspected: 1, rearmed: 0 });
          expect(position.after?.id).toBe(id);
        }
        expect(await sweep()).toMatchObject({ inspected: 1, rearmed: 1 });
        expect((await effect(must(freeId, "free lease"))).state).toBe("pending");
        expect(position.after).toBeNull();
        await sweep();
        expect(warn.mock.calls).toEqual(waiting([...busyIds, must(busyIds[0], "oldest lease")]));
      },
    );
    position.after = { expiresAt: "infinity", id: "" };
    expect(await sweep()).toMatchObject({ inspected: 0 });
    expect(position.after).toBeNull();
    expect(await sweepExpiredLeases(claimant.db, { limit: 2, position })).toMatchObject({
      rearmed: 2,
    });
  });

  it("lease recovery retries a released lease before newer ones", async () => {
    const busy = await failingFixture();
    const free = await failingFixture();
    const ids = [...(await expireLeases(busy, 1, 2)), ...(await expireLeases(free, 3, 1))];
    const position: LeasePosition = { after: null };
    const states = async () => {
      const rows = new Map((await effects(ids)).map((row) => [row.id, row.state]));
      return ids.map((id) => rows.get(id));
    };
    await whileHeld(
      (tx) => lockExternalCauseMutation(tx, busy.accountId),
      async () => {
        await sweepExpiredLeases(claimant.db, { limit: 1, position });
        expect(await states()).toEqual(["leased", "pending", "leased", "leased"]);
      },
    );
    await sweepExpiredLeases(claimant.db, { limit: 1, position });
    expect(await states()).toEqual(["pending", "pending", "leased", "leased"]);
    await sweepExpiredLeases(claimant.db, { limit: 2, position });
    expect(await states()).toEqual(["pending", "pending", "pending", "pending"]);
  });

  it("a genuine admission failure rolls back only its own expired lease", async () => {
    const recovered = await fixture();
    const failing = await fixture();
    const [recoveredId] = await expireLeases(recovered, 1, 2);
    const [failingId] = await expireLeases(failing, 1, 1);
    const before = await effect(must(failingId, "failing lease"));
    const position: LeasePosition = { after: { expiresAt: "-infinity", id: "" } };
    let written = 0;
    const restore = registerExternalEffectAdmission(
      "commit_artifact_reconcile",
      async (tx, row) => {
        if (row.id !== failingId) return null;
        const rows = await tx
          .update(taskEffects)
          .set({ lastError: "synthetic partial write" })
          .where(eq(taskEffects.id, row.id))
          .returning({ id: taskEffects.id });
        written += rows.length;
        throw new Error("synthetic admission failure");
      },
    );
    try {
      await expect(sweepExpiredLeases(claimant.db, { limit: 2, position })).rejects.toThrow(
        "synthetic admission failure",
      );
    } finally {
      restore();
    }
    expect(written).toBe(1);
    expect(position.after).toBeNull();
    expect(await effect(before.id)).toEqual(before);
    expect((await effect(must(recoveredId, "recovered lease"))).state).toBe("pending");
    await sweepExpiredLeases(claimant.db, { limit: 1 });
  });

  it("leases at most the batch limit while skipping locked due effects", async () => {
    const f = await fixture();
    const limit = 2;
    const effectIds = [f.effectId];
    for (let i = 1; i < 3 * limit; i++) {
      effectIds.push(
        await insertPendingEffect(seed, {
          taskId: f.taskId,
          lifecycleEventId: f.lifecycleEventId,
          kind: "provider_merge_reconcile",
          target: randomUUID(),
          availableInSeconds: -1,
        }),
      );
    }
    const options = { effectIds, limit, lane: "db" as const };
    const heldIds = effectIds.slice(0, limit);
    const freeIds = effectIds.slice(limit);
    const locked = barrier();
    const release = barrier();
    const holder = ownerSession.db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(inArray(taskEffects.id, heldIds))
        .for("update");
      expect(rows).toHaveLength(heldIds.length);
      locked.release();
      await release.wait;
    });
    const drained = Promise.allSettled([holder]);
    try {
      await Promise.race([locked.wait, holder]);
      const isClaim = (statement: string) => /^update "task_effects"\s/i.test(statement);
      const trace = instrumentPostgresPool(claimant.db.$client, { captureParameters: isClaim });
      let first;
      try {
        trace.start();
        first = await leaseEffects(claimant.db, options);
      } finally {
        trace.restore();
      }
      const firstIds = first.map(({ id }) => id);
      expect(firstIds).toHaveLength(limit);
      expect(freeIds).toEqual(expect.arrayContaining(firstIds));

      // Replay the exact claim against the remaining due rows without consuming any of them.
      const claims = trace.queries.filter(({ sql: statement }) => isClaim(statement));
      expect(claims).toHaveLength(1);
      const claim = must(claims[0], "recorded claim");
      const client = await causeSession.db.$client.connect();
      try {
        await client.query("BEGIN");
        try {
          const plan = await client.query<ExplainRow>(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${claim.sql}`,
            must(claim.parameters, "claim bindings"),
          );
          const candidateLimits = nodes(planRoot(plan.rows)).filter(
            (node) =>
              node["Node Type"] === "Limit" &&
              node.Plans?.some((child) => child["Node Type"] === "LockRows"),
          );
          expect(candidateLimits).toHaveLength(1);
          const candidateLimit = must(candidateLimits[0], "candidate limit");
          expect(candidateLimit).toMatchObject({
            "Parent Relationship": "InitPlan",
            "Actual Loops": 1,
            "Actual Rows": limit,
          });
          expect(
            candidateLimit.Plans?.find((child) => child["Node Type"] === "LockRows")?.[
              "Actual Loops"
            ],
          ).toBe(1);
        } finally {
          await client.query("ROLLBACK");
        }
      } finally {
        client.release();
      }

      const second = await leaseEffects(claimant.db, options);
      expect(second).toHaveLength(limit);
      expect(second.map(({ id }) => id).sort()).toEqual(
        freeIds.filter((id) => !firstIds.includes(id)).sort(),
      );
    } finally {
      release.release();
      await drained;
    }
    await holder;
    for (const id of heldIds) {
      expect(await effect(id)).toMatchObject({ state: "pending", attempts: 0, leaseToken: null });
    }
  });

  it("an uncommitted producer may lease once after cause-first blocking but admission stops all I/O", async () => {
    const f = await fixture();
    const row = await effect(f.effectId);
    const producedId = randomUUID();
    const options = {
      effectIds: [f.effectId, producedId],
      lane: "db" as const,
      limit: 1,
      now: f.now,
    };
    // The preparation predates both the producer commit and the concurrent cause block.
    const prepared = await prepareEffectClaims(claimant.db, options);
    const inserted = barrier();
    const release = barrier();
    const producing = ownerSession.db.transaction(async (tx) => {
      await tx.insert(taskEffects).values({ ...row, id: producedId, target: randomUUID() });
      inserted.release();
      await release.wait;
    });
    const drainedProducer = Promise.allSettled([producing]);
    await inserted.wait;
    let blockedCauseId: string | undefined;
    try {
      blockedCauseId = (
        await recordExternalFailure(causeSession.db, externalFailureReport(f.admission, denied))
      )?.id;
      expect(blockedCauseId).toBeTruthy();
      expect(await seed.db.select().from(links).where(eq(links.workId, producedId))).toEqual([]);
    } finally {
      release.release();
      await drainedProducer;
    }
    await producing;
    const claimed = must((await leaseEffects(claimant.db, options, prepared))[0], "race claimant");
    expect(claimed.id).toBe(producedId);
    const before = await seed.db.execute<{ suppressed: boolean }>(
      sql`SELECT ${repositoryWorkSuppressedSql("task_effects")} AS suppressed FROM task_effects WHERE id=${producedId}`,
    );
    expect(before.rows[0]?.suppressed).toBe(false);
    let providerCalls = 0;
    await expect(
      withExternalEffect(claimant.db, claimed, () =>
        runEffectExternalOperation("ListBranchCommits", null, () => {
          providerCalls++;
          return Promise.resolve("sent");
        }),
      ),
    ).rejects.toMatchObject({ name: "ExternalCauseBlockedError" });
    expect(providerCalls).toBe(0);
    expect(await pending(producedId)).toMatchObject({ causeId: blockedCauseId });
    const after = await seed.db.execute<{ suppressed: boolean }>(
      sql`SELECT ${repositoryWorkSuppressedSql("task_effects")} AS suppressed FROM task_effects WHERE id=${producedId}`,
    );
    expect(after.rows[0]?.suppressed).toBe(true);
    // The live claimant remains protected until the expired-owner slow path can settle it.
    await seed.db
      .update(taskEffects)
      .set({ leaseExpiresAt: new Date(f.now.getTime() - 1000) })
      .where(eq(taskEffects.id, producedId));
    await sweepExpiredLeases(seed.db);
    expect(await effect(producedId)).toMatchObject({
      state: "dead",
      retryLastError: "external_cause_blocked",
      leaseToken: null,
      attempts: 1,
      retryAttempts: 0,
    });
    expect(await claimEffects(seed.db, { effectIds: [producedId], lane: "db", limit: 1 })).toEqual(
      [],
    );
    expect(providerCalls).toBe(0);
  });

  it("settles an expired claimant on an already blocked real effect without another claim", async () => {
    const f = await fixture();
    const claimed = must(
      (await claimEffects(seed.db, { effectIds: [f.effectId], limit: 1, lane: "db" }))[0],
      "initial claim",
    );
    await recordExternalFailure(seed.db, externalFailureReport(f.admission, denied));
    expect(await effect(f.effectId)).toMatchObject({
      state: "leased",
      leaseToken: claimed.leaseToken,
    });
    await seed.db
      .update(taskEffects)
      .set({ leaseExpiresAt: new Date(f.now.getTime() - 1000) })
      .where(eq(taskEffects.id, f.effectId));
    await sweepExpiredLeases(seed.db);
    expect(await effect(f.effectId)).toMatchObject({
      state: "dead",
      retryLastError: "external_cause_blocked",
      leaseToken: null,
      leaseExpiresAt: null,
    });
  });

  it.each(["clear", "block"] as const)(
    "outbox owner→epoch→cause against concurrent %s has no deadlock",
    async (mode) => {
      const f = await fixture();
      const connectionKey = randomUUID();
      const channelId = randomUUID();
      await seed.db.insert(taskChannels).values({
        id: channelId,
        taskId: f.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: channelId,
        coordinates: {},
      });
      const [op] = await seed.db
        .insert(integrationOutbox)
        .values({
          accountId: f.accountId,
          projectId: f.projectId,
          taskId: f.taskId,
          taskCycle: 1,
          channelId,
          destination: {
            provider: "slack",
            kind: "thread",
            connection: { accountId: f.accountId, provider: "slack", connectionKey },
            coordinates: {},
            logicalKey: channelId,
          },
          op: "post",
          payload: { op: "post", text: "synthetic" },
          idempotencyKey: randomUUID(),
        })
        .returning();
      const row = must(op, "outbox");
      const key = must(outboxExternalKey(row, "chat.postMessage"), "outbox key");
      const admission = await externalCauseGate(seed.db, key);
      if (mode === "clear")
        await recordExternalFailure(seed.db, externalFailureReport(admission, denied));
      const prefixLocked = barrier();
      const enterEpoch = barrier();
      const owner = recovering(ownerSession, f.accountId).transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("no key update");
        await tx.select().from(taskChannels).where(eq(taskChannels.id, channelId)).for("update");
        await tx
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, row.id))
          .for("update");
        prefixLocked.release();
        await enterEpoch.wait;
        await recordExternalFailure(tx, externalFailureReport(admission, unavailable));
      });
      const drainedOwner = Promise.allSettled([owner]);
      await prefixLocked.wait;
      try {
        await causeSession.db.transaction(async (tx) => {
          // The cause-first hooks must skip the held prefix, never wait back on the owner.
          if (mode === "clear") {
            await bumpCredentialEpoch(tx, f.accountId, key.credentialKey);
            await clearExternalFailureCauses(
              tx,
              { accountId: f.accountId, credentialKey: key.credentialKey },
              "rotation",
            );
          } else await recordExternalFailure(tx, externalFailureReport(admission, denied));
          enterEpoch.release();
          expect(await env.waitUntilBlocked(ownerSession, { operation: owner })).toContain(
            causeSession.pid,
          );
        });
      } finally {
        enterEpoch.release();
        await drainedOwner;
      }
      await owner;
      const saved = must(
        (await seed.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, row.id)))[0],
        "outbox saved",
      );
      if (mode === "clear") {
        const snapshot = await pending(row.id);
        expect(snapshot.unblockPendingAt).toBeInstanceOf(Date);
        await createExternalFailureUnblockSweepJob(seed.db).run(snapshot);
        expect(
          (
            await seed.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, row.id))
          )[0],
        ).toMatchObject({ status: "pending", claimToken: null, lastErrorCode: null });
      } else {
        expect(saved).toMatchObject({ status: "pending", claimToken: null });
        expect((await pending(row.id)).unblockPendingAt).toBeNull();
        expect((await externalCauseGate(seed.db, key)).blocked).toBe(true);
      }
    },
  );
});
