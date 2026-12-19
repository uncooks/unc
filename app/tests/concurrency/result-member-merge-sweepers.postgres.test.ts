import { assertReservedMemberMerge } from "../helpers/member-merge";
import { updateTaskPolicy, scaffoldTask } from "../helpers/fixtures";
import { withMergeabilityHead } from "@/server/engine/mergeability-state";
import { updateWebhookArtifactInTransaction } from "../helpers/forge-state";
import { GitProviderMergeRefusedError } from "@/server/git/errors";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  projects,
  events,
  resultMemberMergeCommands,
  artifacts,
  resultAttemptPublications,
  resultItems,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import {
  acceptAndMergeResultInTransaction,
  abandonMemberMergeClaim,
  handleResultMemberMergeEffect,
} from "@/server/engine/results/member-merge";
import {
  assertProviderDispatchLease,
  beginProviderDispatchLease,
  prepareProviderDispatchAccount,
  ProviderDispatchLeaseExpired,
  type ProviderDispatchLease,
} from "@/server/db/provider-dispatch-lease";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { createGitProviderForProject } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/schemas";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep, type RunEffectSweepResult } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { sweepExpiredLeases } from "@/server/task-state/effects/recovery";
import { must } from "../helpers/assert";
import { effectRetryClock } from "../helpers/effect-retry-clock";

