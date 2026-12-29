import { sshKeyBinding } from "@/lib/sealed-secret";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { pushCoordinatorWithSshKey } from "@/server/engine/push";
import {
  agents,
  artifacts,
  events,
  forgeSelfOperations,
  gitPushRequests,
  taskChannels,
  taskEffects,
  taskSubscriptions,
  tasks,
} from "@/server/db/schema";
import { ProviderDispatchLeaseExpired } from "@/server/db/provider-dispatch-contract";
import type { AppDb } from "@/server/db/client";
import { GitProviderError, GitProviderRateLimitedError } from "@/server/git/errors";
import type { PullRequestStatus } from "@/server/git/provider-types";
import type { CreatePullRequestResult } from "@/server/git/schemas";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  PINNED_PUBLICATION_CAPABILITY,
  providerOpErrorSchema,
  type ProviderOperation,
} from "@/server/runtime/protocol";
import { claimEffects } from "@/server/task-state/effects/claim";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { failEffect } from "@/server/task-state/effects/lease";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestCodeTarget } from "../helpers/code-target";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { scaffoldTask, attachFixtureRepository } from "../helpers/fixtures";
import { acceptRuntimeCommand, setMockGitPushOutcome } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { sealTestSecret, seedProjectGitToken } from "../helpers/secrets";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import {
  defaultProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";

const { ready } = vi.hoisted(() => ({
  ready: new Map<
    string,
    { runtimeId: string; connectionId: string; activeConnectionSeq: number }
  >(),
}));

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
      .mockImplementation((_id, capability) => capability === PINNED_PUBLICATION_CAPABILITY),
    localReadySessions: vi
      .spyOn(actual, "localReadySessions")
      .mockImplementation(() => [...ready.values()]),
    readyRuntimeSessions: vi
      .spyOn(actual, "readyRuntimeSessions")
      .mockImplementation(() => [...ready.values()]),
  };
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  checkedSpyOn(actual, "sendRuntimeCommand");
  return actual;
});

const REPO = "https://github.com/o/r";
const HEAD = "c".repeat(40);
type Create = Extract<ProviderOperation, { type: "createPullRequest" }>;
type Find = Extract<ProviderOperation, { type: "findPullRequests" }>;
let status: PullRequestStatus | null;
let beforeSend: Error | undefined;
const mockCreatePullRequest = vi.fn<(op: Create) => Promise<CreatePullRequestResult>>();
const mockFindPullRequests = vi.fn<(op: Find) => Promise<PullRequestStatus[]>>();
const mockUpdatePullRequest =
  vi.fn<(op: Extract<ProviderOperation, { type: "updatePullRequest" }>) => void>();

function providerPr(number: number, patch: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    id: `pr-${String(number)}`,
    number,
    state: "open",
    webUrl: `${REPO}/pull/${String(number)}`,
    sourceRepositoryId: "7",
    targetRepositoryId: "7",
    mergeable: true,
    headBranch: "b1",
    headSha: HEAD,
    targetBranch: "main",
    mergeCommitSha: null,
    mergedAt: null,
    ...patch,
  };
}

