import { forgeDueAdmission } from "@/server/git/forge-retry";
import { forgeDueSuppressedSql } from "@/server/git/forge-due-sql";
import { externalCauseGate, externalFailureReport } from "@/server/external-failure";
import { GitProviderError } from "@/server/git/errors";
import {
  externalFailureCauses,
  artifacts,
  projects,
  taskEffects,
  events,
  taskResults,
  resultAttempts,
  resultMemberMergeCommands,
  runtimes,
} from "@/server/db/schema";
import { runMergeabilityRecheck } from "@/server/engine/mergeability-recheck";
import { projectRepoSelection } from "@/server/engine/repo";
import type { PullRequestStatus } from "@/server/git/provider-types";
import {
  applyMergeabilityStatus,
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "../helpers/forge-state";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import {
  authorityForRuntime,
  isRuntimeConnected,
  localReadySessions,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { armMergeabilityProbe, handleMergeabilityProbe } from "@/server/engine/mergeability-probe";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { mergeabilityEpisode, withMergeabilityHead } from "@/server/engine/mergeability-state";

import { must } from "../helpers/assert";
import { EffectOriginConflictError } from "@/server/task-state/effects/arm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";

import { claimDueRows, completeDueRow } from "@/server/scheduler/due-work";
import { mergeabilityRecheckColumns } from "@/server/scheduler/due-work-jobs";

import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const inspection = vi.hoisted(() =>
  vi.fn<typeof import("@/server/engine/repo-runtime").sendRepoRuntimeCommand>(),
);
vi.mock("@/server/engine/repo-runtime", async (original) => ({
  ...(await original<typeof import("@/server/engine/repo-runtime")>()),
  resolveRepoRuntimeTarget: () =>
    Promise.resolve({ outcome: "available", target: { runtimeId: "probe-runtime" } }),
  sendRepoRuntimeCommand: inspection,
}));
vi.mock("@/server/engine/repo-fetch", () => ({ sendTaskFetchRepo: () => Promise.resolve() }));
vi.mock("@/server/git/credentials", async (original) => ({
  ...(await original<typeof import("@/server/git/credentials")>()),
  resolveGitCredential: () => Promise.resolve({}),
}));

const getPullRequestStatus = vi.hoisted(() => vi.fn<() => Promise<PullRequestStatus>>());
vi.mock("@/server/git/provider", async () => {
  const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
  const unexpected = () => {
    throw new Error("Unexpected repository provider factory in mergeability fixture");
  };
  return {
    RuntimeRequiredError,
    RuntimeGitProvider: vi.fn(unexpected),
    createGitProviderForProject: vi.fn(unexpected),
    createGitProviderForSnapshot: vi.fn(unexpected),
    createGitlabHostProvider: vi.fn(unexpected),
    prepareForgeRuntimeProvider: () => ({ getPullRequestStatus }),
  };
});
function required<T>(rows: T[]): T {
  if (!rows[0]) throw new Error("row missing");
  return rows[0];
}

beforeEach(() => {
  inspection.mockReset();
  resetRuntimeConnectionsForTests();
});
afterEach(resetRuntimeConnectionsForTests);

async function connectProbeRuntime(db: PostgresSession["db"], accountId: string) {
  const { runtimeId } = await createTestRuntime(db, {
    id: "probe-runtime",
    accountId: accountId,
  });
  const authority = registerStubRuntimeSocket(runtimeId, []);
  const session = await connectTestRuntime(db, runtimeId, { session: authority });
  expect(authorityForRuntime(runtimeId)).toMatchObject(session);
  expect(isRuntimeConnected(runtimeId)).toBe(true);
  expect(localReadySessions()).toContainEqual(session);

  const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
  expect(runtime).toMatchObject({
    status: "connected",
    activeConnectionId: session.connectionId,
    activeConnectionSeq: session.activeConnectionSeq,
  });
}

describePostgres("mergeability due settlement against webhook projection", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let due: PostgresSession;
  let webhook: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "mergeability-due", schema: { kind: "app" } });
    seed = await env.session("seed");
    due = await env.session("due");
    webhook = await env.session("webhook");
    for (const session of [due, webhook]) await session.query("SET statement_timeout = '10s'");
    getPullRequestStatus.mockReset();
  }, 180000);
  afterEach(async () => {
    await env.destroy();
  });

  it("keeps domain retry history out of the external episode and suppression", async () => {
    const fixture = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db
      .update(projects)
      .set({ forgeRepoId: "7" })
      .where(eq(projects.id, fixture.projectId));
    const now = new Date();
    const domainStart = new Date(now.getTime() - 86_400_001);
    const artifact = required(
      await seed.db
        .insert(artifacts)
        .values({
          seq: 1,
          id: ulid(),
          taskId: fixture.taskId,
          agentId: fixture.coordinator.id,
          type: "pr",
          title: "PR",
          prNumber: 42,
          refData: {},
          mergeabilityRetryFirstFailedAt: domainStart,
          mergeabilityRetryLastError: "domain_retry",
          mergeabilityClaimToken: "domain-lease",
          mergeabilityClaimUntil: new Date(now.getTime() + 60_000),
        })
        .returning(),
    );
    const admission = must(
      await forgeDueAdmission(due.db, "artifacts", artifact.id, now),
      "admission",
    );
    expect(admission.firstFailedAt).toBeNull();
    expect(await seed.db.select().from(externalFailureCauses)).toEqual([]);
    const [observation] = await seed.db
      .select({
        suppressed: forgeDueSuppressedSql("artifacts", sql`${artifact.id}`, now),
      })
      .from(artifacts)
      .where(eq(artifacts.id, artifact.id));
    expect(observation?.suppressed).toBe(false);
    await seed.db
      .update(artifacts)
      .set({
        mergeabilityClaimToken: null,
        mergeabilityClaimUntil: null,
        mergeabilityNextCheckAt: now,
      })
      .where(eq(artifacts.id, artifact.id));
    expect(await claimDueRows(due.db, { ...mergeabilityRecheckColumns, now, limit: 1 })).toEqual(
      [],
    );
    expect(await seed.db.select().from(externalFailureCauses)).toEqual([]);
    await seed.db
      .update(artifacts)
      .set({
        mergeabilityClaimToken: "domain-lease",
        mergeabilityClaimUntil: new Date(now.getTime() + 60_000),
      })
      .where(eq(artifacts.id, artifact.id));
    expect(
      await completeDueRow(due.db, {
        ...mergeabilityRecheckColumns,
        id: artifact.id,
        token: "domain-lease",
        now,
        outcome: {
          retryable: "unknown_local_error",
          external: externalFailureReport(admission, new Error("local failure")),
        },
      }),
    ).toBe(true);
    expect(await seed.db.select().from(externalFailureCauses)).toEqual([]);
    const [localRetry] = await seed.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, artifact.id));
    expect(localRetry?.mergeabilityRetryFirstFailedAt).toEqual(domainStart);
    await seed.db
      .update(artifacts)
      .set({ mergeabilityClaimToken: "domain-lease" })
      .where(eq(artifacts.id, artifact.id));
    expect(
      await completeDueRow(due.db, {
        ...mergeabilityRecheckColumns,
        id: artifact.id,
        token: "domain-lease",
        now,
        outcome: {
          retryable: "provider_transient",
          external: externalFailureReport(
            admission,
            new GitProviderError("private", 503, "transient"),
          ),
        },
      }),
    ).toBe(true);
    const causes = await seed.db.select().from(externalFailureCauses);
    expect(causes).toHaveLength(1);
    expect(causes[0]).toMatchObject({ firstFailedAt: now, blockedAt: null });
    const [retried] = await seed.db.select().from(artifacts).where(eq(artifacts.id, artifact.id));
    expect(retried?.mergeabilityRetryFirstFailedAt).toEqual(now);
    expect(
      (
        await externalCauseGate(due.db, admission.key, {
          now: new Date(now.getTime() + 86_400_000),
        })
      ).blocked,
    ).toBe(true);
  });

  it("a concurrent checking webhook waits for settlement and commits fresh demand without deadlock", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
    const project = required(
      await seed.db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId)),
    );
    const now = required(
      await seed.query<{ now: Date }>(
        "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
      ),
    ).now;
    const artifact = required(
      await seed.db
        .insert(artifacts)
        .values({
          seq: 2,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "PR",
          prNumber: 42,
          refData: withMergeabilityHead(
            {},
            {
              repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
              headSha: "a".repeat(40),
              providerId: "123",
              headBranch: "feature",
            },
            "main",
          ),
          mergeabilityNextCheckAt: now,
        })
        .returning(),
    );
    const claimed = required(
      await claimDueRows(due.db, { ...mergeabilityRecheckColumns, now, limit: 1 }),
    );
    const readStarted = barrier();
    const releaseRead = barrier();
    getPullRequestStatus.mockImplementation(async () => {
      readStarted.release();
      await releaseRead.wait;
      return {
        id: "123",
        number: 42,
        state: "open",
        webUrl: "https://github.com/o/r/pull/42",
        mergeable: true,
        headBranch: "feature",
        headSha: "a".repeat(40),
        mergeCommitSha: null,
        targetBranch: "main",
        mergedAt: null,
      };
    });
    // Gate the state-application transaction that owns settlement.
    const gate = gateBeforeCommit(due, [], "result");
    const settling = runMergeabilityRecheck(gate.db, claimed, now);
    void settling.catch(() => undefined);
    let projecting: Promise<string> | undefined;
    try {
      await Promise.race([
        readStarted.wait,
        settling.then(() => {
          throw new Error("recheck settled before provider read");
        }),
      ]);
      releaseRead.release();
      await gate.entered;
      projecting = applyMergeabilityStatus(webhook.db, project, artifact, "checking", {
        prNumber: 42,
        targetBranch: "main",
      });
      void projecting.catch(() => undefined);
      expect(await env.waitUntilBlocked(webhook, { operation: projecting })).toContain(due.pid);
      expect(await settleState(projecting)).toBe("pending");
    } finally {
      releaseRead.release();
      gate.release();
      await Promise.allSettled([settling, projecting]);
    }
    const settled = await settling;
    expect(settled).toEqual({ next: null, externalSuccesses: settled.externalSuccesses });
    expect(settled.externalSuccesses?.map(({ key }) => key.workKind)).toEqual([
      "forge_mergeability_read:getPullRequest",
    ]);
    expect(await projecting).toBe("applied");
    await completeDueRow(due.db, {
      ...mergeabilityRecheckColumns,
      id: artifact.id,
      token: must(claimed.mergeabilityClaimToken, "claim token"),
      nextDueAt: null,
    });
    const row = required(
      await seed.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
    );
    expect(row).toMatchObject({
      refData: { merge_conflict: "checking" },
      mergeabilityCheckAttempts: 0,
      mergeabilityClaimToken: null,
    });
    expect(row.mergeabilityNextCheckAt).not.toBeNull();
  });
  it.each([
    { settlement: "mergeable", lateStatus: "checking" },
    { settlement: "mergeable", lateStatus: "conflict" },
    { settlement: "conflict", lateStatus: "checking" },
    { settlement: "conflict", lateStatus: "mergeable" },
  ] as const)(
    "$settlement commit fences an older $lateStatus observation waiting on its task lock",
    async ({ settlement, lateStatus }) => {
      const s = await scaffoldTask(seed.db, { withWorker: false });
      await seed.db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      const project = required(
        await seed.db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId)),
      );
      const artifact = required(
        await seed.db
          .insert(artifacts)
          .values({
            seq: 3,
            id: ulid(),
            taskId: s.taskId,
            agentId: s.coordinator.id,
            type: "pr",
            title: "PR",
            prNumber: 42,
            refData: withMergeabilityHead(
              {},
              {
                repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
                headSha: "a".repeat(40),
                providerId: "123",
                headBranch: "feature",
              },
              "main",
            ),
          })
          .returning(),
      );
      const payload = {
        prNumber: 42,
        targetBranch: "main",
        headSha: "a".repeat(40),
        evidence: "provider" as const,
      };
      await applyMergeabilityStatus(seed.db, project, artifact, "checking", {
        ...payload,
        mergeabilityState: "checking",
      });
      const snapshot = required(
        await seed.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
      );
      const gate = gateBeforeCommit(due);
      const settling = applyMergeabilityStatus(gate.db, project, snapshot, settlement, {
        ...payload,
        mergeabilityState: "settled",
      });
      let stale: Promise<string> | undefined;
      const settlingDone = Promise.allSettled([settling]);
      try {
        await gate.entered;
        stale = applyMergeabilityStatus(webhook.db, project, snapshot, lateStatus, {
          ...payload,
          mergeabilityState: lateStatus === "checking" ? "checking" : "settled",
        });
        const staleDone = Promise.allSettled([stale]);
        expect(await env.waitUntilBlocked(webhook)).toContain(due.pid);
        expect(await settleState(stale)).toBe("pending");
        gate.release();
        await staleDone;
      } finally {
        gate.release();
        await settlingDone;
        await Promise.allSettled([stale]);
      }
      expect(await settling).toBe("applied");
      expect(await stale).toBe("fence_rejected");
      const current = required(
        await seed.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
      );
      expect(current.refData).toMatchObject({
        merge_conflict: settlement === "mergeable" ? "false" : "true",
        mergeabilityEpisode: { checkingObserved: settlement === "conflict" },
      });
      expect(current.mergeabilityNextCheckAt).toBeNull();
      await applyMergeabilityStatus(seed.db, project, current, "conflict", {
        ...payload,
        mergeabilityState: "settled",
      });
      expect(
        await seed.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(settlement === "mergeable" ? 0 : 1);
      expect(
        await seed.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "repository_mergeability_probe")),
      ).toHaveLength(settlement === "mergeable" ? 1 : 0);
    },
  );
  it("a false read waiting behind the first checking witness still requires Git verification", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
    const project = required(
      await seed.db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId)),
    );
    const snapshot = required(
      await seed.db
        .insert(artifacts)
        .values({
          seq: 4,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "PR",
          prNumber: 42,
          refData: withMergeabilityHead(
            {},
            {
              repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
              headSha: "a".repeat(40),
              headBranch: "feature",
              providerId: "123",
            },
            "main",
          ),
        })
        .returning(),
    );
    const payload = {
      prNumber: 42,
      targetBranch: "main",
      headSha: "a".repeat(40),
      evidence: "provider" as const,
    };
    const gate = gateBeforeCommit(due);
    const checking = applyMergeabilityStatus(gate.db, project, snapshot, "checking", {
      ...payload,
      mergeabilityState: "checking",
    });
    const checkingDone = Promise.allSettled([checking]);
    let stale: Promise<string> | undefined;
    try {
      await gate.entered;
      stale = applyMergeabilityStatus(webhook.db, project, snapshot, "conflict", {
        ...payload,
        mergeabilityState: "settled",
      });
      const staleDone = Promise.allSettled([stale]);
      expect(await env.waitUntilBlocked(webhook)).toContain(due.pid);
      expect(await settleState(stale)).toBe("pending");
      gate.release();
      await staleDone;
    } finally {
      gate.release();
      await checkingDone;
      await Promise.allSettled([stale]);
    }
    const current = required(
      await seed.db.select().from(artifacts).where(eq(artifacts.id, snapshot.id)),
    );
    expect(current.refData).toMatchObject({
      merge_conflict: "checking",
      mergeabilityEpisode: { checkingObserved: true },
    });
    expect(
      await seed.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
    ).toHaveLength(0);
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "repository_mergeability_probe")),
    ).toHaveLength(1);
    await applyMergeabilityStatus(seed.db, project, current, "conflict", {
      ...payload,
      mergeabilityState: "settled",
    });
    expect(
      await seed.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
    ).toHaveLength(1);
  });
});

