import { killEffect } from "@/server/task-state/effects/lease";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { runForgeDueUnit } from "@/server/git/forge-retry";
import { forgeDueObservationSql } from "@/server/git/forge-due-sql";
import { forgeDueAdmission } from "@/server/git/forge-retry";
import { externalFailureCauses } from "@/server/db/schema";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import {
  agents,
  artifacts,
  events,
  projects,
  prReconciles,
  secrets,
  taskStates,
  taskEffects,
} from "@/server/db/schema";
import { mergeabilityEpisode, withMergeabilityHead } from "@/server/engine/mergeability-state";
import { projectRepoSelection, type RepoProject } from "@/server/engine/repo";
import {
  dueWorkOutcome,
  registerDueWorkJob,
  runDueWorkJobBatch,
  claimDueRows,
  completeDueRow,
} from "@/server/scheduler/due-work";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import { must } from "../helpers/assert";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";

import { applyMergeabilityStatus } from "../helpers/forge-state";
import {
  MergeabilityLeaseExpiredError,
  runMergeabilityRecheck,
} from "@/server/engine/mergeability-recheck";

import type { PullRequestStatus } from "@/server/git/provider-types";

import {
  createMergeabilityRecheckJob,
  mergeabilityRecheckColumns,
} from "@/server/scheduler/due-work-jobs";
import { armMergeabilityRecheck } from "@/server/scheduler/due-work-producers";

import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

const getPullRequestStatus = vi.hoisted(() => vi.fn<() => Promise<PullRequestStatus>>());
vi.mock("@/server/git/provider", async (original) => ({
  ...(await original<typeof import("@/server/git/provider")>()),
  createGitProviderForProject: () => ({ getPullRequestStatus }),
  createForgeRuntimeProvider: () => ({ getPullRequestStatus }),
  prepareForgeRuntimeProvider: () => Promise.resolve({ getPullRequestStatus }),
}));

const repository = { provider: "github" as const, host: "github.com", forgeRepoId: "7" };
const now = new Date("2026-10-12T12:00:00Z");
const later = (ms: number) => new Date(now.getTime() + ms);
const status = (mergeable: boolean | null): PullRequestStatus => ({
  id: "123",
  number: 42,
  state: "open",
  webUrl: "https://github.com/o/r/pull/42",
  mergeable,
  mergeabilityState: mergeable === null ? "checking" : "settled",
  headBranch: "feature",
  headSha: "a".repeat(40),
  mergeCommitSha: null,
  targetBranch: "live-target",
  mergedAt: null,
});
function required<T>(rows: T[]): T {
  if (!rows[0]) throw new Error("row missing");
  return rows[0];
}
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let artifact: typeof artifacts.$inferSelect;
let project: RepoProject;
const read = async () =>
  required(await db.select().from(artifacts).where(eq(artifacts.id, artifact.id)));
const claim = async (at = now) =>
  required(await claimDueRows(db, { ...mergeabilityRecheckColumns, limit: 1, now: at }));

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  getPullRequestStatus.mockReset().mockResolvedValue(status(null));
  const s = await scaffoldTask(db, { withWorker: false });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  project = required(
    await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId)),
  );
  artifact = required(
    await db
      .insert(artifacts)
      .values({
        seq: 1,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        prNumber: 42,
        refData: withMergeabilityHead(
          {},
          { headSha: "a".repeat(40), headBranch: "feature", providerId: "123", repository },
          "live-target",
        ),
        mergeabilityRetryHeadSha: "a".repeat(40),
        mergeabilityNextCheckAt: now,
      })
      .returning(),
  );
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

