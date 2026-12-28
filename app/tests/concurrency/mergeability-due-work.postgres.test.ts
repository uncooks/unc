import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  artifacts,
  integrationInboxDeliveries,
  projectGitRemotes,
  projects,
  taskEffects,
  events,
  taskResults,
  resultAttempts,
  resultMemberMergeCommands,
  runtimes,
} from "@/server/db/schema";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { getScheduledForgeJobs } from "@/server/scheduler/repository-jobs";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/provider-types";
import {
  applyMergeabilityStatusInTransaction,
  updateWebhookArtifactInTransaction,
} from "@/server/integrations/forge/artifact-state";
import { applyMergeabilityStatus } from "../helpers/forge-state";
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
import { eq } from "drizzle-orm";
import { ulid } from "ulid";

import { scaffoldTask } from "../helpers/fixtures";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { seedTestGitPat } from "../helpers/secrets";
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
vi.mock("@/server/engine/repo-runtime", async (original) => {
  const actual = await original<typeof import("@/server/engine/repo-runtime")>();
  const resolveRepoRuntimeTarget: typeof actual.resolveRepoRuntimeTarget = (_db, task) => {
    const authority = authorityForRuntime("probe-runtime");
    if (!authority || !isRuntimeConnected("probe-runtime"))
      return Promise.resolve({ outcome: "unavailable", reason: "fixture runtime disconnected" });
    return Promise.resolve({
      outcome: "available",
      target: {
        taskId: task.id,
        projectId: task.projectId,
        runtimeId: authority.runtimeId,
        taskRuntimeId: task.runtimeId,
        fallbackAgentId: null,
        authority,
      },
    });
  };
  const sendRepoRuntimeCommand: typeof actual.sendRepoRuntimeCommand = (...args) => {
    const command = args[2];
    if (command.type === "InspectGitMergeability") return inspection(...args);
    if (command.type !== "FetchRepo")
      throw new Error(`Unexpected runtime command: ${command.type}`);
    return Promise.resolve({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: ulid(),
      accepted: true,
    });
  };
  return { ...actual, resolveRepoRuntimeTarget, sendRepoRuntimeCommand };
});
vi.mock("@/server/git/credentials", async (original) => ({
  ...(await original<typeof import("@/server/git/credentials")>()),
  resolveGitCredential: () => Promise.resolve({}),
}));

const getPullRequestStatus = vi.hoisted(() => vi.fn<() => Promise<PullRequestStatus>>());
function required<T>(rows: T[]): T {
  if (!rows[0]) throw new Error("row missing");
  return rows[0];
}

beforeEach(() => {
  inspection.mockReset();
  getPullRequestStatus.mockReset();
  vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus").mockImplementation(
    getPullRequestStatus,
  );
  resetRuntimeConnectionsForTests();
});
afterEach(() => {
  setTestDb(null);
  vi.restoreAllMocks();
  resetRuntimeConnectionsForTests();
});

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

const repoUrl = "https://github.com/o/r";
const repository = { provider: "github", host: "github.com", forgeRepoId: "7" } as const;
const headSha = "a".repeat(40);
const prUrl = repoUrl + "/pull/42";

async function seedMergeability(db: PostgresSession["db"]) {
  setTestDb(db);
  const s = await scaffoldTask(db, {
    withWorker: false,
    repository: { repoUrl, forgeRepoId: repository.forgeRepoId },
  });
  const verifiedOwner = {
    provider: repository.provider,
    forgeOrigin: "https://github.com",
    repositoryId: repository.forgeRepoId,
  };
  await seedVerifiedGitCoordinator(db, s, { repoUrl, verifiedOwner });
  const remote = required(
    await db.select().from(projectGitRemotes).where(eq(projectGitRemotes.projectId, s.projectId)),
  );
  await seedTestGitPat(db, {
    accountId: s.accountId,
    gitProvider: repository.provider,
    origin: verifiedOwner.forgeOrigin,
    projectIds: [s.projectId],
    repositories: [remote],
  });
  const project = {
    ...required(await db.select().from(projects).where(eq(projects.id, s.projectId))),
    repoUrl,
    gitProvider: repository.provider,
    forgeRepoId: repository.forgeRepoId,
  };
  const artifact = required(
    await db
      .insert(artifacts)
      .values({
        ...(await allocateProjectArtifactSerial(db, s.taskId)),
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        prNumber: 42,
        prUrl,
        refData: withMergeabilityHead(
          {},
          {
            repository,
            headSha,
            providerId: "123",
            headBranch: "feature",
            providerTargetBranch: "main",
          },
          "main",
        ),
      })
      .returning(),
  );
  return { s, project, artifact };
}

