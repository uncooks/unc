import * as publicationFence from "@/server/engine/results/publication-fence";
import { RoutingRetry } from "@/server/integrations/routing/settlement-errors";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { stableTaskEffectOriginKey } from "@/server/task-state/effects/arm";
import { createHmac } from "node:crypto";
import { encryptAppSecret } from "@/server/app-secrets";
import * as prHooks from "@/server/git/pr-hooks";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { claimEffects } from "@/server/task-state/effects/claim";
import { failEffect } from "@/server/task-state/effects/lease";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { installTestCodeTarget } from "../helpers/code-target";
import { recordSuccessfulPush } from "@/server/engine/push";
import { sealTestSecret } from "../helpers/secrets";
import { effectRetryClock } from "../helpers/effect-retry-clock";
/**
 * Tests for the follow-up-branch PR auto-creation behaviour.
 *
 * The key contract: `autoCreatePullRequest` uses `refData.headBranch` to
 * scope the "PR already exists" guard to the coordinator's current branch,
 * not to the task as a whole. This allows a follow-up push on a fresh branch
 * (e.g. after a merge + reopen) to open a new PR even when an older PR
 * artifact already exists on the task.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { publishForgeAttachmentLoop, seedForgePublicationPush } from "../helpers/forge-publication";
import { rollbackBeforeCommit } from "../helpers/rollback-before-commit";
import { ulid } from "ulid";
import {
  artifacts,
  forgeSelfOperations,
  providerEventReceipts,
  resultAttemptPublications,
  taskStates,
  gitPushRequests,
  taskEffects,
  projects,
  tasks,
  taskChannels,
  taskSubscriptions,
  projectLoops,
  events,
  pendingAgentInputs,
  integrationInbox,
} from "@/server/db/schema";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { pushCoordinatorWithSshKey } from "@/server/engine/push";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { ProviderDispatchLeaseExpired } from "@/server/db/provider-dispatch-contract";
import { GitProviderError, GitProviderRateLimitedError } from "@/server/git/errors";
import type {
  CreatePullRequestResult,
  ForgeOperationOptions,
  PullRequestStatus,
} from "@/server/git/provider-types";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask as scaffoldTaskBase, updateTaskPolicy } from "../helpers/fixtures";
import type { AppDb } from "@/server/db/client";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation(mock.authorityForRuntime),
    isRuntimeConnected: vi
      .spyOn(actual, "isRuntimeConnected")
      .mockImplementation(mock.isRuntimeConnected),
    runtimeHasCapability: vi
      .spyOn(actual, "runtimeHasCapability")
      .mockImplementation(mock.runtimeHasCapability),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
  return actual;
});

let liveStatusOverride: PullRequestStatus | null = null;

const mockCreatePullRequest = vi.fn(
  (
    _opts: { headBranch: string; baseBranch: string; title: string; body?: string },
    _options?: ForgeOperationOptions,
  ): Promise<CreatePullRequestResult> =>
    Promise.resolve({
      id: "pr-new",
      number: 99,
      webUrl: "https://github.com/o/r/pull/99",
      sourceRepositoryId: "7",
      targetRepositoryId: "7",
      headSha: "c".repeat(40),
    }),
);

const mockUpdatePullRequest = vi.fn(
  (_ref: { number: number }, _patch: { title?: string; body?: string | null }) => Promise.resolve(),
);

const mockFindPullRequests = vi.fn(
  (_opts: { headBranch: string; baseBranch: string }): Promise<PullRequestStatus[]> =>
    Promise.resolve([]),
);

vi.mock("@/server/git/provider", async () => ({
  RuntimeRequiredError: (await import("@/server/git/runtime-required")).RuntimeRequiredError,
  prepareForgeRuntimeProvider: vi.fn(() => {
    throw new Error("Unexpected forge provider I/O");
  }),
  createGitProviderForProject: vi.fn((db: AppDb) => ({
    createPullRequest: mockCreatePullRequest,
    getPullRequestStatus: async ({ number }: { number: number }) => {
      if (liveStatusOverride?.number === number) return liveStatusOverride;
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.prNumber, number))
        .limit(1);
      const id = artifact?.refData.providerId;
      const headSha = artifact?.refData.headSha;
      if (typeof id !== "string" || typeof headSha !== "string")
        throw new Error("Missing provider fixture identity");
      return { ...providerPr(number, "open"), id, headSha };
    },
    findPullRequests: mockFindPullRequests,
    updatePullRequest: mockUpdatePullRequest,
  })),
}));

async function scaffoldTask(db: AppDb, opts: Parameters<typeof scaffoldTaskBase>[1]) {
  const seeded = await scaffoldTaskBase(db, opts);
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, seeded.projectId));
  return seeded;
}

function providerPr(number: number, state: PullRequestStatus["state"]): PullRequestStatus {
  return {
    id: `pr-provider-${String(number)}`,
    number,
    state,
    webUrl: `https://github.com/o/r/pull/${String(number)}`,
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
    mergeable: null,
    headBranch: "b1",
    headSha: "e".repeat(40),
    mergeCommitSha: null,
    targetBranch: "main",
    mergedAt: null,
  };
}

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "http://localhost:3000";
  liveStatusOverride = null;
  mockCreatePullRequest.mockClear();
  mockUpdatePullRequest.mockClear();
  mockFindPullRequests.mockReset();
  mockFindPullRequests.mockResolvedValue([]);
});

describe("autoCreatePullRequest — follow-up branch", () => {
  async function publicationFixture(goal = false) {
    const database = await createTestDatabase();
    const seeded = await scaffoldTask(database.db, {
      coordinatorState: "idle",
      ...(goal ? { taskStatus: "review" as const } : {}),
    });
    if (goal)
      await updateTaskPolicy(database.db, seeded.taskId, { kind: "goal", progressPct: 100 });

    const profile = await publishForgeAttachmentLoop(database.db, seeded);
    const { publicationRepository } = await seedForgePublicationPush(
      database.db,
      seeded,
      "c".repeat(40),
    );
    const [task] = await database.db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
    const { projectRepoSelection } = await import("@/server/engine/repo");
    const [project] = await database.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, seeded.projectId));
    if (!task || !project) throw new Error("Publication fixture missing");
    return { ...database, seeded, profile, task, project, publicationRepository };
  }

  it.each(["auto", "goal"] as const)(
    "persists the changed repository connection when the %s push reaches PR lookup",
    async (mode) => {
      const { db, pglite, task, seeded } = await publicationFixture(mode === "goal");
      try {
        const [push] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, task.id));
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
        if (!push || !state) throw new Error("Publication fixtures missing");
        const effectId = ulid();
        const pushId = mode === "goal" ? derivedWireCommandId(`goal-push:${effectId}:0`) : push.id;
        const kind = mode === "goal" ? "goal_reached_publish" : "git_push";
        await db.insert(taskEffects).values({
          id: effectId,
          taskId: task.id,
          originCycle: state.cycle,
          originKey: stableTaskEffectOriginKey(kind, mode === "goal" ? task.id : pushId),
          effectKind: kind,
          target: mode === "goal" ? task.id : pushId,
          payload: mode === "goal" ? { goalTaskId: task.id } : { pushId },
        });
        await db
          .update(gitPushRequests)
          .set({ id: pushId, origin: mode, ownerEffectId: effectId })
          .where(eq(gitPushRequests.id, push.id));
        mockFindPullRequests.mockImplementationOnce(async () => {
          await db
            .update(projects)
            .set({ forgeRepoId: "8" })
            .where(eq(projects.id, seeded.projectId));
          return [];
        });

        await runEffectSweep(db, { effectIds: [effectId], limit: 1 });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0],
        ).toMatchObject({
          state: "pending",
          lastError: "Repository connection changed during publication",
        });
        expect(mockFindPullRequests).toHaveBeenCalledOnce();
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(
          await db
            .select()
            .from(forgeSelfOperations)
            .where(eq(forgeSelfOperations.taskId, task.id)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        await db
          .update(projects)
          .set({ forgeRepoId: "7" })
          .where(eq(projects.id, seeded.projectId));
        await runEffectSweep(db, {
          effectIds: [effectId],
          now: await effectRetryClock(db, { effectIds: [effectId] }),
          limit: 1,
        });
        expect(mockCreatePullRequest).toHaveBeenCalledOnce();
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
        ).toBe("succeeded");
        expect(
          await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, task.id)),
        ).toMatchObject([{ id: pushId, state: "succeeded" }]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["acknowledged", "lost", "fork", "missing source"] as const)(
    "reconciles a cancelled push create with %s provider evidence",
    async (mode) => {
      const { db, pglite, seeded, task, project, publicationRepository } =
        await publicationFixture();
      const entered = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      let running: Promise<"recorded" | "not-owned"> | undefined;
      try {
        const headSha = "c".repeat(40);
        const [push] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, task.id));
        if (!push) throw new Error("Missing succeeded push witness");
        const remote = { ...providerPr(99, "open"), id: "99", headSha };
        mockCreatePullRequest.mockImplementationOnce(async () => {
          entered.resolve(true);
          await release.promise;
          if (mode !== "acknowledged") throw new Error("Create response lost");
          return {
            id: remote.id,
            number: remote.number,
            webUrl: remote.webUrl,
            headSha,
            sourceRepositoryId: "7",
            targetRepositoryId: "7",
          };
        });
        running = recordSuccessfulPush(
          db,
          task.id,
          task,
          project,
          { id: seeded.coordinator.id, branchName: "b1" },
          headSha,
          { publicationRepository, pushRequestId: push.id },
        );
        const completed = running.then(
          (outcome) => ({ outcome }),
          (error: Error) => ({ error }),
        );
        await entered.promise;
        await claimTaskCloseTransition(db, task.id, {
          status: "cancelled",
          cause: "user",
          ingress: "scheduler",
          commandId: "cancel-during-push-create",
        });
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        let [operation] = await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(eq(forgeSelfOperations.taskId, task.id), eq(forgeSelfOperations.kind, "pr_open")),
          );
        if (!operation?.prEvidence) throw new Error("Missing admitted create");
        expect(operation.prEvidence.request).toBeUndefined();
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "pr_close"))),
        ).toHaveLength(1);
        release.resolve(true);
        const result = await completed;
        if (mode === "acknowledged") expect(result).toEqual({ outcome: "not-owned" });
        else expect(result).toHaveProperty("error");
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        [operation] = await db
          .select()
          .from(forgeSelfOperations)
          .where(eq(forgeSelfOperations.id, operation.id));
        if (!operation?.prEvidence) throw new Error("Missing journal evidence");
        if (mode !== "acknowledged") {
          await db
            .update(forgeSelfOperations)
            .set({ prEvidence: { ...operation.prEvidence, deadlineAt: new Date(0).toISOString() } })
            .where(eq(forgeSelfOperations.id, operation.id));
        }
        liveStatusOverride = {
          ...remote,
          sourceRepositoryId: mode === "fork" ? "8" : mode === "missing source" ? null : "7",
        };
        mockFindPullRequests.mockResolvedValue([liveStatusOverride]);
        mockUpdatePullRequest.mockImplementationOnce(() => {
          liveStatusOverride = {
            ...remote,
            state: "closed",
            closedAt: new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
          };
          return Promise.resolve();
        });
        const [cleanup] = await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "pr_close")));
        if (!cleanup) throw new Error("Missing cleanup effect");
        if (mode === "acknowledged") {
          const before = await db
            .select()
            .from(forgeSelfOperations)
            .where(eq(forgeSelfOperations.taskId, task.id));
          const fence = vi
            .spyOn(publicationFence, "fencePublicationFence")
            .mockRejectedValueOnce(new RoutingRetry("connection_changed"));
          try {
            await runEffectSweep(db, { kinds: ["pr_close"], effectIds: [cleanup.id], limit: 1 });
            expect(mockUpdatePullRequest).not.toHaveBeenCalled();
            expect(
              (await db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0],
            ).toMatchObject({
              state: "pending",
              lastError: "Repository connection changed during publication",
            });
            expect(
              await db
                .select()
                .from(forgeSelfOperations)
                .where(eq(forgeSelfOperations.taskId, task.id)),
            ).toEqual(before);
          } finally {
            fence.mockRestore();
          }
        }
        await runEffectSweep(db, {
          kinds: ["pr_close"],
          effectIds: [cleanup.id],
          now: await effectRetryClock(db, { effectIds: [cleanup.id] }),
          limit: 1,
        });
        if (mode === "fork" || mode === "missing source") {
          expect(mockUpdatePullRequest).not.toHaveBeenCalled();
          expect(liveStatusOverride.state).toBe("open");
          return;
        }
        expect(mockUpdatePullRequest).toHaveBeenCalledOnce();
        expect(liveStatusOverride.state).toBe("closed");
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(resultAttemptPublications)
            .where(eq(resultAttemptPublications.taskId, task.id)),
        ).toEqual([]);
        if (mode === "acknowledged") {
          // Exercise real verified webhook admission, state facts and the journal-only live reconcile.
          const { POST } = await import("@/app/api/webhooks/[projectId]/route");
          const { drainForgeStateFacts } = await import("../helpers/forge-routing");
          const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
          const at = liveStatusOverride.closedAt;
          if (!at) throw new Error("No close occurrence");
          const payload = {
            repository: { id: 7, full_name: "o/r", html_url: "https://github.com/o/r" },
            action: "closed",
            number: remote.number,
            pull_request: {
              id: 99,
              number: remote.number,
              state: "closed",
              merged: false,
              merged_at: null,
              closed_at: at,
              updated_at: at,
              merge_commit_sha: null,
              head: { ref: remote.headBranch, sha: remote.headSha, repo: { id: 7 } },
              base: { ref: remote.targetBranch, repo: { id: 7 } },
            },
          };
          const secret = "journal-only-test-secret";
          await db
            .update(projects)
            .set({
              webhookSecret: encryptAppSecret(
                {
                  table: "projects",
                  column: "webhook_secret_ciphertext",
                  rowId: seeded.projectId,
                },
                secret,
              ),
            })
            .where(eq(projects.id, seeded.projectId));
          const body = JSON.stringify(payload);
          const response = await POST(
            new Request(`https://unc.test/api/webhooks/${seeded.projectId}`, {
              method: "POST",
              headers: {
                "x-github-event": "pull_request",
                "x-github-delivery": "journal-only-close",
                "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
              },
              body,
            }),
            { params: Promise.resolve({ projectId: seeded.projectId }) },
          );
          expect(response.status).toBe(200);
          await drainForgeStateFacts(db);
          const job = createPrReconcileJob(db);
          const [claimed] = await job.claim(db, { limit: 1 });
          if (!claimed) throw new Error("Missing journal-only PR reconcile");
          await job.complete(claimed, await job.run(claimed));
          expect(
            await db
              .select()
              .from(providerEventReceipts)
              .where(eq(providerEventReceipts.taskId, task.id)),
          ).toMatchObject([
            {
              eventKind: "pull_request_closed",
              resolution: "ignored",
              ingressLifecycleEventId: null,
            },
          ]);
          expect(
            (await db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0],
          ).toMatchObject({
            phase: "closed",
            outcome: "abandoned",
            closureCause: "user",
          });
          expect(
            await db
              .select()
              .from(artifacts)
              .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
          ).toEqual([]);
        }
      } finally {
        release.resolve(true);
        await running?.catch(() => undefined);
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("protects a cross-project adopter while its PR artifact settlement is gated", async () => {
    const { db, pglite, seeded, task, project, publicationRepository } = await publicationFixture();
    const entered = Promise.withResolvers<boolean>();
    const released = Promise.withResolvers<boolean>();
    let publishing: Promise<"recorded" | "not-owned"> | undefined;
    const headSha = "c".repeat(40);
    try {
      await recordSuccessfulPush(
        db,
        task.id,
        task,
        project,
        { id: seeded.coordinator.id, branchName: "b1" },
        headSha,
        { publicationRepository },
      );
      const peer = await scaffoldTask(db, {
        accountId: seeded.accountId,
        userId: seeded.userId,
        coordinatorState: "idle",
      });
      const { publicationRepository: peerRepository } = await seedForgePublicationPush(
        db,
        peer,
        headSha,
      );
      const [peerTask] = await db.select().from(tasks).where(eq(tasks.id, peer.taskId));
      const { projectRepoSelection } = await import("@/server/engine/repo");
      const [peerProject] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, peer.projectId));
      if (!peerTask || !peerProject) throw new Error("Missing peer owner");
      liveStatusOverride = { ...providerPr(99, "open"), id: "pr-new", headSha };
      mockFindPullRequests.mockResolvedValue([liveStatusOverride]);
      const hook = vi.spyOn(prHooks, "onPullRequestReady").mockImplementationOnce(async () => {
        entered.resolve(true);
        await released.promise;
      });
      try {
        publishing = recordSuccessfulPush(
          db,
          peer.taskId,
          peerTask,
          peerProject,
          { id: peer.coordinator.id, branchName: "b1" },
          headSha,
          { publicationRepository: peerRepository },
        );
        await Promise.race([
          entered.promise,
          publishing.then(() => {
            throw new Error("Adoption settled before gate");
          }),
        ]);
        expect(
          await db
            .select()
            .from(forgeSelfOperations)
            .where(
              and(
                eq(forgeSelfOperations.taskId, peer.taskId),
                eq(forgeSelfOperations.kind, "pr_adopt"),
              ),
            ),
        ).toMatchObject([{ prEvidence: { request: { id: "pr-new" } } }]);
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, peer.taskId), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        await claimTaskCloseTransition(db, task.id, {
          status: "cancelled",
          cause: "user",
          ingress: "scheduler",
          commandId: "cancel-shared-adoption",
        });
        await runEffectSweep(db, { kinds: ["pr_close"], limit: 1 });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "pr_close"))),
        ).toMatchObject([{ state: "succeeded" }]);
        expect(mockUpdatePullRequest).not.toHaveBeenCalled();
      } finally {
        released.resolve(true);
        await publishing;
        hook.mockRestore();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["create", "adopt", "existing artifact"] as const)(
    "records the %s PR atomically without attaching a conversation",
    async (mode) => {
      const { db, pglite, seeded, task, project, publicationRepository } =
        await publicationFixture();
      try {
        const headSha = "c".repeat(40);
        if (mode === "adopt")
          mockFindPullRequests.mockResolvedValue([{ ...providerPr(99, "open"), headSha }]);
        if (mode === "existing artifact")
          await db.insert(artifacts).values({
            seq: 1,
            id: ulid(),
            taskId: task.id,
            agentId: seeded.coordinator.id,
            type: "pr",
            title: "Existing PR",
            refData: {
              providerId: "pr-existing",
              headBranch: "b1",
              headSha,
              repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
            },
            prNumber: 99,
            prUrl: "https://github.com/o/r/pull/99",
          });
        let inspected = false;
        const rolledBack = rollbackBeforeCommit(db, async (tx) => {
          const prs = await tx
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr")));
          const channels = await tx
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.taskId, task.id));
          if (!prs.length) return false;
          expect(prs).toHaveLength(1);
          expect(channels).toEqual([]);
          expect(
            await tx.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
          ).toEqual([]);
          inspected = true;
          return true;
        });
        const publish = (database: AppDb) =>
          recordSuccessfulPush(
            database,
            task.id,
            task,
            project,
            { id: seeded.coordinator.id, branchName: "b1" },
            headSha,
            { publicationRepository },
          );
        await expect(publish(rolledBack)).rejects.toThrow("producer rollback");
        expect(inspected).toBe(true);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toEqual([]);
        expect(
          await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
        ).toEqual([]);
        if (mode === "create") {
          mockFindPullRequests.mockResolvedValue([
            { ...providerPr(99, "open"), id: "pr-new", headSha },
          ]);
        }
        await publish(db);
        await publish(db);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toEqual([]);
        expect(
          await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
        ).toEqual([]);
        expect(await db.select().from(integrationInbox)).toEqual([]);
        if (mode !== "create") expect(mockCreatePullRequest).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["write", "read"] as const)(
    "publishing does not subscribe a mapped %s writer to PR comments",
    async (permission) => {
      const { db, pglite, seeded, task, project, publicationRepository } =
        await publicationFixture();
      const { prepareForgeRuntimeProvider } = await import("@/server/git/provider");
      const prior = vi.mocked(prepareForgeRuntimeProvider).getMockImplementation();
      try {
        await recordSuccessfulPush(
          db,
          task.id,
          task,
          project,
          { id: seeded.coordinator.id, branchName: "b1" },
          "c".repeat(40),
          { publicationRepository },
        );
        const { credentialAccounts, integrationInboxDeliveries, taskInputMailbox } =
          await import("@/server/db/schema");
        await db.insert(credentialAccounts).values({
          id: ulid(),
          providerId: "github",
          accountId: "1",
          userId: seeded.userId,
          forgeLogin: "alice",
        });
        const { fakeForgeClient } = await import("../helpers/forge-routing");
        const client = fakeForgeClient();
        client.getCollaboratorPermission.mockResolvedValue({ permission, userId: "1" });
        vi.mocked(prepareForgeRuntimeProvider).mockReturnValue(client as never);
        const { freezeForgeConnection } = await import("@/server/integrations/forge/authority");
        const authority = await freezeForgeConnection(db, {
          accountId: seeded.accountId,
          projectId: project.id,
          provider: "github",
          repository: {
            host: "github.com",
            id: "7",
            fullPath: "o/r",
            url: "https://github.com/o/r",
          },
        });
        if (!authority) throw new Error("Comment authority missing");
        const { githubWebhookPayload } = await import("../helpers/fake-forge-webhooks");
        const raw = githubWebhookPayload("issue_comment", {
          fullName: "o/r",
          prNumber: 99,
          commentBody: "Please continue from the published PR",
        });
        raw.sender = { id: 1, login: "alice", type: "User" };
        raw.comment = {
          id: 501,
          body: "Please continue from the published PR",
          user: raw.sender,
          updated_at: new Date().toISOString(),
        };
        const { normalizeGithub } = await import("@/server/integrations/forge/github/normalize");
        const occurrence = normalizeGithub("issue_comment", raw, {
          authority,
          receivedAt: new Date(),
        }).find((event) => event.eventClass === "fresh");
        if (!occurrence) throw new Error("Comment occurrence missing");
        const { admitInboxOccurrence } = await import("@/server/integrations/routing/admission");
        const { processIntegrationDelivery } =
          await import("@/server/integrations/routing/processor");
        const admitted = await db.transaction(async (tx) => {
          await lockAccountNotDeleting(tx, occurrence.accountId);
          return admitInboxOccurrence(tx, occurrence);
        });
        if (!admitted.deliveryId) throw new Error("Comment delivery missing");
        await processIntegrationDelivery(db, admitted.deliveryId);
        const [delivery] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, admitted.deliveryId));
        expect(delivery?.decision).not.toBe("followup");
        expect(
          await db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, task.id)),
        ).toEqual([]);
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id)),
        ).toEqual([]);
        expect(await db.select().from(tasks).where(eq(tasks.projectId, project.id))).toHaveLength(
          1,
        );
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toHaveLength(0);
        expect(
          await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
        ).toHaveLength(0);
      } finally {
        if (prior) vi.mocked(prepareForgeRuntimeProvider).mockImplementation(prior);
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("records publication without a loop notice, channel, claim, or wake", async () => {
    const { db, pglite, seeded, profile, task, project, publicationRepository } =
      await publicationFixture();
    try {
      await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, profile.id));
      for (let n = 0; n < 2; n++)
        await recordSuccessfulPush(
          db,
          task.id,
          task,
          project,
          { id: seeded.coordinator.id, branchName: "b1" },
          "c".repeat(40),
          { publicationRepository },
        );
      expect(await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id))).toEqual(
        [],
      );
      expect(
        await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(events)
          .where(
            and(eq(events.taskId, task.id), eq(events.eventType, "TaskPullRequestNotAttached")),
          ),
      ).toEqual([]);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id)),
      ).toEqual([]);
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      const { prReconciles } = await import("@/server/db/schema");
      if (!project.repoUrl) throw new Error("Repository fixture missing");
      await ingestAndDrainForgeFacts(db, {
        project: {
          ...project,
          repoUrl: project.repoUrl,
          gitProvider: "github",
          accountId: seeded.accountId,
        },
        route: "project",
        event: "pull_request",
        deliveryId: "disabled-loop-pr-state",
        payloadHash: "d".repeat(64),
        payload: {
          action: "synchronize",
          number: 99,
          pull_request: {
            number: 99,
            state: "open",
            updated_at: new Date().toISOString(),
            head: { ref: "b1", sha: "c".repeat(40) },
            base: { ref: "main" },
          },
        },
      });
      expect(
        await db.select().from(prReconciles).where(eq(prReconciles.projectId, project.id)),
      ).toEqual([expect.objectContaining({ prNumber: 99, generation: 1 })]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fences publication preparation and repository changes independently of loops", async () => {
    const { db, pglite, project, publicationRepository } = await publicationFixture();
    try {
      const { preparePublicationFence, fencePublicationFence } =
        await import("@/server/engine/results/publication-fence");
      const prepared = await preparePublicationFence(db, project.id, publicationRepository);
      await expect(
        db.transaction((tx) => fencePublicationFence(tx, { ...prepared })),
      ).rejects.toThrow("publication_fence_unprepared");
      await db.transaction((tx) => fencePublicationFence(tx, prepared));
      await db.update(projects).set({ forgeRepoId: "changed" }).where(eq(projects.id, project.id));
      await expect(db.transaction((tx) => fencePublicationFence(tx, prepared))).rejects.toThrow(
        "connection_changed",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([null, "8"])(
    "a succeeded push cannot publish into replacement repository id %s",
    async (forgeRepoId) => {
      const { db, pglite, task, project } = await publicationFixture();
      try {
        const { gitPushRequests } = await import("@/server/db/schema");
        const { applyGitPushOutcome } = await import("@/server/engine/git-push-requests");
        const [push] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.taskId, task.id));
        if (!push) throw new Error("Succeeded push missing");
        expect(push.forgeRepoId).toBe("7");
        await db.update(projects).set({ forgeRepoId }).where(eq(projects.id, project.id));
        const [outcome] = await Promise.allSettled([applyGitPushOutcome(db, push)]);
        expect(outcome).not.toEqual({ status: "fulfilled", value: "succeeded" });
        expect(mockFindPullRequests).not.toHaveBeenCalled();
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(mockUpdatePullRequest).not.toHaveBeenCalled();
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([null, "8"])(
    "refuses a displaced frozen repository id %s before provider lookup",
    async (forgeRepoId) => {
      const { db, pglite, seeded, task, project, publicationRepository } =
        await publicationFixture();
      try {
        await db.update(projects).set({ forgeRepoId }).where(eq(projects.id, project.id));
        await expect(
          recordSuccessfulPush(
            db,
            task.id,
            task,
            project,
            { id: seeded.coordinator.id, branchName: "b1" },
            "c".repeat(40),
            { publicationRepository },
          ),
        ).resolves.toBe("not-owned");
        expect(mockFindPullRequests).not.toHaveBeenCalled();
        expect(mockCreatePullRequest).not.toHaveBeenCalled();
        expect(mockUpdatePullRequest).not.toHaveBeenCalled();
        expect(
          await db
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.taskId, task.id), eq(artifacts.type, "pr"))),
        ).toEqual([]);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["create", "adopt", "existing artifact"] as const)(
    "uses ordinary publication text for DM-origin %s",
    async (mode) => {
      const { db, pglite, seeded, task, project, publicationRepository } =
        await publicationFixture();
      try {
        const dmTask = {
          ...task,
          title: "DM TASK TITLE",
          integrationOriginChannelKey: "dm-origin",
          automaticResultChannelKey: "dm-origin",
        };
        await db
          .update(tasks)
          .set({
            title: dmTask.title,
            integrationOriginChannelKey: "dm-origin",
            automaticResultChannelKey: "dm-origin",
          })
          .where(eq(tasks.id, task.id));
        if (mode === "adopt")
          mockFindPullRequests.mockResolvedValue([
            { ...providerPr(99, "open"), headSha: "c".repeat(40) },
          ]);
        if (mode === "existing artifact")
          await db.insert(artifacts).values({
            seq: 2,
            id: ulid(),
            taskId: task.id,
            agentId: seeded.coordinator.id,
            type: "pr",
            title: "Existing",
            refData: {
              providerId: "pr-existing-private",
              headBranch: "b1",
              headSha: "c".repeat(40),
              repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
            },
            prNumber: 99,
            prUrl: "https://github.com/o/r/pull/99",
          });
        await recordSuccessfulPush(
          db,
          task.id,
          dmTask,
          project,
          { id: seeded.coordinator.id, branchName: "b1" },
          "c".repeat(40),
          { publicationRepository },
        );
        const writes =
          mode === "create"
            ? mockCreatePullRequest.mock.calls.map(([write]) => write)
            : mockUpdatePullRequest.mock.calls.map((call) => call[1]);
        expect(writes).toHaveLength(mode === "create" ? 1 : 0);
        if (mode === "create")
          expect(writes[0]?.title).toBe(`unc #${String(task.number)}: ${dmTask.title}`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses PR publication without immutable repository identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTaskBase(db, { coordinatorState: "idle" });
      const { tasks } = await import("@/server/db/schema");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      if (!task) throw new Error("task fixture missing");
      const { projectRepoSelection } = await import("@/server/engine/repo");
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, seeded.projectId));
      if (!project) throw new Error("project fixture missing");
      await expect(
        recordSuccessfulPush(
          db,
          task.id,
          task,
          project,
          { id: seeded.coordinator.id, branchName: "b1" },
          "b".repeat(40),
          {
            publicationRepository: {
              provider: "github",
              repoUrl: "https://github.com/o/r",
              forgeRepoId: null,
            },
          },
        ),
      ).resolves.toBe("not-owned");
      expect(mockFindPullRequests).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records a trigger-head push without creating or probing for a PR", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const { task, project } = await installTestCodeTarget(db, s.taskId);
      await recordSuccessfulPush(
        db,
        s.taskId,
        task,
        project,
        { id: s.coordinator.id, branchName: "b1" },
        "b".repeat(40),
        {
          publicationRepository: {
            provider: "github",
            repoUrl: "https://github.com/o/r",
            forgeRepoId: "7",
          },
        },
      );
      expect(mockFindPullRequests).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const recorded = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      expect(recorded.filter((artifact) => artifact.type === "branch-pushed")).toHaveLength(1);
      expect(recorded.filter((artifact) => artifact.type === "pr")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("creates a new PR when an existing PR artifact covers a different branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      // Seed a PR artifact from the previous (now-merged) branch
      await db.insert(artifacts).values({
        seq: 3,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "unc #1: old branch PR",
        refData: { providerId: "pr-old", headBranch: "old-branch" },
        prNumber: 7,
        prUrl: "https://example.com/pr/7",
      });

      // Push on coordinator's current branch ("b1" from scaffold)
      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      const prArtifacts = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, s.taskId))
        .then((rows) => rows.filter((r) => r.type === "pr"));

      // Two PR artifacts: the old one (pr #7, headBranch=old-branch)
      // and the new one (pr #99, headBranch=b1)
      expect(prArtifacts).toHaveLength(2);

      const newPr = prArtifacts.find((a) => a.prNumber === 99);
      expect(newPr).toBeDefined();
      // The provider creation head pins the artifact before CI observations arrive.
      expect(newPr?.refData).toMatchObject({ headBranch: "b1", headSha: "c".repeat(40) });
      expect(mockCreatePullRequest.mock.calls[0]?.[0].body).toMatch(/^unc #\d+(?:\n|$)/);
      expect(mockCreatePullRequest.mock.calls[0]?.[0].body).not.toMatch(/^\[/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT create a duplicate PR when an existing PR artifact already covers the current branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      // Seed a PR artifact that already matches the coordinator's current branch ("b1")
      await db.insert(artifacts).values({
        seq: 4,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "unc #1: current branch PR",
        refData: { providerId: "pr-existing", headBranch: "b1" },
        prNumber: 42,
        prUrl: "https://example.com/pr/42",
      });

      // Push on the same branch again (idempotent path)
      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      const prArtifacts = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, s.taskId))
        .then((rows) => rows.filter((r) => r.type === "pr"));

      // Still exactly one PR artifact — no duplicate created
      expect(prArtifacts).toHaveLength(1);
      expect(prArtifacts[0]?.prNumber).toBe(42);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("opens a new PR on the same branch when that branch's PR was already merged (merge-while-running)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      // Seed a PR artifact for the coordinator's current branch ("b1")
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "unc #1: merged branch PR",
        refData: { providerId: "pr-merged", headBranch: "b1" },
        prNumber: 42,
        prUrl: "https://example.com/pr/42",
      });
      // ...which was merged while the task kept running: the provider's merge
      // delivery landed as a matched receipt on this task.
      await db.insert(schema.providerEventReceipts).values({
        id: ulid(),
        projectId: s.projectId,
        provider: "github",
        deliveryId: "delivery-merged-42",
        payloadHash: "0".repeat(64),
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: "pr-merged",
        providerSubjectNumber: 42,
        taskId: s.taskId,
        eventPayload: {
          providerPullRequestId: "pr-merged",
          number: 42,
          headBranch: "b1",
          terminalHeadSha: "b".repeat(40),
          mergeCommitSha: "d".repeat(40),
          occurredAt: "2026-09-01T00:00:00.000Z",
        },
        resolution: "unmatched",
        resolvedAt: new Date("2026-09-01T00:00:01.000Z"),
      });

      // The provider has not caught up with the merge and still lists #42 as
      // open. Adopting it would hide the follow-up work behind a merged PR.
      mockFindPullRequests.mockResolvedValue([providerPr(42, "open")]);

      // Coordinator folds in extra work and pushes again on the same branch.
      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      const prArtifacts = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, s.taskId))
        .then((rows) => rows.filter((r) => r.type === "pr"));

      // A new PR (#99, headBranch=b1) is opened alongside the merged one (#42).
      expect(prArtifacts).toHaveLength(2);
      const newPr = prArtifacts.find((a) => a.prNumber === 99);
      expect(newPr).toBeDefined();
      expect(newPr?.refData).toMatchObject({ headBranch: "b1" });
      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
      expect(mockCreatePullRequest.mock.calls[0]?.[0]).toMatchObject({ headBranch: "b1" });

      // Idempotency: a further push (no new merge event for the freshly-opened
      // PR #99) must NOT open a third PR.
      await db.update(schema.tasks).set({ dirty: true }).where(eq(schema.tasks.id, s.taskId));
      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );
      const afterSecondPush = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, s.taskId))
        .then((rows) => rows.filter((r) => r.type === "pr"));
      expect(afterSecondPush).toHaveLength(2);
      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("autoCreatePullRequest — PR base branch", () => {
  it("opens the PR against the task's custom baseBranch when set", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));
      await db
        .update(schema.tasks)
        .set({ baseBranch: "feature-base" })
        .where(eq(schema.tasks.id, s.taskId));

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
      expect(mockCreatePullRequest.mock.calls[0]?.[0]).toMatchObject({
        baseBranch: "feature-base",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("opens the PR against the project's defaultBranch when task.baseBranch is unset", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle" });
      const rt = await createTestRuntime(db, { accountId: s.accountId });
      const schema = await import("@/server/db/schema");
      await db
        .update(schema.agents)
        .set({ runtimeId: rt.runtimeId })
        .where(eq(schema.agents.id, s.coordinator.id));

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
      expect(mockCreatePullRequest.mock.calls[0]?.[0]).toMatchObject({ baseBranch: "main" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("autoCreatePullRequest — provider failures and reconciliation", () => {
  async function scaffoldPushable(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    const s = await scaffoldTask(db, { coordinatorState: "idle" });
    const rt = await createTestRuntime(db, { accountId: s.accountId });
    const schema = await import("@/server/db/schema");
    await db
      .update(schema.agents)
      .set({ runtimeId: rt.runtimeId })
      .where(eq(schema.agents.id, s.coordinator.id));
    return { ...s, runtimeId: rt.runtimeId };
  }

  async function artifactsOf(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
  ) {
    return await db.select().from(artifacts).where(eq(artifacts.taskId, taskId));
  }

  async function gitPushEffect(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
  ) {
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "git_push")));
    if (!effect) throw new Error("git_push effect missing");
    return effect;
  }

  async function retryGitPushEffect(db: Awaited<ReturnType<typeof createTestDatabase>>["db"]) {
    await db
      .update(taskEffects)
      .set({ availableAt: new Date(Date.now() - 1_000) })
      .where(eq(taskEffects.state, "pending"));
    await runEffectSweep(db, { now: await effectRetryClock(db), kinds: ["git_push"], limit: 10 });
  }

  it.each([
    new GitProviderError("GitHub API error: Service Unavailable", 503, null, {
      mutationUnsent: true,
    }),
    new GitProviderRateLimitedError("retry later", 403),
    new RuntimeRequiredError(undefined, { mutationUnsent: true }),
    new GitProviderError("Repository operation deadline elapsed", null, "deadline", {
      mutationUnsent: true,
    }),
    new ProviderDispatchLeaseExpired(),
    new CommandAckRejectedError("create", "secret_unavailable"),
  ])(
    "retries the push's PR follow-up after $name, keeping the branch-pushed row",
    async (error) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldPushable(db);
        if (error instanceof CommandAckRejectedError) {
          await connectTestRuntime(db, s.runtimeId);
          const actual =
            await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider");
          const git = await actual.createGitProviderForProject(db, {
            projectId: s.projectId,
            taskId: s.taskId,
            actor: null,
          });
          mockCreatePullRequest.mockImplementationOnce((input, options) => {
            vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
              await acceptRuntimeCommand(...args);
              throw error;
            });
            return git.createPullRequest(input, options);
          });
          mockCreatePullRequest.mockImplementationOnce((input, options) => {
            vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
              ...(await acceptRuntimeCommand(...args)),
              result: {
                ok: true,
                value: {
                  id: "pr-new",
                  number: 99,
                  webUrl: "https://github.com/o/r/pull/99",
                  sourceRepositoryId: "7",
                  targetRepositoryId: "7",
                  headSha: "c".repeat(40),
                },
              },
            }));
            return git.createPullRequest(input, options);
          });
        } else mockCreatePullRequest.mockRejectedValueOnce(error);

        // The push itself landed; the PR failure stays with its owner effect.
        await pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
        );
        const failed = await gitPushEffect(db, s.taskId);
        expect(failed.state).toBe("pending");
        expect(failed.lastError).toBe(
          error instanceof RuntimeRequiredError ? error.message : "Internal server error",
        );
        const afterFailure = await artifactsOf(db, s.taskId);
        expect(afterFailure.filter((a) => a.type === "pr")).toHaveLength(0);
        expect(afterFailure.filter((a) => a.type === "branch-pushed")).toHaveLength(1);
        const [admission] = await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(eq(forgeSelfOperations.taskId, s.taskId), eq(forgeSelfOperations.kind, "pr_open")),
          );
        expect(admission?.prEvidence).toMatchObject({ knownUnsent: true });

        // The retry opens the PR from the settled push, without pushing again.
        await retryGitPushEffect(db);
        const afterRetry = await artifactsOf(db, s.taskId);
        expect(afterRetry.filter((a) => a.type === "pr").map((a) => a.prNumber)).toEqual([99]);
        expect(afterRetry.filter((a) => a.type === "branch-pushed")).toHaveLength(1);
        expect(mockCreatePullRequest).toHaveBeenCalledTimes(2);
        if (error instanceof CommandAckRejectedError) {
          expect(
            vi
              .mocked(sendRuntimeCommand)
              .mock.calls.filter(
                ([, cmd]) => cmd.type === "ProviderOp" && cmd.op.type === "createPullRequest",
              ),
          ).toHaveLength(2);
        }
        expect(
          vi.mocked(sendRuntimeCommand).mock.calls.filter(([, cmd]) => cmd.type === "GitPushSsh"),
        ).toHaveLength(1);
        expect((await gitPushEffect(db, s.taskId)).state).toBe("succeeded");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("retries the push's PR follow-up when the provider lookup fails, without creating", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldPushable(db);
      mockFindPullRequests.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Bad Gateway", 502),
      );

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );
      const failed = await gitPushEffect(db, s.taskId);
      expect(failed.state).toBe("pending");
      expect(failed.lastError).toBe("Internal server error");
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fail", "claim", "superseded"] as const)(
    "only the current PR follow-up failure gets a terminal row (%s)",
    async (terminal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldPushable(db);
        mockCreatePullRequest.mockRejectedValueOnce(
          new GitProviderError("unselected provider body", 422, "invalid", {
            publicCode: "pr_no_commits",
            wireProvider: "github",
            wireDetail: {
              providerClass: "invalid",
              httpStatus: 422,
              message: "No commits between branches https://user:secret@example.test",
            },
          }),
        );
        await pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
        );
        const effect = await gitPushEffect(db, s.taskId);
        const [push] = await db
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.ownerEffectId, effect.id));
        if (!push || !effect.failureNotice || !effect.retryFirstFailedAt)
          throw new Error("pending PR retry missing");
        expect(effect.failureNotice).toEqual({
          stage: "push_pr",
          cause: "pr_no_commits",
          pushId: push.id,
          forgeDetail: {
            provider: "github",
            errorClass: "invalid",
            httpStatus: 422,
            providerMessage: "No commits between branches",
          },
        });
        const chat = () =>
          db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemPublicationFailed")),
            );
        expect(await chat()).toEqual([]);

        const cutoff = new Date(effect.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS + 1);
        if (terminal === "fail") {
          const [leased] = await claimEffects(db, {
            effectIds: [effect.id],
            kinds: ["git_push"],
            now: await effectRetryClock(db),
            limit: 1,
          });
          if (!leased) throw new Error("PR retry failed to lease");
          const result = await failEffect(db, {
            effect: leased,
            leaseToken: leased.leaseToken,
            now: cutoff,
            error: "still failing",
            reconciliation: null,
            chatFailure: "stage" in effect.failureNotice ? effect.failureNotice : undefined,
          });
          expect(result).toMatchObject({ outcome: "applied", classification: "dead" });
        } else {
          if (terminal === "superseded") {
            // Another push succeeded on the same branch; it is not in this effect's chain.
            await db.insert(gitPushRequests).values({
              ...push,
              id: ulid(),
              ownerEffectId: null,
              createdAt: new Date(push.createdAt.getTime() + 1000),
            });
          }
          await claimEffects(db, {
            effectIds: [effect.id],
            kinds: ["git_push"],
            now: cutoff,
            limit: 1,
          });
        }
        expect((await gitPushEffect(db, s.taskId)).state).toBe("dead");
        expect(await chat()).toMatchObject(
          terminal === "superseded"
            ? []
            : [
                {
                  agentId: s.coordinator.id,
                  payload: {
                    reason: `Branch pushed, but the pull request could not be opened or recorded. ${publicFailureReason("pr_no_commits")}. GitHub said (HTTP 422): No commits between branches`,
                  },
                },
              ],
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("adopts an open provider PR for the branch instead of creating another", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldPushable(db);
      mockFindPullRequests.mockResolvedValue([
        providerPr(12, "closed"),
        providerPr(57, "open"),
        { ...providerPr(58, "open"), headBranch: "other" },
      ]);

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (await sealTestSecret(db, s.accountId, "key-bytes")).envelope,
      );

      expect(mockFindPullRequests).toHaveBeenCalledWith(
        expect.objectContaining({ headBranch: "b1", baseBranch: "main" }),
      );
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      const prs = (await artifactsOf(db, s.taskId)).filter((a) => a.type === "pr");
      expect(prs).toHaveLength(1);
      expect(prs[0]).toMatchObject({
        prNumber: 57,
        prUrl: "https://github.com/o/r/pull/57",
        refData: { providerId: "pr-provider-57", headBranch: "b1", headSha: "e".repeat(40) },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