describe("mergeability due-work", () => {
  it("preserves the retry episode when provider admission proves no send", async () => {
    await db
      .update(artifacts)
      .set({
        mergeabilityRetryAttempts: 2,
        mergeabilityRetryFirstFailedAt: later(-1000),
        mergeabilityRetryNotBefore: now,
      })
      .where(eq(artifacts.id, artifact.id));
    const before = await read();
    const claimed = await claim();
    const proof = new UnsentDispatchContentionError("mergeability provider gate", "55P03");
    getPullRequestStatus.mockRejectedValueOnce(proof);
    const outcome = await runMergeabilityRecheck(db, claimed, now);
    expect(outcome).toMatchObject({ next: later(1000), preserveRetry: true });
    await completeDueRow(db, {
      ...mergeabilityRecheckColumns,
      id: claimed.id,
      token: must(claimed.mergeabilityClaimToken, "token"),
      outcome,
      now,
    });
    const after = await read();
    expect(after).toMatchObject({
      mergeabilityRetryAttempts: before.mergeabilityRetryAttempts,
      mergeabilityRetryFirstFailedAt: before.mergeabilityRetryFirstFailedAt,
      mergeabilityRetryNotBefore: before.mergeabilityRetryNotBefore,
    });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("parks an uncaught due-work unsent proof without creating an external failure", async () => {
    const proof = new UnsentDispatchContentionError("binding provider gate", "55P03");
    expect(
      await runForgeDueUnit(db, "artifacts", artifact.id, () => Promise.reject(proof), now),
    ).toMatchObject({ next: later(1000), preserveRetry: true });
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("RETURNING observes a new owner against a pre-existing blocked key", async () => {
    const secret = must(
      (await db.select().from(secrets).where(eq(secrets.scopeId, project.id)))[0],
      "PAT",
    );
    await db.insert(externalFailureCauses).values({
      id: ulid(),
      accountId: project.accountId,
      system: "github",
      scopeKey: "repo:github:github.com:7",
      credentialKey: `pat:${secret.id}`,
      workKind: "forge_pr_read:getPullRequest",
      firstFailedAt: now,
      blockedAt: now,
    });
    const [inserted] = await db
      .insert(prReconciles)
      .values({
        id: ulid(),
        projectId: project.id,
        repoId: "7",
        prNumber: 43,
        dueAt: now,
      })
      .returning({
        observed: forgeDueObservationSql("pr_reconciles", prReconciles.id, true),
      });
    expect(inserted?.observed).toBe(true);
  });
  it.each([false, true])(
    "mergeability preparation and provider read reuse one admission (reset=%s)",
    async (reset) => {
      const claimed = await claim();
      if (reset) {
        const admission = must(
          await forgeDueAdmission(db, "artifacts", claimed.id, now),
          "admission",
        );
        await db
          .insert(externalFailureCauses)
          .values({ id: ulid(), ...admission.key, resetAt: now, episode: 2 });
      }
      getPullRequestStatus.mockResolvedValue(status(true));
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(pglite, counter);
      try {
        await runMergeabilityRecheck(db, claimed, now);
        expect(getPullRequestStatus).toHaveBeenCalledOnce();
        const ledger = counter.queries.filter((q) => q.sql.includes("external_failure_causes"));
        expect(ledger).toHaveLength(1);
        expect(ledger[0]?.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR SHARE|FOR UPDATE)\b/i);
      } finally {
        restore();
      }
    },
  );
  it("rejects a fetched conflict after the artifact head advances under its claim", async () => {
    await db
      .update(artifacts)
      .set({ refData: { repository, headSha: "a".repeat(40), merge_conflict: "checking" } })
      .where(eq(artifacts.id, artifact.id));
    const claimed = await claim();
    getPullRequestStatus.mockImplementationOnce(async () => {
      await db
        .update(artifacts)
        .set({ refData: { repository, headSha: "b".repeat(40), merge_conflict: "checking" } })
        .where(eq(artifacts.id, artifact.id));
      return status(false);
    });
    const beforeEvents = await db.select().from(events).where(eq(events.taskId, artifact.taskId));
    expect(await runMergeabilityRecheck(db, claimed, now)).toMatchObject({ next: null });
    expect((await read()).refData).toEqual({
      repository,
      headSha: "b".repeat(40),
      merge_conflict: "checking",
    });
    expect(await db.select().from(events).where(eq(events.taskId, artifact.taskId))).toEqual(
      beforeEvents,
    );
  });

  it("refuses a different global PR id within the same repository", async () => {
    await db
      .update(artifacts)
      .set({ refData: { repository, providerId: "123", merge_conflict: "checking" } })
      .where(eq(artifacts.id, artifact.id));
    const claimed = await claim();
    getPullRequestStatus.mockResolvedValueOnce({ ...status(false), id: "other-pr" });
    const before = (await read()).refData;
    const eventsBefore = await db.select().from(events).where(eq(events.taskId, artifact.taskId));
    expect(await runMergeabilityRecheck(db, claimed, now)).toMatchObject({
      retryable: "external_unit_rejected",
      external: { failure: { disposition: "unit" } },
    });
    expect((await read()).refData).toEqual(before);
    expect(await db.select().from(events).where(eq(events.taskId, artifact.taskId))).toEqual(
      eventsBefore,
    );
  });

  it.each([true, false, null])(
    "discards mergeability %s after a same-path repository replacement during the read",
    async (mergeable) => {
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, project.id));
      const claimed = await claim();
      const before = await db.select().from(events).where(eq(events.taskId, artifact.taskId));
      getPullRequestStatus.mockImplementationOnce(async () => {
        await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, project.id));
        return status(mergeable);
      });
      await runMergeabilityRecheck(db, claimed, now);
      expect((await read()).refData).toEqual(artifact.refData);
      expect((await read()).mergeabilityCheckAttempts).toBe(0);
      expect(await db.select().from(events).where(eq(events.taskId, artifact.taskId))).toEqual(
        before,
      );
    },
  );

  it("discards mergeability after its connection secret rotates during the read", async () => {
    const claimed = await claim();
    getPullRequestStatus.mockImplementationOnce(async () => {
      await db
        .update(secrets)
        .set({ updatedAt: new Date("2040-01-01T00:00:00Z") })
        .where(eq(secrets.scopeId, project.id));
      return status(true);
    });
    expect(await runMergeabilityRecheck(db, claimed, now)).toMatchObject({
      retryable: "connection_changed",
    });
    expect((await read()).refData).toEqual(artifact.refData);
  });

  it("same-head checking restarts the budget and preserves its active claim", async () => {
    const claimed = await claim();
    await db
      .update(artifacts)
      .set({ mergeabilityCheckAttempts: 2 })
      .where(eq(artifacts.id, artifact.id));
    // Checking webhooks have no claim fence. The producer clock is the database clock.
    const before = Date.now();
    await applyMergeabilityStatus(db, project, await read(), "checking", {
      prNumber: 42,
      targetBranch: "main",
    });
    const row = await read();
    expect(row).toMatchObject({
      mergeabilityCheckAttempts: 0,
      mergeabilityClaimToken: claimed.mergeabilityClaimToken,
    });
    expect(must(row.mergeabilityNextCheckAt, "deadline").getTime()).toBeGreaterThanOrEqual(
      before + 3000,
    );
    expect(must(row.mergeabilityNextCheckAt, "deadline").getTime()).toBeLessThanOrEqual(
      Date.now() + 3000,
    );
    expect(
      await db.select().from(events).where(eq(events.eventType, "WebhookMergeabilityChanged")),
    ).toHaveLength(1);
  });

  it("unknown results recur over nearly two minutes, then consume demand with checking intact", async () => {
    const job = createMergeabilityRecheckJob(db);
    let at = now;
    for (const [attempt, delay] of [
      [1, 6000],
      [2, 12000],
      [3, 20000],
      [4, 30000],
      [5, 45000],
      [6, 0],
    ] as const) {
      const item = required(await job.claim(db, { limit: 1, now: at }));
      const outcome = await job.run(item);
      if ("retryable" in outcome) throw new Error(outcome.retryable);
      const next = outcome.next;
      expect(next).toEqual(delay ? new Date(at.getTime() + delay) : null);
      await job.complete(item, dueWorkOutcome(next));
      expect(await read()).toMatchObject({
        mergeabilityCheckAttempts: attempt,
        mergeabilityNextCheckAt: next,
        mergeabilityClaimToken: null,
        refData: { repository, merge_conflict: "checking" },
      });
      at = next ?? at;
    }
    expect(await job.claim(db, { limit: 1, now: later(60000) })).toEqual([]);
  });

  it.each([true, null])(
    "a replaced claim rejects mergeable=%s without events or attempt increments",
    async (mergeable) => {
      const old = await claim();
      await db
        .update(artifacts)
        .set({ mergeabilityClaimToken: "replacement" })
        .where(eq(artifacts.id, artifact.id));
      getPullRequestStatus.mockResolvedValue(status(mergeable));
      expect(await runMergeabilityRecheck(db, old, now)).toMatchObject({ next: null });
      expect(await read()).toMatchObject({
        mergeabilityCheckAttempts: 0,
        mergeabilityClaimToken: "replacement",
        refData: { repository, merge_conflict: "checking" },
      });
      expect(
        await db.select().from(events).where(eq(events.eventType, "WebhookMergeabilityChanged")),
      ).toHaveLength(0);
      expect(
        await completeDueRow(db, {
          ...mergeabilityRecheckColumns,
          id: artifact.id,
          token: must(old.mergeabilityClaimToken, "claim token"),
          nextDueAt: null,
        }),
      ).toBe(false);
    },
  );

  it.each([true, null])(
    "producer re-arm during GET wins over mergeable=%s and completion",
    async (mergeable) => {
      const job = createMergeabilityRecheckJob(db);
      const item = required(await job.claim(db, { limit: 1, now }));
      getPullRequestStatus.mockImplementation(async () => {
        await db.transaction((tx) => armMergeabilityRecheck(tx, artifact.id, later(500)));
        return status(mergeable);
      });
      const outcome = await job.run(item);
      if ("retryable" in outcome) throw new Error(outcome.retryable);
      const next = outcome.next;
      expect(next).toBeNull();
      await job.complete(item, dueWorkOutcome(next));
      expect(await read()).toMatchObject({
        mergeabilityNextCheckAt: later(3500),
        mergeabilityClaimToken: null,
        mergeabilityCheckAttempts: 0,
        refData: { repository, merge_conflict: "checking" },
      });
    },
  );

  it.each([true, null])(
    "producer re-arm supersedes an expired same-token claim on mergeable=%s",
    async (mergeable) => {
      const old = await claim();
      await db.transaction((tx) => armMergeabilityRecheck(tx, artifact.id, later(60000)));
      getPullRequestStatus.mockResolvedValue(status(mergeable));
      expect(await runMergeabilityRecheck(db, old, later(60000))).toMatchObject({ next: null });
      expect(await read()).toMatchObject({
        mergeabilityNextCheckAt: later(63000),
        mergeabilityCheckAttempts: 0,
        refData: { repository, merge_conflict: "checking" },
      });
    },
  );

  it.each([true, null])(
    "same-token expiry on mergeable=%s throws and generic completion rearms",
    async (mergeable) => {
      let clock = now;
      const job = createMergeabilityRecheckJob(db, { now: () => clock });
      const item = required(await job.claim(db, { limit: 1, now }));
      clock = later(60000);
      getPullRequestStatus.mockResolvedValue(status(mergeable));
      await expect(job.run(item)).rejects.toBeInstanceOf(MergeabilityLeaseExpiredError);
      await job.complete(item, { retryable: "execution_failed" });
      expect(await read()).toMatchObject({
        mergeabilityNextCheckAt: later(61000),
        mergeabilityClaimToken: null,
        mergeabilityCheckAttempts: 0,
        refData: { repository, merge_conflict: "checking" },
      });
    },
  );

  it.each([0, 1, 2])("provider errors at business attempt %i are retryable", async (attempt) => {
    await db
      .update(artifacts)
      .set({ mergeabilityCheckAttempts: attempt })
      .where(eq(artifacts.id, artifact.id));
    getPullRequestStatus.mockRejectedValue(new Error("provider unavailable"));
    expect(await runMergeabilityRecheck(db, await claim(), now)).toMatchObject({
      retryable: "Internal server error",
    });
    expect((await read()).mergeabilityCheckAttempts).toBe(attempt);
  });

  it("applies a live settled claim and uses the provider target branch", async () => {
    const current = await read();
    await db
      .update(artifacts)
      .set({
        refData: {
          ...current.refData,
          mergeabilityEpisode: {
            ...must(mergeabilityEpisode(current.refData), "episode"),
            checkingObserved: true,
          },
        },
      })
      .where(eq(artifacts.id, artifact.id));
    getPullRequestStatus.mockResolvedValue(status(false));
    expect(await runMergeabilityRecheck(db, await claim(), now)).toMatchObject({ next: null });
    expect((await read()).refData).toMatchObject({
      merge_conflict: "true",
      merge_conflict_err: "Conflict with 'live-target'",
    });
    expect(
      required(await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")))
        .payload,
    ).toMatchObject({ targetBranch: "live-target" });
  });

  it.each(["closed", "missing-coordinator", "dedupe"] as const)(
    "conflict guard %s precedes projection and demand clearing",
    async (guard) => {
      if (guard === "closed")
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "success",
            closureCause: "user",
            finishedAt: now,
            assessMode: "none",
          })
          .where(eq(taskStates.taskId, artifact.taskId));
      if (guard === "missing-coordinator")
        await db
          .update(agents)
          .set({ wireName: "worker" })
          .where(eq(agents.id, must(artifact.agentId, "coordinator")));
      if (guard === "dedupe") {
        await applyMergeabilityStatus(db, project, artifact, "conflict", {
          prNumber: 42,
          targetBranch: "main",
          pipelineId: 1,
          evidence: "git",
        });
        await db
          .update(artifacts)
          .set({
            refData: { repository, merge_conflict: "checking" },
            mergeabilityNextCheckAt: now,
          })
          .where(eq(artifacts.id, artifact.id));
      }
      expect(
        await applyMergeabilityStatus(db, project, await read(), "conflict", {
          prNumber: 42,
          targetBranch: "main",
          pipelineId: 1,
          evidence: "git",
        }),
      ).toBe(guard === "dedupe" ? "applied" : "skipped");
      expect(await read()).toMatchObject({
        refData: { repository, merge_conflict: guard === "dedupe" ? "true" : "checking" },
        mergeabilityNextCheckAt: guard === "dedupe" ? null : now,
      });
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, artifact.taskId), eq(events.eventType, "WebhookMergeConflict")),
          ),
      ).toHaveLength(guard === "dedupe" ? 1 : 0);
    },
  );

  it("checking projection, event and same-head demand roll back in one transaction", async () => {
    await db
      .update(artifacts)
      .set({
        refData: { repository, merge_conflict: "true", merge_conflict_err: "old conflict" },
        mergeabilityCheckAttempts: 2,
      })
      .where(eq(artifacts.id, artifact.id));
    const before = await read();
    let inspected = false;
    await expect(
      applyMergeabilityStatus(
        rollbackBeforeCommit(db, async (tx) => {
          const row = required(
            await tx.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
          );
          expect(row).toMatchObject({
            refData: { repository, merge_conflict: "checking" },
            mergeabilityCheckAttempts: 0,
          });
          expect(row.refData).not.toHaveProperty("merge_conflict_err");
          expect(row.mergeabilityNextCheckAt).not.toBeNull();
          expect(
            await tx
              .select()
              .from(events)
              .where(eq(events.eventType, "WebhookMergeabilityChanged")),
          ).toHaveLength(1);
          inspected = true;
        }),
        project,
        before,
        "checking",
        { prNumber: 42, targetBranch: "main" },
      ),
    ).rejects.toThrow("producer rollback");
    expect(inspected).toBe(true);
    expect(await read()).toEqual(before);
    expect(
      await db.select().from(events).where(eq(events.eventType, "WebhookMergeabilityChanged")),
    ).toHaveLength(0);
  });

  it.each(["disabled", "settled", "no-number"] as const)(
    "%s eligibility consumes demand without a provider GET",
    async (reason) => {
      if (reason === "disabled")
        await db
          .update(projects)
          .set({ nudgeOnMergeConflict: false })
          .where(eq(projects.id, project.id));
      if (reason === "settled")
        await db
          .update(artifacts)
          .set({ refData: { repository, merge_conflict: "false" } })
          .where(eq(artifacts.id, artifact.id));
      if (reason === "no-number")
        await db.update(artifacts).set({ prNumber: null }).where(eq(artifacts.id, artifact.id));
      const job = createMergeabilityRecheckJob(db);
      const item = required(await job.claim(db, { limit: 1, now }));
      const outcome = await job.run(item);
      if ("retryable" in outcome) throw new Error(outcome.retryable);
      const next = outcome.next;
      expect(next).toBeNull();
      await job.complete(item, dueWorkOutcome(next));
      expect(await read()).toMatchObject({
        mergeabilityNextCheckAt: null,
        mergeabilityClaimToken: null,
        mergeabilityCheckAttempts: 0,
      });
      expect(getPullRequestStatus).not.toHaveBeenCalled();
    },
  );

  it("producer rollback leaves the sequence and claim unchanged", async () => {
    const before = await read();
    await expect(
      db.transaction(async (tx) => {
        await armMergeabilityRecheck(tx, artifact.id, later(500));
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await read()).toEqual(before);
  });
});