async function preparePoll(
  seed: PostgresSession["db"],
  worker: AppDb,
  artifact: typeof artifacts.$inferSelect,
) {
  expect(
    await seed.transaction((tx) =>
      admitEvidence(tx, { taskId: artifact.taskId, artifactId: artifact.id, sha: headSha }),
    ),
  ).toBe(true);
  const job = must(
    getScheduledForgeJobs(worker).jobs.find((job) => job.name === "forge-pinned-delivery"),
    "pinned delivery job",
  );
  const claim = required(await job.claim(worker, { limit: 1 }));
  return { claim, run: () => job.run(claim) };
}

const mergeableStatus: PullRequestStatus = {
  id: "123",
  number: 42,
  state: "open",
  webUrl: prUrl,
  mergeable: true,
  mergeabilityState: "settled",
  headBranch: "feature",
  headSha,
  mergeCommitSha: null,
  targetBranch: "main",
  mergedAt: null,
  sourceRepositoryId: "7",
  targetRepositoryId: "7",
};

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
  }, 180000);
  afterEach(async () => {
    await env.destroy();
  });

  it("a checking webhook waits for exact poll settlement and preserves recurring demand", async () => {
    const { s, project, artifact } = await seedMergeability(seed.db);
    await connectProbeRuntime(seed.db, s.accountId);
    // Gate the exact request settlement transaction after its provider read.
    const gate = gateBeforeCommit(due, [], "core");
    const { claim, run } = await preparePoll(seed.db, gate.db, artifact);
    const readStarted = barrier();
    const releaseRead = barrier();
    getPullRequestStatus.mockImplementation(async () => {
      readStarted.release();
      await releaseRead.wait;
      return mergeableStatus;
    });
    const settling = run();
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
      await Promise.race([
        gate.entered,
        settling.then(() => {
          throw new Error("poll exited before exact settlement");
        }),
      ]);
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
    await settling;
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(await projecting).toBe("applied");
    const row = required(
      await seed.db.select().from(artifacts).where(eq(artifacts.id, artifact.id)),
    );
    expect(row.refData).toMatchObject({ merge_conflict: "checking" });
    const request = required(
      await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, claim.id)),
    );
    expect(request).toMatchObject({ status: "pending", claimToken: null });
    expect(request.dueAt).not.toBeNull();
  });
  it.each([
    { settlement: "mergeable", lateStatus: "checking" },
    { settlement: "mergeable", lateStatus: "conflict" },
    { settlement: "conflict", lateStatus: "checking" },
    { settlement: "conflict", lateStatus: "mergeable" },
  ] as const)(
    "$settlement commit fences an older $lateStatus observation waiting on its task lock",
    async ({ settlement, lateStatus }) => {
      const { project, artifact } = await seedMergeability(seed.db);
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
    const { project, artifact: snapshot } = await seedMergeability(seed.db);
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
        const { s, project, artifact } = await seedMergeability(writer.db);
        await connectProbeRuntime(writer.db, s.accountId);
        const { claim, run } = await preparePoll(writer.db, reader.db, artifact);
        const started = barrier(),
          release = barrier();
        getPullRequestStatus.mockImplementation(async () => {
          started.release();
          await release.wait;
          return mergeableStatus;
        });
        const pending = run();
        await Promise.race([
          started.wait,
          pending.then(() => {
            throw new Error("poll exited before provider read");
          }),
        ]);
        try {
          if (changedHead) {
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
        expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
        const [current] = await writer.db
          .select()
          .from(artifacts)
          .where(eq(artifacts.id, artifact.id));
        expect(current?.refData.merge_conflict).toBe("checking");
        expect(current?.refData.headSha).toBe((changedHead ? "b" : "a").repeat(40));
        const request = required(
          await writer.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, claim.id)),
        );
        expect(request.claimToken).toBeNull();
        if (!changedHead) expect(request.dueAt).not.toBeNull();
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
      const { s, project, artifact } = await seedMergeability(writer.db);
      await connectProbeRuntime(writer.db, s.accountId);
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
        expect(await env.waitUntilBlocked(reader, { operation: verifying })).toContain(writer.pid);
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
        const { s, project, artifact } = await seedMergeability(writer.db);
        await connectProbeRuntime(writer.db, s.accountId);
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
            verifying.then((result) => {
              throw new Error(`probe exited before commit gate: ${JSON.stringify(result)}`);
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
          // Without its probe id, the episode can only find the row by its origin.
          const episode = {
            ...must(mergeabilityEpisode(current.refData), "Missing current mergeability episode"),
            probeId: undefined,
          };
          await expect(
            writer.db.transaction((tx) =>
              armMergeabilityProbe(tx, project, current, episode, "main"),
            ),
          ).resolves.toMatchObject({ probeId: probe.id });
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