beforeEach(() => {
  ready.clear();
  status = null;
  beforeSend = undefined;
  setMockGitPushOutcome(() => ({ headSha: HEAD }));
  mockCreatePullRequest.mockReset().mockImplementation((op) => {
    status = providerPr(99, { headBranch: op.headBranch, targetBranch: op.baseBranch });
    const { id, number, webUrl, sourceRepositoryId, targetRepositoryId, headSha } = status;
    return Promise.resolve({ id, number, webUrl, sourceRepositoryId, targetRepositoryId, headSha });
  });
  mockFindPullRequests
    .mockReset()
    .mockImplementation(() => Promise.resolve(status ? [status] : []));
  mockUpdatePullRequest.mockReset().mockImplementation(() => {
    if (!status) throw new Error("Missing provider fixture request");
    status = { ...status, state: "closed" };
  });
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(async (...args) => {
      const cmd = args[1];
      if (cmd.type === "ProviderOp" && cmd.op.type === "createPullRequest" && beforeSend) {
        const error = beforeSend;
        beforeSend = undefined;
        throw error;
      }
      const ack = await acceptRuntimeCommand(...args);
      if (cmd.type !== "ProviderOp") return ack;
      expect(cmd).toMatchObject({ repoUrl: REPO, pinnedPublication: true });
      const op = cmd.op;
      expect(op).toMatchObject({ expectedRepositoryId: "7" });
      switch (op.type) {
        case "findPullRequests":
          return { ...ack, result: { ok: true, value: await mockFindPullRequests(op) } };
        case "createPullRequest":
          try {
            return { ...ack, result: { ok: true, value: await mockCreatePullRequest(op) } };
          } catch (error) {
            if (!(error instanceof GitProviderError)) throw error;
            return {
              ...ack,
              result: {
                ok: false,
                error: providerOpErrorSchema.parse({
                  class:
                    error instanceof GitProviderRateLimitedError
                      ? "rate_limited"
                      : error.publicCode === "pr_no_commits"
                        ? "create_refused"
                        : (error.errorClass ?? "transient"),
                  message: error.message,
                  httpStatus: error.statusCode ?? undefined,
                  publicCode: error.publicCode,
                  diagnostic: error.wireDetail?.message,
                  unsent: error.mutationUnsent ? true : undefined,
                }),
              },
            };
          }
        case "getPullRequest":
          if (status?.number !== op.number) throw new Error("Unexpected request number");
          return { ...ack, result: { ok: true, value: status } };
        case "updatePullRequest":
          mockUpdatePullRequest(op);
          return { ...ack, result: { ok: true, value: null } };
        default:
          throw new Error(`Unexpected fixture provider operation: ${op.type}`);
      }
    });
});

afterEach(() => {
  setMockGitPushOutcome(null);
});

async function scaffoldSshTask(db: AppDb) {
  const task = await scaffoldTask(db, {
    coordinatorState: "idle",
    repository: { repoUrl: REPO, forgeRepoId: "7" },
  });
  await seedProjectGitToken(db, task);
  await seedVerifiedGitCoordinator(db, task, {
    ...FIXTURE_GIT_ROUTE,
    verifiedOwner: { ...FIXTURE_GIT_ROUTE.verifiedOwner, repositoryId: "7" },
  });
  const remote = await defaultProjectRemote(db, task);
  if (!remote) throw new Error("Missing fixture attachment");
  const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
  const session = await connectTestRuntime(db, runtimeId);
  ready.set(runtimeId, session);
  await db
    .update(agents)
    .set({
      runtimeId,
      pid: 1234,
      worktreePath: "/worktrees/b1",
      turnIncarnationId: crypto.randomUUID(),
    })
    .where(eq(agents.id, task.coordinator.id));
  return { ...task, remote, runtimeId };
}

async function push(db: AppDb, s: Awaited<ReturnType<typeof scaffoldSshTask>>) {
  const { envelope } = await sealTestSecret(db, s.accountId, "key-bytes", sshKeyBinding(REPO));
  return pushCoordinatorWithSshKey(db, s.taskId, envelope);
}

const prs = (db: AppDb, taskId: string) =>
  db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.taskId, taskId), eq(artifacts.type, "pr")));