describePostgres("mergeability freshness versus committed head writers", () => {
  it.each([false, true])(
    "discards an in-flight read after a new %s head/round",
    async (changedHead) => {
      const env = await createPostgresTestEnv({
        label: "mergeability-head-fence",
        schema: { kind: "app" },
      });
      const writer = await env.session("head-writer");
      const reader = await env.session("provider-reader");
      try {
        const s = await scaffoldTask(writer.db, { withWorker: false });
        await writer.db
          .update(projects)
          .set({ forgeRepoId: "7" })
          .where(eq(projects.id, s.projectId));
        const [project] = await writer.db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId));
        if (!project) throw new Error("project missing");
        const now = new Date();
        const [artifact] = await writer.db
          .insert(artifacts)
          .values({
            seq: 5,
            id: ulid(),
            taskId: s.taskId,
            agentId: s.coordinator.id,
            type: "pr",
            title: "PR",
            prNumber: 42,
            refData: withMergeabilityHead(
              {},
              {
                repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
                headSha: "a".repeat(40),
                headBranch: "feature",
                providerId: "123",
              },
              "main",
            ),
            mergeabilityNextCheckAt: new Date(now.getTime() - 1000),
          })
          .returning();
        if (!artifact) throw new Error("artifact missing");
        const claimed = required(
          await claimDueRows(reader.db, { ...mergeabilityRecheckColumns, now, limit: 1 }),
        );
        const started = barrier(),
          release = barrier();
        getPullRequestStatus.mockImplementation(async () => {
          started.release();
          await release.wait;
          return {
            id: "123",
            number: 42,
            state: "open",
            webUrl: "https://github.com/o/r/pull/42",
            mergeable: true,
            mergeabilityState: "settled",
            headBranch: "feature",
            headSha: "a".repeat(40),
            targetBranch: "main",
            mergedAt: null,
            mergeCommitSha: null,
          };
        });
        const pending = runMergeabilityRecheck(reader.db, claimed, now);
        await started.wait;
        try {
          if (changedHead) {
            const { updateWebhookArtifactInTransaction } = await import("../helpers/forge-state");
            await writer.db.transaction((tx) =>
              updateWebhookArtifactInTransaction(
                tx,
                artifact,
                "publication-head",
                (data) => ({ ...data, headSha: "b".repeat(40) }),
                undefined,
                undefined,
                productionTaskEntityMutationBoundary(writer.db),
              ),
            );
          } else {
            await applyMergeabilityStatus(writer.db, project, artifact, "checking", {
              prNumber: 42,
              targetBranch: "main",
            });
          }
        } finally {
          release.release();
        }
        await pending;
        const [current] = await writer.db
          .select()
          .from(artifacts)
          .where(eq(artifacts.id, artifact.id));
        expect(current?.refData.merge_conflict).toBe("checking");
        expect(current?.refData.headSha).toBe((changedHead ? "b" : "a").repeat(40));
        expect(current?.mergeabilityCheckAttempts).toBe(0);
        expect(current?.mergeabilityNextCheckAt).not.toBeNull();
      } finally {
        await env.destroy();
      }
    },
    180000,
  );
  it("probe completion waits for publication and discards its conflicting old-head verdict", async () => {
    const env = await createPostgresTestEnv({
      label: "mergeability-probe-publication",
      schema: { kind: "app" },
    });
    const writer = await env.session("publisher"),
      reader = await env.session("probe");
    try {
      const s = await scaffoldTask(writer.db, { withWorker: false });
      await connectProbeRuntime(writer.db, s.accountId);
      await writer.db
        .update(projects)
        .set({ forgeRepoId: "7" })
        .where(eq(projects.id, s.projectId));
      const project = required(
        await writer.db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId)),
      );
      const artifact = required(
        await writer.db
          .insert(artifacts)
          .values({
            seq: 6,
            id: ulid(),
            taskId: s.taskId,
            agentId: s.coordinator.id,
            type: "pr",
            title: "PR",
            prNumber: 42,
            refData: withMergeabilityHead(
              {},
              {
                repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
                headSha: "a".repeat(40),
                headBranch: "feature",
                providerId: "123",
              },
              "main",
            ),
          })
          .returning(),
      );
      const core = await writer.db.transaction((tx) =>
        applyMergeabilityStatusInTransaction(
          tx,
          project,
          artifact,
          "conflict",
          {
            prNumber: 42,
            targetBranch: "main",
            headSha: "a".repeat(40),
            evidence: "provider",
            mergeabilityState: "settled",
          },
          undefined,
          productionTaskEntityMutationBoundary(writer.db),
        ),
      );
      const id = required(core.effectIds);
      const probe = required(
        await reader.db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: "probe-lease",
            leaseExpiresAt: new Date(Date.now() + 60000),
          })
          .where(eq(taskEffects.id, id))
          .returning(),
      );
      const inspecting = barrier(),
        releaseInspection = barrier(),
        published = barrier(),
        releasePublication = barrier();
      inspection.mockImplementationOnce(async () => {
        inspecting.release();
        await releaseInspection.wait;
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
          result: { headSha: "a".repeat(40), baseSha: "c".repeat(40), mergeable: false },
        };
      });
      const verifying = handleMergeabilityProbe(reader.db, probe);
      await Promise.race([
        inspecting.wait,
        verifying.then((result) => {
          throw new Error(`probe exited before inspection: ${JSON.stringify(result)}`);
        }),
      ]);
      const publishing = writer.db.transaction(async (tx) => {
        await updateWebhookArtifactInTransaction(
          tx,
          artifact,
          "new-head",
          (data) => ({ ...data, headSha: "b".repeat(40) }),
          undefined,
          undefined,
          productionTaskEntityMutationBoundary(writer.db),
        );
        published.release();
        await releasePublication.wait;
      });
      try {
        await published.wait;
        releaseInspection.release();
        expect(await env.waitUntilBlocked(reader)).toContain(writer.pid);
        expect(await settleState(verifying)).toBe("pending");
      } finally {
        releaseInspection.release();
        releasePublication.release();
        await Promise.allSettled([verifying, publishing]);
      }
      expect(await verifying).toMatchObject({ outcome: "settled" });
      const current = required(
        await writer.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
      );
      expect(current.refData).toMatchObject({
        headSha: "b".repeat(40),
        merge_conflict: "checking",
      });
      expect(
        await writer.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(0);
    } finally {
      await env.destroy();
    }
  }, 180000);
  it.each([
    { ownership: "explicit", parentState: "dead" },
    { ownership: "adopted", parentState: "dead" },
    { ownership: "adopted", parentState: "live" },
    { ownership: "adopted", parentState: "expired" },
  ] as const)(
    "$ownership probe with $parentState parent settles atomically without changing origin identity or revoking live authority",
    async ({ ownership, parentState }) => {
      const env = await createPostgresTestEnv({
        label: "mergeability-probe-parent",
        schema: { kind: "app" },
      });
      const writer = await env.session("observer"),
        reader = await env.session("probe");
      try {
        const s = await scaffoldTask(writer.db, { withWorker: false });
        await connectProbeRuntime(writer.db, s.accountId);
        await writer.db
          .update(projects)
          .set({ forgeRepoId: "7" })
          .where(eq(projects.id, s.projectId));
        const project = required(
          await writer.db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, s.projectId)),
        );
        const artifact = required(
          await writer.db
            .insert(artifacts)
            .values({
              seq: 7,
              id: ulid(),
              taskId: s.taskId,
              agentId: s.coordinator.id,
              type: "pr",
              title: "PR",
              prNumber: 42,
              refData: withMergeabilityHead(
                {},
                {
                  repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
                  headSha: "a".repeat(40),
                  headBranch: "feature",
                  providerId: "123",
                },
                "main",
              ),
            })
            .returning(),
        );
        const core = await writer.db.transaction((tx) =>
          applyMergeabilityStatusInTransaction(
            tx,
            project,
            artifact,
            "conflict",
            {
              prNumber: 42,
              targetBranch: "main",
              headSha: "a".repeat(40),
              evidence: "provider",
              mergeabilityState: "settled",
            },
            undefined,
            productionTaskEntityMutationBoundary(writer.db),
          ),
        );
        const id = required(core.effectIds);
        const probe = required(
          await reader.db
            .update(taskEffects)
            .set({
              state: "leased",
              leaseToken: "probe-lease",
              leaseExpiresAt: new Date(Date.now() + 60000),
            })
            .where(eq(taskEffects.id, id))
            .returning(),
        );

        const parentId = ulid();
        const commandId = ulid();
        if (ownership === "adopted") {
          const resultId = ulid(),
            attemptId = ulid();
          await writer.db.insert(taskResults).values({
            id: resultId,
            projectId: s.projectId,
            taskId: s.taskId,
            cycle: 1,
            number: 1,
          });
          await writer.db.insert(resultAttempts).values({
            id: attemptId,
            projectId: s.projectId,
            taskId: s.taskId,
            resultId,
            cycle: 1,
            attemptNumber: 1,
            commandId: ulid(),
            summary: "Pending merge",
            requestHash: "9".repeat(64),
            validationRequired: false,
          });
          // The member command arrives after the notice-origin probe is armed.
          await writer.db.insert(resultMemberMergeCommands).values({
            id: commandId,
            projectId: s.projectId,
            taskId: s.taskId,
            resultId,
            attemptId,
            cycle: 1,
            actorUserId: s.userId,
            commandId: ulid(),
            requestHash: "9".repeat(64),
            provider: "github",
            prNumber: 42,
            branch: "feature",
            submittedHeadSha: "a".repeat(40),
          });
        }
        const dispatchedAt = new Date(Date.now() - 48 * 3600000);
        const leaseExpiresAt = new Date(Date.now() + (parentState === "live" ? 60000 : -60000));
        const parentBefore = required(
          await writer.db
            .insert(taskEffects)
            .values({
              id: parentId,
              taskId: s.taskId,
              effectKind: "result_member_merge",
              target: commandId,
              originCycle: probe.originCycle,
              state: parentState === "dead" ? "dead" : "leased",
              leaseToken: parentState === "dead" ? null : "parent-lease",
              leaseExpiresAt: parentState === "dead" ? null : leaseExpiresAt,
              retryGaveUpAt: parentState === "dead" ? new Date() : null,
              retryAttempts: 99,
              retryNotBefore: new Date(Date.now() + 300000),
              attemptState: "dispatched",
              dispatchedAt,
              ambiguousAt: dispatchedAt,
            })
            .returning(),
        );
        const ownedProbe =
          ownership === "adopted"
            ? probe
            : required(
                await reader.db
                  .update(taskEffects)
                  .set({
                    payload: {
                      ...EFFECT_INTENT_SPECS.repository_mergeability_probe.payloadSchema.parse(
                        probe.payload,
                      ),
                      parentEffectId: parentId,
                    },
                  })
                  .where(eq(taskEffects.id, probe.id))
                  .returning(),
              );
        inspection.mockResolvedValueOnce({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: ulid(),
          accepted: true,
          result: { headSha: "a".repeat(40), baseSha: "c".repeat(40), mergeable: false },
        });
        const gate = gateBeforeCommit(reader, [], "effectIds");
        const verifying = handleMergeabilityProbe(gate.db, ownedProbe);
        try {
          await Promise.race([
            gate.entered,
            verifying.then(() => {
              throw new Error("probe exited before commit gate");
            }),
          ]);
          const pendingParent = required(
            await writer.db.select().from(taskEffects).where(eq(taskEffects.id, parentId)),
          );
          const pendingProbe = required(
            await writer.db.select().from(taskEffects).where(eq(taskEffects.id, probe.id)),
          );
          expect(pendingParent).toEqual(parentBefore);
          expect(pendingProbe.result).toBeNull();
          // A concurrent parent lease claimant cannot observe half the settlement.
          if (parentState !== "live") {
            const claimant = writer.query("SELECT id FROM task_effects WHERE id = $1 FOR UPDATE", [
              parentId,
            ]);
            expect(await env.waitUntilBlocked(writer)).toContain(reader.pid);
            gate.release();
            await claimant;
          } else gate.release();
          expect(await verifying).toMatchObject({ outcome: "settled" });
        } finally {
          gate.release();
          await Promise.allSettled([verifying]);
        }
        const parent = required(
          await writer.db.select().from(taskEffects).where(eq(taskEffects.id, parentId)),
        );
        const completed = required(
          await writer.db.select().from(taskEffects).where(eq(taskEffects.id, probe.id)),
        );
        if (parentState === "live") {
          expect(parent).toEqual(parentBefore);
          const { lockActiveEffectLeaseForCommit } =
            await import("@/server/task-state/effects/lease");
          await expect(
            writer.db.transaction((tx) =>
              lockActiveEffectLeaseForCommit(tx, {
                id: parentId,
                leaseToken: "parent-lease",
              }),
            ),
          ).resolves.toMatchObject({ outcome: "applied" });
        } else
          expect(parent).toMatchObject({
            state: "pending",
            leaseToken: null,
            leaseExpiresAt: null,
            retryGaveUpAt: null,
            retryNotBefore: null,
            retryAttempts: 0,
            attemptState: "dispatched",
            dispatchedAt,
            ambiguousAt: dispatchedAt,
          });
        expect(completed.payload).toEqual(ownedProbe.payload);
        expect(completed.result).toMatchObject({
          ...(ownership === "adopted" ? { adoptedParentEffectId: parentId } : {}),
          headSha: "a".repeat(40),
          baseSha: "c".repeat(40),
          mergeable: false,
        });
        expect(
          await writer.db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
        ).toHaveLength(0);
        if (ownership === "adopted") {
          const current = required(
            await writer.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
          );
          const episode = must(
            mergeabilityEpisode(current.refData),
            "Missing current mergeability episode",
          );
          await expect(
            writer.db.transaction((tx) =>
              armMergeabilityProbe(tx, project, current, episode, "main"),
            ),
          ).resolves.toBe(probe.id);
          // An actually different semantic intent must still fail the same origin check.
          await expect(
            writer.db.transaction((tx) =>
              armMergeabilityProbe(
                tx,
                project,
                {
                  ...current,
                  refData: { ...current.refData, headBranch: "another-branch" },
                },
                episode,
                "main",
              ),
            ),
          ).rejects.toBeInstanceOf(EffectOriginConflictError);
        }
      } finally {
        await env.destroy();
      }
    },
    180000,
  );
});