it("a fresh same-head round clears exhausted retry state and a changed head fences the episode", async () => {
  await db.update(artifacts).set({
    refData: { headSha: "old", merge_conflict: "checking" },
    mergeabilityRetryHeadSha: "old",
    mergeabilityNextCheckAt: now,
  });
  const job = createMergeabilityRecheckJob(db);
  const item = required(await job.claim(db, { now, limit: 1 }));
  await job.complete(item, { retryable: "Internal server error" });
  await db.transaction((tx) => armMergeabilityRecheck(tx, artifact.id, now, "old"));
  expect(await read()).toMatchObject({
    mergeabilityRetryAttempts: 0,
    mergeabilityRetryFirstFailedAt: null,
    mergeabilityRetryNotBefore: null,
    mergeabilityNextCheckAt: later(3000),
  });
  const replacement = required(await job.claim(db, { now: later(3000), limit: 1 }));
  await db.transaction((tx) => armMergeabilityRecheck(tx, artifact.id, later(3000), "new"));
  await job.complete(replacement, { next: null });
  expect(await read()).toMatchObject({
    mergeabilityRetryHeadSha: "new",
    mergeabilityRetryAttempts: 0,
    mergeabilityRetryFirstFailedAt: null,
    mergeabilityRetryNotBefore: null,
    mergeabilityNextCheckAt: later(6000),
    mergeabilityClaimToken: null,
  });
});