import {
  barrier,
  withProviderLeaseClock,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(
    await original<typeof import("@/server/runtime/connection")>(),
  );
});
// Spy on the actual export so cached cyclic imports observe the same provider stub.
vi.mock("@/server/git/provider", async (original) => {
  const actual = await original<typeof import("@/server/git/provider")>();
  return {
    ...actual,
    createGitProviderForProject: vi.spyOn(actual, "createGitProviderForProject"),
  };
});
// Sweeps are started explicitly on independent sessions; publication kicks stay outside this race.
vi.mock("@/server/engine/background", async (original) => ({
  ...(await original<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));

describePostgres("member merge effect sweeper races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 108_700;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "member_merge_sweepers", schema: { kind: "app" } });
    [seed, first, second] = await Promise.all([
      env.session("merge seeder", { eager: true }),
      env.session("first merge sweeper", { eager: true }),
      env.session("second merge sweeper", { eager: true }),
    ]);
    setTestDb(seed.db);
    expect(new Set([seed.pid, first.pid, second.pid]).size).toBe(3);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function reserve() {
    taskNumber += 1;
    const seeded = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `merge-sweepers-${String(taskNumber)}`,
      coordinatorState: "working",
    });
    await seed.db
      .update(projects)
      .set({ forgeRepoId: "7" })
      .where(eq(projects.id, seeded.projectId));
    await updateTaskPolicy(seed.db, seeded.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const runtime = await createTestRuntime(seed.db, {
      accountId: seeded.accountId,
    });
    const branch = `merge-sweepers-${String(taskNumber)}`;
    const headSha = taskNumber.toString(16).padStart(40, "1");
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, branchName: branch })
      .where(eq(agents.id, seeded.coordinator.id));
    await seed.db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: headSha, branch, message: "Result head" },
    });
    const attempt = await commitResultSubmission(seed.db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `submit-${String(taskNumber)}`,
        summary: "Published Result",
        include: [],
      },
      repository: {
        kind: "repository_snapshot",
        branch,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    const [item] = await seed.db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attempt.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
        ),
      )
      .limit(1);
    const publicationId = ulid();
    const prId = `provider-pr-${String(taskNumber)}`;
    const prNumber = 5100 + taskNumber;
    const url = `https://github.com/o/r/pull/${String(prNumber)}`;
    await seed.db.insert(resultAttemptPublications).values({
      id: publicationId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: must(item, "primary item missing").id,
      provider: "github",
      providerPullRequestId: prId,
      providerPullRequestNumber: prNumber,
      providerPullRequestUrl: url,
      baseBranch: "main",
      headBranch: branch,
      submittedHeadSha: headSha,
      publicationCommandId: `publish-${String(taskNumber)}`,
      createdAt: new Date("2026-09-06T05:00:00.000Z"),
    });
    const admitted = await seed.db.transaction((tx) =>
      acceptAndMergeResultInTransaction(tx, {
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actorUserId: seeded.userId,
        commandId: `merge-${String(taskNumber)}`,
        resultPublicationId: publicationId,
      }),
    );
    assertReservedMemberMerge(admitted);
    expect(admitted.commandOutcome).toMatchObject({ state: "accepted_pending", replayed: false });
    const status = (state: "open" | "merged"): PullRequestStatus => ({
      id: prId,
      number: prNumber,
      state,
      webUrl: url,
      mergeable: true,
      headBranch: branch,
      headSha,
      mergeCommitSha: state === "merged" ? "d".repeat(40) : null,
      targetBranch: "main",
      mergedAt: state === "merged" ? "2026-09-06T06:00:00.000Z" : null,
    });
    return {
      effectId: must(admitted.effectId, "merge effect missing"),
      commandId: admitted.command.id,
      attemptId: attempt.attemptId,
      taskId: seeded.taskId,
      status,
    };
  }
  type Fixture = Awaited<ReturnType<typeof reserve>>;

  async function command(f: Fixture) {
    const [row] = await env.readCommitted<{
      state: string;
      provider_mutation_state: string;
      claim_token: string | null;
    }>(
      "SELECT state, provider_mutation_state, claim_token FROM result_member_merge_commands WHERE id = $1",
      [f.commandId],
    );
    return must(row, "merge command missing");
  }
  async function effect(f: Fixture) {
    const [row] = await env.readCommitted<{
      state: string;
      lease_token: string | null;
      attempts: number;
    }>("SELECT state, lease_token, attempts FROM task_effects WHERE id = $1", [f.effectId]);
    return must(row, "merge effect missing");
  }
  async function recover(f: Fixture) {
    await seed.query(
      "UPDATE task_effects SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1 AND state = 'leased'",
      [f.effectId],
    );
    await seed.query(
      "UPDATE result_member_merge_commands SET claim_expires_at = clock_timestamp() - interval '1 second', provider_call_deadline_at = clock_timestamp() - interval '1 second' WHERE id = $1 AND claim_token IS NOT NULL",
      [f.commandId],
    );
    expect(await sweepExpiredLeases(seed.db)).toMatchObject({
      inspected: 1,
      rearmed: 1,
      lostLease: 0,
    });
    await ready(f);
  }
  async function ready(f: Fixture) {
    expect(
      await rearmEffect(seed.db, f.effectId, { predicate: eq(taskEffects.state, "pending") }),
    ).toHaveLength(1);
  }
  async function sweep(session: PostgresSession, f: Fixture) {
    return runEffectSweep(session.db, {
      lane: "db",
      effectIds: [f.effectId],
      now: await effectRetryClock(session.db, { effectIds: [f.effectId] }),
    });
  }
  async function settledOnce(f: Fixture) {
    expect(await command(f)).toMatchObject({ state: "committed", claim_token: null });
    expect(await effect(f)).toMatchObject({ state: "succeeded", lease_token: null });
    expect(
      await env.readCommitted(
        "SELECT id FROM result_reviews WHERE attempt_id = $1 AND decision = 'provider_merge' AND state = 'committed'",
        [f.attemptId],
      ),
    ).toHaveLength(1);
    expect(
      await env.readCommitted(
        "SELECT id FROM provider_event_receipts WHERE project_id = (SELECT project_id FROM tasks WHERE id = $1) AND delivery_id = $2",
        [f.taskId, `provider-status:${f.commandId}`],
      ),
    ).toHaveLength(1);
    expect(
      await env.readCommitted(
        "SELECT id FROM task_effects WHERE effect_kind = 'result_member_merge' AND target = $1",
        [f.commandId],
      ),
    ).toHaveLength(1);
  }

  it("orders unsent abandonment before a fresh admission under the task lock", async () => {
    const f = await reserve();
    const held = barrier();
    const release = barrier();
    const abandoning = first.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      held.release();
      await release.wait;
      // The root helper joins the enclosing transaction's task publication.
      await abandonMemberMergeClaim(tx as never as typeof first.db, f.commandId, null);
    });
    const abandoned = Promise.allSettled([abandoning]);
    await held.wait;
    const [row] = await seed.db
      .select()
      .from(resultMemberMergeCommands)
      .where(eq(resultMemberMergeCommands.id, f.commandId));
    if (!row) throw new Error("missing original command");
    const admitting = second.db.transaction((tx) =>
      acceptAndMergeResultInTransaction(tx, {
        projectId: row.projectId,
        taskId: row.taskId,
        resultId: row.resultId,
        attemptId: row.attemptId,
        actorUserId: row.actorUserId,
        resultPublicationId: row.resultPublicationId ?? undefined,
        commandId: "fresh-after-abandon",
      }),
    );
    const admitted = Promise.allSettled([admitting]);
    try {
      await env.waitUntilBlocked(second, { operation: admitting });
      release.release();
      await abandoning;
      const next = await admitting;
      assertReservedMemberMerge(next);
      expect(next.command.id).not.toBe(f.commandId);
      expect(next.effectId).not.toBe(f.effectId);
      expect(await command(f)).toMatchObject({
        state: "abandoned",
        provider_mutation_state: "not_started",
      });
    } finally {
      release.release();
      await abandoned;
      await admitted;
    }
  });

  it("excludes the live second sweeper and fences a stale GET after lease takeover", async () => {
    const f = await reserve();
    const entered = barrier();
    const getGate = barrier();
    const getPullRequestStatus = vi.fn(async () => {
      if (getPullRequestStatus.mock.calls.length === 1) {
        entered.release();
        await getGate.wait;
      }
      return f.status("open");
    });
    const mergePullRequest = vi.fn().mockResolvedValue(f.status("merged"));
    vi.mocked(createGitProviderForProject).mockReturnValue({
      getPullRequestStatus,
      mergePullRequest,
    } as never);
    const firstRun = sweep(first, f);
    const firstSettled = Promise.allSettled([firstRun]);
    try {
      await Promise.race([
        entered.wait,
        firstRun.then(() => {
          throw new Error("first sweeper settled before the status GET");
        }),
      ]);
      expect(await settleState(firstRun)).toBe("pending");
      const oldEffect = await effect(f);
      const oldCommand = await command(f);
      expect(oldEffect).toMatchObject({ state: "leased", attempts: 1 });
      expect(oldEffect.lease_token).toBeTypeOf("string");
      expect(oldCommand).toMatchObject({
        state: "pending",
        provider_mutation_state: "not_started",
      });
      expect(oldCommand.claim_token).toBeTypeOf("string");
      expect(await sweep(second, f)).toMatchObject({ claimed: 0 });
      expect(mergePullRequest).not.toHaveBeenCalled();
      await recover(f);
      expect(await sweep(second, f)).toMatchObject({ claimed: 1, completed: 1, lostLease: 0 });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await settleState(firstRun)).toBe("pending");
      getGate.release();
      expect(await firstRun).toMatchObject({ claimed: 1, completed: 0, lostLease: 1 });
      await settledOnce(f);
      expect(await effect(f)).toMatchObject({ attempts: 2 });
      expect(mergePullRequest).toHaveBeenCalledTimes(1);
      expect(await sweep(first, f)).toMatchObject({ claimed: 0 });
    } finally {
      getGate.release();
      await firstSettled;
    }
  }, 60_000);

  it.each(["dispatched", "ambiguous"] as const)(
    "recovery of %s only reads status and never repeats PUT",
    async (mutation) => {
      const f = await reserve();
      const putEntered = barrier();
      const putGate = barrier();
      const getPullRequestStatus = vi.fn().mockResolvedValue(f.status("open"));
      const mergePullRequest = vi.fn(async () => {
        putEntered.release();
        await putGate.wait;
        if (mutation === "ambiguous") throw new Error("provider response lost");
        return f.status("merged");
      });
      vi.mocked(createGitProviderForProject).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const firstRun: Promise<RunEffectSweepResult> = sweep(first, f);
      const firstSettled = Promise.allSettled([firstRun]);
      try {
        await Promise.race([
          putEntered.wait,
          firstRun.then(() => {
            throw new Error("first sweeper settled before the provider PUT");
          }),
        ]);
        expect(await command(f)).toMatchObject({
          state: "pending",
          provider_mutation_state: "dispatched",
        });
        if (mutation === "ambiguous") {
          putGate.release();
          expect(await firstRun).toMatchObject({ claimed: 1, failed: 1 });
          expect(await command(f)).toMatchObject({
            provider_mutation_state: "ambiguous",
            claim_token: null,
          });
          await ready(f);
          expect(
            await claimEffects(first.db, {
              effectIds: [f.effectId],
              limit: 1,
              now: await effectRetryClock(first.db, { effectIds: [f.effectId] }),
            }),
          ).toHaveLength(1);
        }
        await recover(f);
        expect(await sweep(second, f)).toMatchObject({ claimed: 1, completed: 0, failed: 1 });
        expect(await command(f)).toMatchObject({ provider_mutation_state: mutation });
        expect(getPullRequestStatus).toHaveBeenCalledTimes(2);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        putGate.release();
        if (mutation === "dispatched")
          expect(await firstRun).toMatchObject({ claimed: 1, completed: 0, lostLease: 1 });
        else await firstRun;
        getPullRequestStatus.mockResolvedValue(f.status("merged"));
        await ready(f);
        const finishes = await Promise.all([sweep(first, f), sweep(second, f)]);
        expect(finishes.reduce((n, result) => n + result.claimed, 0)).toBe(1);
        expect(finishes.reduce((n, result) => n + result.completed, 0)).toBe(1);
        await settledOnce(f);
        expect(mergePullRequest).toHaveBeenCalledTimes(1);
        expect(await sweep(second, f)).toMatchObject({ claimed: 0 });
      } finally {
        putGate.release();
        await firstSettled;
      }
    },
    60_000,
  );

  it.each(["dispatched", "ambiguous"] as const)(
    "dispatch lease precision classifies %s member starts within one millisecond",
    async (mutation) => {
      const f = await reserve();
      const entered = barrier();
      const proceed = barrier();
      const stop = new Error("precision fixture stops before provider merge");
      const getPullRequestStatus = vi.fn().mockResolvedValue(f.status("open"));
      const mergePullRequest = vi.fn(() => Promise.reject(new Error("unexpected precision PUT")));
      vi.mocked(createGitProviderForProject).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest,
      } as never);
      const effectClaim = must(
        (
          await claimEffects(first.db, {
            lane: "db",
            effectIds: [f.effectId],
            limit: 1,
            now: await effectRetryClock(first.db, { effectIds: [f.effectId] }),
          })
        )[0],
        "precision member effect claim missing",
      );
      const run = handleResultMemberMergeEffect(first.db, effectClaim, {
        afterCommandClaimed: async () => {
          entered.release();
          await proceed.wait;
          throw stop;
        },
      });
      const settled = Promise.allSettled([run]);
      try {
        await Promise.race([
          entered.wait,
          run.then(() => {
            throw new Error("member precision handler settled before its claimed-command hook");
          }),
        ]);
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
        expect(mergePullRequest).not.toHaveBeenCalled();
        const token = must((await command(f)).claim_token, "real member command token missing");
        const scope = must(
          (
            await env.readCommitted<{ accountId: string; projectId: string }>(
              `SELECT p.account_id AS "accountId", t.project_id AS "projectId"
                 FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = $1`,
              [f.taskId],
            )
          )[0],
          "member precision scope missing",
        );
        const withOwner = <T>(body: (tx: Tx) => Promise<T>) =>
          second.db.transaction(async (tx) => {
            await prepareProviderDispatchAccount(tx, scope.accountId);
            await lockNormalWorkProjects(tx, [scope.projectId]);
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.taskId))
              .for(TASK_ROW_LOCK);
            return body(tx);
          });
        const actualLease = await withOwner((tx) =>
          beginProviderDispatchLease(
            tx,
            { kind: "member_merge", id: f.commandId, claimToken: token },
            120_000,
          ),
        );
        expect(actualLease.startedAt).toMatch(/\.\d{6}Z$/);
        expect(actualLease.deadlineAt).toMatch(/\.\d{6}Z$/);
        const assertLease = (lease: ProviderDispatchLease, at?: string) =>
          withOwner((tx) =>
            at === undefined
              ? assertProviderDispatchLease(tx, lease, scope)
              : withProviderLeaseClock(tx, at, () => assertProviderDispatchLease(tx, lease, scope)),
          );

        // Controlled journal-time fixtures only: the command and claim are real,
        // but this dispatch marker does not assert that a provider PUT occurred.
        // Exact timestamps stay in DB text/SQL; there is no fake production clock.
        const timing = must(
          (
            await seed.query<{
              started_at: string;
              deadline_at: string;
              recovery_started_at: string;
              recovery_deadline_at: string;
              dispatched_at: string;
              equality_deadline_at: string;
              high_water: string;
              same_millisecond: boolean;
              expired_started_at: string;
              expired_deadline_at: string;
            }>(
              `WITH origin AS MATERIALIZED (
                 SELECT date_trunc('second', clock_timestamp()) - interval '1 second' AS at
               ), changed AS (
                 UPDATE result_member_merge_commands
                    SET provider_dispatch_started_at = origin.at + interval '0.123100 seconds',
                        provider_dispatch_lease_until = origin.at + interval '125.123100 seconds',
                        provider_mutation_state = $3,
                        provider_mutation_dispatched_at = origin.at + interval '0.123500 seconds',
                        provider_mutation_ambiguous_at = CASE WHEN $3 = 'ambiguous'
                          THEN origin.at + interval '0.123700 seconds' ELSE NULL END
                   FROM origin
                  WHERE id = $1 AND claim_token = $2 AND state = 'pending'
                    AND provider_mutation_state = 'not_started'
                    AND review_id IS NULL AND accepted_head_sha IS NULL AND merge_sha IS NULL
                  RETURNING provider_dispatch_started_at AS start,
                            provider_mutation_dispatched_at AS dispatch,
                            provider_dispatch_lease_until AS high_water
               ) SELECT
                 to_char(start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at,
                 to_char((start + interval '120 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deadline_at,
                 to_char((dispatch + interval '0.000400 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovery_started_at,
                 to_char((dispatch + interval '60.000400 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recovery_deadline_at,
                 to_char(dispatch AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS dispatched_at,
                 to_char((dispatch + interval '60 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS equality_deadline_at,
                 to_char(high_water AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS high_water,
                 date_trunc('milliseconds', start) = date_trunc('milliseconds', dispatch)
                   AND date_trunc('milliseconds', dispatch) = date_trunc('milliseconds', dispatch + interval '0.000400 seconds') AS same_millisecond,
                 to_char((start - interval '2 seconds') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_started_at,
                 to_char((start - interval '1 second') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_deadline_at
                 FROM changed`,
              [f.commandId, token, mutation],
            )
          )[0],
          "controlled member timing missing",
        );
        expect(timing.same_millisecond).toBe(true);
        expect(timing.started_at).toMatch(/\.123100Z$/);
        expect(timing.dispatched_at).toMatch(/\.123500Z$/);
        expect(timing.recovery_started_at).toMatch(/\.123900Z$/);
        const a: ProviderDispatchLease = {
          ...actualLease,
          startedAt: timing.started_at,
          deadlineAt: timing.deadline_at,
        };
        expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: false });
        expect(
          await seed.query<{ id: string }>(
            `UPDATE result_member_merge_commands SET provider_dispatch_started_at = $2::timestamptz
              WHERE id = $1 AND claim_token = $3 RETURNING id`,
            [f.commandId, timing.recovery_started_at, token],
          ),
        ).toEqual([{ id: f.commandId }]);
        expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: false });
        expect(
          await assertLease({
            ...a,
            startedAt: timing.recovery_started_at,
            deadlineAt: timing.recovery_deadline_at,
          }),
        ).toMatchObject({ original: true, freshActionStep: false });
        expect(
          await assertLease({
            ...a,
            startedAt: timing.dispatched_at,
            deadlineAt: timing.equality_deadline_at,
          }),
        ).toMatchObject({ original: false, freshActionStep: false });
        if (a.owner.kind !== "member_merge") throw new Error("member precision owner mismatch");
        await expect(
          assertLease({ ...a, owner: { ...a.owner, claimToken: ulid() } }),
        ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
        await expect(assertLease({ ...a, projectId: `other-${ulid()}` })).rejects.toBeInstanceOf(
          ProviderDispatchLeaseExpired,
        );
        await expect(assertLease({ ...a, deadlineAt: a.startedAt })).rejects.toBeInstanceOf(
          ProviderDispatchLeaseExpired,
        );
        await expect(
          assertLease({
            ...a,
            startedAt: timing.expired_started_at,
            deadlineAt: timing.expired_deadline_at,
          }),
        ).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);

        const shorter = await withOwner((tx) => beginProviderDispatchLease(tx, a.owner, 1_000));
        expect(shorter.startedAt).toMatch(/\.\d{6}Z$/);
        expect(shorter.deadlineAt).toMatch(/\.\d{6}Z$/);
        expect(
          await env.readCommitted<{
            exact_start: boolean;
            exact_duration: boolean;
            earlier_deadline: boolean;
            later_start: boolean;
            high_water: string;
            state: string;
            provider_mutation_state: string;
            review_id: string | null;
            accepted_head_sha: string | null;
            merge_sha: string | null;
          }>(
            `SELECT provider_dispatch_started_at = $2::timestamptz AS exact_start,
                    $3::timestamptz - $2::timestamptz = interval '1 second' AS exact_duration,
                    $3::timestamptz < $4::timestamptz AS earlier_deadline,
                    provider_dispatch_started_at > $5::timestamptz AS later_start,
                    to_char(provider_dispatch_lease_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS high_water,
                    state, provider_mutation_state, review_id, accepted_head_sha, merge_sha
               FROM result_member_merge_commands WHERE id = $1`,
            [f.commandId, shorter.startedAt, shorter.deadlineAt, a.deadlineAt, a.startedAt],
          ),
        ).toEqual([
          {
            exact_start: true,
            exact_duration: true,
            earlier_deadline: true,
            later_start: true,
            high_water: timing.high_water,
            state: "pending",
            provider_mutation_state: mutation,
            review_id: null,
            accepted_head_sha: null,
            merge_sha: null,
          },
        ]);
        expect(await assertLease(a)).toMatchObject({ original: false, freshActionStep: false });
        expect(await assertLease(shorter, shorter.startedAt)).toMatchObject({
          original: true,
          freshActionStep: false,
        });
        expect(
          await seed.query<{ id: string }>(
            `UPDATE result_member_merge_commands
                SET claim_expires_at = clock_timestamp() - interval '1 second'
              WHERE id = $1 AND claim_token = $2 RETURNING id`,
            [f.commandId, token],
          ),
        ).toEqual([{ id: f.commandId }]);
        await expect(assertLease(a)).rejects.toBeInstanceOf(ProviderDispatchLeaseExpired);
      } finally {
        // Always unpark and consume the real handler; the sentinel precedes PUT.
        proceed.release();
        await settled;
      }
      expect(await run).toMatchObject({ outcome: "retryable" });
      expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
      expect(mergePullRequest).not.toHaveBeenCalled();
    },
    60_000,
  );
  it("rolls back refusal and conflict together while a repaired-head writer waits on the task", async () => {
    const f = await reserve();
    const status = { ...f.status("open"), mergeable: false };
    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(and(eq(agents.taskId, f.taskId), eq(agents.wireName, "coordinator")));
    const [artifact] = await seed.db
      .insert(artifacts)
      .values({
        seq: 2,
        id: ulid(),
        taskId: f.taskId,
        agentId: must(coordinator, "coordinator").id,
        type: "pr",
        title: "Published PR",
        prNumber: status.number,
        prUrl: status.webUrl,
        refData: withMergeabilityHead(
          {},
          {
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
            headSha: status.headSha,
            headBranch: status.headBranch,
            providerId: status.id,
          },
          "main",
        ),
      })
      .returning();
    const pr = must(artifact, "PR");
    vi.mocked(createGitProviderForProject).mockReturnValue({
      getPullRequestStatus: vi.fn().mockResolvedValue(status),
      mergePullRequest: vi
        .fn()
        .mockRejectedValue(new GitProviderMergeRefusedError("conflict", 405, "conflict")),
    } as never);
    const entered = barrier(),
      release = barrier();
    const wrapped = rollbackBeforeCommit(first.db, async (tx) => {
      const [command] = await tx
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.id, f.commandId));
      if (command?.state !== "rejected") return false;
      const [projection] = await tx.select().from(artifacts).where(eq(artifacts.id, pr.id));
      expect(projection?.refData.merge_conflict).toBe("true");
      expect(
        await tx
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "WebhookMergeConflict"))),
      ).toHaveLength(1);
      entered.release();
      await release.wait;
      return true;
    });
    const merging = runEffectSweep(wrapped, {
      lane: "db",
      effectIds: [f.effectId],
      now: await effectRetryClock(first.db, { effectIds: [f.effectId] }),
    });
    await entered.wait;
    let writing: Promise<boolean> | undefined;
    try {
      expect(await command(f)).toMatchObject({ state: "pending" });
      expect(
        await seed.db
          .select()
          .from(events)
          .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "WebhookMergeConflict"))),
      ).toHaveLength(0);
      writing = second.db.transaction((tx) =>
        updateWebhookArtifactInTransaction(tx, pr, "repaired-publication", (data) => ({
          ...data,
          headSha: "b".repeat(40),
        })),
      );
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    } finally {
      release.release();
      await Promise.allSettled([merging, writing]);
    }
    expect(await command(f)).toMatchObject({ state: "pending" });
    expect(
      await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "WebhookMergeConflict"))),
    ).toHaveLength(0);
    const [current] = await seed.db.select().from(artifacts).where(eq(artifacts.id, pr.id));
    expect(current?.refData).toMatchObject({ headSha: "b".repeat(40), merge_conflict: "checking" });
  }, 60000);
});