describe("Pinned PR publication ownership", () => {
  it.each(["default", "custom"] as const)(
    "reuses one exact PR on the saved %s base and never attaches a conversation",
    async (base) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldSshTask(db);
        const baseBranch = base === "custom" ? "feature-base" : "main";
        await db.update(tasks).set({ baseBranch }).where(eq(tasks.id, s.taskId));
        const other = await attachFixtureRepository(db, s, {
          repoUrl: "https://github.com/o/other",
          forgeRepoId: "8",
          defaultBranch: "next",
          name: "sibling",
        });
        await db.transaction((tx) => setDefaultProjectRemote(tx, other));
        for (let i = 0; i < 2; i++) await push(db, s);

        expect(mockCreatePullRequest).toHaveBeenCalledOnce();
        expect(mockCreatePullRequest).toHaveBeenCalledWith(
          expect.objectContaining({ baseBranch, headBranch: "b1" }),
        );
        expect(mockCreatePullRequest.mock.calls[0]?.[0].body).toMatch(
          /^<!-- unc:pr:[^>]+ -->\nunc #\d+(?:\n|$)/,
        );
        expect(await prs(db, s.taskId)).toMatchObject([
          { prNumber: 99, refData: { headSha: HEAD, repository: { forgeRepoId: "7" } } },
        ]);
        expect(
          await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)),
        ).toEqual([]);
        expect(
          await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, s.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not adopt or mutate an untracked open provider PR", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);
      mockFindPullRequests.mockResolvedValue([providerPr(57)]);
      await push(db, s);
      expect(mockFindPullRequests).toHaveBeenCalledOnce();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(mockUpdatePullRequest).not.toHaveBeenCalled();
      expect(await prs(db, s.taskId)).toEqual([]);
      expect(
        await db.select().from(gitPushRequests).where(eq(gitPushRequests.taskId, s.taskId)),
      ).toMatchObject([{ state: "succeeded", headSha: HEAD }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["fork", "missing source", "wrong head"] as const)(
    "does not record a provider create acknowledgement with %s evidence",
    async (invalid) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldSshTask(db);
        const bad = providerPr(99, {
          sourceRepositoryId: invalid === "fork" ? "8" : invalid === "missing source" ? null : "7",
          headSha: invalid === "wrong head" ? "d".repeat(40) : HEAD,
        });
        status = bad;
        mockFindPullRequests.mockResolvedValue([]);
        mockCreatePullRequest.mockResolvedValue(bad);
        await push(db, s);
        expect(mockCreatePullRequest).toHaveBeenCalledOnce();
        expect(await prs(db, s.taskId)).toEqual([]);
        expect(mockUpdatePullRequest).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("does not contact the forge for a trigger-head push", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);
      await installTestCodeTarget(db, s.taskId);
      await push(db, s);
      expect(mockFindPullRequests).not.toHaveBeenCalled();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(await prs(db, s.taskId)).toEqual([]);
      expect(
        await db
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.taskId, s.taskId), eq(artifacts.type, "branch-pushed"))),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to create when the pinned attachment retires during the provider lookup", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldSshTask(db);
      mockFindPullRequests.mockImplementationOnce(async () => {
        await db.transaction((tx) => retireProjectRemote(tx, s.remote, "retiring"));
        return [];
      });
      await push(db, s);
      expect(mockFindPullRequests).toHaveBeenCalledOnce();
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
      expect(await prs(db, s.taskId)).toEqual([]);
      expect(
        await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(eq(forgeSelfOperations.taskId, s.taskId), eq(forgeSelfOperations.kind, "pr_open")),
          ),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a possible create journal if cancellation wins before the response", async () => {
    const { db, pglite } = await createTestDatabase();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let sending: Promise<void> | undefined;
    try {
      const s = await scaffoldSshTask(db);
      mockCreatePullRequest.mockImplementationOnce(async () => {
        entered.resolve(undefined);
        await release.promise;
        status = providerPr(99);
        return status;
      });
      sending = push(db, s);
      await Promise.race([
        entered.promise,
        sending.then(() => {
          throw new Error("Push settled before the create boundary");
        }),
      ]);
      await claimTaskCloseTransition(db, s.taskId, {
        status: "cancelled",
        cause: "user",
        ingress: "scheduler",
        commandId: "cancel-during-push-create",
      });
      const cleanup = await db
        .select()
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "pr_close")));
      expect(cleanup).toHaveLength(1);
      expect(await prs(db, s.taskId)).toEqual([]);
      release.resolve(undefined);
      await sending;
      expect(await prs(db, s.taskId)).toEqual([]);
      expect(
        await db
          .select()
          .from(forgeSelfOperations)
          .where(
            and(eq(forgeSelfOperations.taskId, s.taskId), eq(forgeSelfOperations.kind, "pr_open")),
          ),
      ).toHaveLength(1);
      expect(mockCreatePullRequest).toHaveBeenCalledOnce();
    } finally {
      release.resolve(undefined);
      await sending?.catch(() => undefined);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Pinned PR publication retries", () => {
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
        const s = await scaffoldSshTask(db);
        const refusedBeforeSend =
          error instanceof RuntimeRequiredError || error instanceof ProviderDispatchLeaseExpired;
        if (refusedBeforeSend) beforeSend = error;
        else mockCreatePullRequest.mockRejectedValueOnce(error);

        // The push itself landed; the PR failure stays with its owner effect.
        await pushCoordinatorWithSshKey(
          db,
          s.taskId,
          (
            await sealTestSecret(
              db,
              s.accountId,
              "key-bytes",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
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
        if (refusedBeforeSend) {
          expect(mockCreatePullRequest).not.toHaveBeenCalled();
          expect(admission?.ownerKey).toMatch(/^pinned-pr-v1:reserved:/);
        } else {
          expect(admission?.prEvidence).toMatchObject({ knownUnsent: true });
        }

        // The retry opens the PR from the settled push, without pushing again.
        await retryGitPushEffect(db);
        const afterRetry = await artifactsOf(db, s.taskId);
        expect(afterRetry.filter((a) => a.type === "pr").map((a) => a.prNumber)).toEqual([99]);
        expect(afterRetry.filter((a) => a.type === "branch-pushed")).toHaveLength(1);
        expect(mockCreatePullRequest).toHaveBeenCalledTimes(refusedBeforeSend ? 1 : 2);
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
      const s = await scaffoldSshTask(db);
      mockFindPullRequests.mockRejectedValueOnce(
        new GitProviderError("GitHub API error: Bad Gateway", 502),
      );

      await pushCoordinatorWithSshKey(
        db,
        s.taskId,
        (
          await sealTestSecret(
            db,
            s.accountId,
            "key-bytes",
            sshKeyBinding("https://github.com/o/r"),
          )
        ).envelope,
      );
      const failed = await gitPushEffect(db, s.taskId);
      expect(failed.state).toBe("pending");
      expect(failed.lastError).toBe("Internal server error");
      expect(mockCreatePullRequest).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["stale lease", "claim", "superseded"] as const)(
    "keeps one redacted PR failure notice across terminal retry settlement (%s)",
    async (terminal) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldSshTask(db);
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
          (
            await sealTestSecret(
              db,
              s.accountId,
              "key-bytes",
              sshKeyBinding("https://github.com/o/r"),
            )
          ).envelope,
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
            errorClass: "create_refused",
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
        const [published] = await chat();
        expect(published?.payload).toMatchObject({
          reason: `Branch pushed, but the pull request could not be opened or recorded. ${publicFailureReason("pr_no_commits")}. GitHub said (HTTP 422): No commits between branches`,
        });

        const cutoff = new Date(effect.retryFirstFailedAt.getTime() + RETRY_GIVE_UP_MS + 1);
        if (terminal === "stale lease") {
          const result = await failEffect(db, {
            effect,
            leaseToken: crypto.randomUUID(),
            now: cutoff,
            error: "still failing",
            reconciliation: null,
            chatFailure: "stage" in effect.failureNotice ? effect.failureNotice : undefined,
          });
          expect(result).toMatchObject({ outcome: "lost_lease" });
        }
        if (terminal === "superseded") {
          // A different push succeeded on the branch; it is outside this effect's chain.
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
        expect((await gitPushEffect(db, s.taskId)).state).toBe("dead");
        expect(await chat()).toEqual([published]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