it("registered caught mergeability failures use the shared episode through exhaustion", async () => {
  getPullRequestStatus.mockRejectedValue(new Error("provider unavailable"));
  const unregister = registerDueWorkJob(createMergeabilityRecheckJob(db));
  try {
    let at = now;
    for (const delay of [1000, 2000, 4000]) {
      expect(await runDueWorkJobBatch(db, "pr-mergeability-recheck", { now: at })).toMatchObject({
        claimed: 1,
        failed: 1,
      });
      const row = await read();
      expect(row.mergeabilityNextCheckAt).toEqual(new Date(at.getTime() + delay));
      expect(row.mergeabilityRetryFirstFailedAt).toEqual(now);
      expect(row.mergeabilityCheckAttempts).toBe(0);
      at = must(row.mergeabilityNextCheckAt, "retry deadline");
    }
    const calls = getPullRequestStatus.mock.calls.length;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(
        await runDueWorkJobBatch(db, "pr-mergeability-recheck", { now: later(86400000) }),
      ).toMatchObject({ claimed: 0 });
      expect((await read()).mergeabilityRetryGaveUpAt).toEqual(later(86400000));
      expect(getPullRequestStatus).toHaveBeenCalledTimes(calls);
    } finally {
      warn.mockRestore();
    }
  } finally {
    unregister();
  }
});

it("repeated unconfirmed conflict reads coalesce verification without producing a conflict", async () => {
  for (let i = 0; i < 3; i++) {
    await applyMergeabilityStatus(db, project, await read(), "conflict", {
      prNumber: 42,
      targetBranch: "live-target",
      headSha: "a".repeat(40),
      evidence: "provider",
      mergeabilityState: "settled",
    });
    expect((await read()).refData.merge_conflict).toBe("checking");
  }
  expect(
    await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "repository_mergeability_probe")),
  ).toHaveLength(1);
  await applyMergeabilityStatus(db, project, await read(), "mergeable", {
    prNumber: 42,
    targetBranch: "live-target",
    headSha: "a".repeat(40),
    evidence: "provider",
    mergeabilityState: "settled",
  });
  expect((await read()).refData.merge_conflict).toBe("false");
});

it.each([false, true])(
  "records an opted dead mergeability check only for its current episode (stale=%s)",
  async (stale) => {
    await applyMergeabilityStatus(db, project, await read(), "conflict", {
      prNumber: 42,
      targetBranch: "live-target",
      headSha: "a".repeat(40),
      evidence: "provider",
      mergeabilityState: "settled",
    });
    const [probe] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.effectKind, "repository_mergeability_probe"));
    if (!probe) throw new Error("missing mergeability probe");
    const leaseToken = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(taskEffects.id, probe.id));
    if (stale) {
      const { updateWebhookArtifactInTransaction } = await import("../helpers/forge-state");
      await db.transaction((tx) =>
        updateWebhookArtifactInTransaction(tx, artifact, "advance-probe-head", (data) =>
          withMergeabilityHead(data, { ...data, headSha: "b".repeat(40) }),
        ),
      );
    }
    await killEffect(db, { id: probe.id, leaseToken }, "private error", {
      stage: "mergeability_check",
      cause: "provider_unavailable",
      pushId: null,
    });
    expect(
      await db
        .select({ payload: events.payload })
        .from(events)
        .where(and(eq(events.taskId, probe.taskId), eq(events.eventType, "SystemExternalFailed"))),
    ).toEqual(
      stale
        ? []
        : [
            {
              payload: {
                type: "SystemExternalFailed",
                operation: "mergeability_check",
                reason:
                  "Could not verify mergeability. The forge did not respond after repeated retries. Check the forge's status, then retry",
              },
            },
          ],
    );
  },
);

it("head initialization invalidates inherited conflict even before the first provider read", () => {
  const original = {
    ...withMergeabilityHead({}, { headSha: "a".repeat(40) }, "main"),
    merge_conflict: "true",
    merge_conflict_err: "conflict",
  };
  const published = withMergeabilityHead(original, { ...original, headSha: "b".repeat(40) });
  expect(published.merge_conflict).toBe("checking");
  expect(published).not.toHaveProperty("merge_conflict_err");
  expect(mergeabilityEpisode(published)).toMatchObject({
    headSha: "b".repeat(40),
    checkingObserved: false,
  });
  expect(mergeabilityEpisode(published)?.generation).not.toBe(
    mergeabilityEpisode(original)?.generation,
  );
  expect(withMergeabilityHead(published, published)).toBe(published);
});

it("an old same-head episode cannot donate a checking witness to a new round", async () => {
  const sampled = await read();
  await applyMergeabilityStatus(db, project, sampled, "checking", {
    prNumber: 42,
    targetBranch: "live-target",
  });
  expect(
    await applyMergeabilityStatus(db, project, sampled, "checking", {
      prNumber: 42,
      targetBranch: "live-target",
      headSha: "a".repeat(40),
      evidence: "provider",
      mergeabilityState: "checking",
    }),
  ).toBe("fence_rejected");
  expect(mergeabilityEpisode((await read()).refData)?.checkingObserved).toBe(false);
});

it("a webhook conflict snapshot arms verification but cannot admit a conflict notice", async () => {
  await applyMergeabilityStatus(db, project, await read(), "conflict", {
    prNumber: 42,
    targetBranch: "live-target",
  });
  expect((await read()).refData.merge_conflict).toBe("checking");
  expect(
    await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
  ).toHaveLength(0);
});

it("head invalidation retains freshness without projecting checking when conflict nudges are disabled", async () => {
  await db.update(projects).set({ nudgeOnMergeConflict: false }).where(eq(projects.id, project.id));
  const { updateWebhookArtifactInTransaction } = await import("../helpers/forge-state");
  await db.transaction((tx) =>
    updateWebhookArtifactInTransaction(tx, artifact, "disabled-publication", (data) => ({
      ...data,
      headSha: "b".repeat(40),
      merge_conflict: "true",
      merge_conflict_err: "old conflict",
    })),
  );
  const current = await read();
  expect(current.refData).not.toHaveProperty("merge_conflict");
  expect(current.refData).not.toHaveProperty("merge_conflict_err");
  expect(mergeabilityEpisode(current.refData)).toMatchObject({
    headSha: "b".repeat(40),
    checkingObserved: false,
  });
});

it.each(["main", "feature"])(
  "%s push invalidates command-recovery evidence even when conflict nudges are disabled",
  async (branch) => {
    await db
      .update(projects)
      .set({ nudgeOnMergeConflict: false })
      .where(eq(projects.id, project.id));
    const before = await read();
    const episode = mergeabilityEpisode(before.refData);
    if (!episode) throw new Error("missing episode");
    await db
      .update(artifacts)
      .set({
        refData: { ...before.refData, mergeabilityEpisode: { ...episode, checkingObserved: true } },
      })
      .where(eq(artifacts.id, before.id));
    const { ingestPushInTransaction } = await import("@/server/integrations/forge/push-state");
    await db.transaction((tx) =>
      ingestPushInTransaction(
        tx,
        { ...project, nudgeOnMergeConflict: false, defaultBranch: "main" },
        branch,
      ),
    );
    const current = await read();
    expect(mergeabilityEpisode(current.refData)?.generation).not.toBe(episode.generation);
    expect(mergeabilityEpisode(current.refData)?.checkingObserved).toBe(false);
    expect(current.refData).not.toHaveProperty("merge_conflict");
    expect(
      await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
    ).toHaveLength(0);
  },
);

it("a clean provider observation invalidates an earlier checking witness", async () => {
  await applyMergeabilityStatus(db, project, await read(), "checking", {
    prNumber: 42,
    targetBranch: "live-target",
    headSha: "a".repeat(40),
    evidence: "provider",
    mergeabilityState: "checking",
  });
  expect(mergeabilityEpisode((await read()).refData)?.checkingObserved).toBe(true);
  await applyMergeabilityStatus(db, project, await read(), "mergeable", {
    prNumber: 42,
    targetBranch: "live-target",
    headSha: "a".repeat(40),
    evidence: "provider",
    mergeabilityState: "settled",
  });
  expect(mergeabilityEpisode((await read()).refData)?.checkingObserved).toBe(false);
  await applyMergeabilityStatus(db, project, await read(), "conflict", {
    prNumber: 42,
    targetBranch: "live-target",
    headSha: "a".repeat(40),
    evidence: "provider",
    mergeabilityState: "settled",
  });
  expect((await read()).refData.merge_conflict).toBe("checking");
  expect(mergeabilityEpisode((await read()).refData)?.probeId).toBeTypeOf("string");
  expect(
    await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
  ).toHaveLength(0);
});

it("a scheduled false GET cannot consume a checking witness acquired during its I/O", async () => {
  getPullRequestStatus.mockImplementationOnce(async () => {
    await applyMergeabilityStatus(db, project, await read(), "checking", {
      prNumber: 42,
      targetBranch: "live-target",
      headSha: "a".repeat(40),
      evidence: "provider",
      mergeabilityState: "checking",
    });
    return status(false);
  });
  const job = createMergeabilityRecheckJob(db, { now: () => now });
  const item = required(await job.claim(db, { limit: 1, now }));
  const outcome = await job.run(item);
  expect(outcome).toMatchObject({ next: later(6000) });
  await job.complete(item, outcome);
  const current = await read();
  expect(current.refData.merge_conflict).toBe("checking");
  expect(current.mergeabilityNextCheckAt).toEqual(later(6000));
  expect(mergeabilityEpisode(current.refData)?.checkingObserved).toBe(true);
  expect(mergeabilityEpisode(current.refData)?.probeId).toBeTypeOf("string");
  expect(
    await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
  ).toHaveLength(0);
  getPullRequestStatus.mockResolvedValue(status(false));
  const next = required(await job.claim(db, { limit: 1, now: later(6000) }));
  await job.complete(next, await job.run(next));
  expect((await read()).refData.merge_conflict).toBe("true");
  expect(
    await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
  ).toHaveLength(1);
});
