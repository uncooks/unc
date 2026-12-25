import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  artifacts,
  events,
  forgeCiHeadStates,
  projectGitRemotes,
  resultAttemptPublications,
  resultItems,
  tasks,
  userNotifications,
  pendingAgentInputs,
} from "@/server/db/schema";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import {
  authorizesPrArtifactRepository,
  withPrArtifactRepository,
} from "@/server/engine/pr-artifact-repository";
import { gitHubCheckRunSettlement } from "@/server/git/ci-settlement";
import type { CommitChecks, PullRequestStatus } from "@/server/git/provider-types";
import { pinnedCiProvider } from "@/server/git/remote-credentials";
import { sameForgeSource } from "@/server/git/source-authority";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { resolveTaskState } from "@/server/task-state/resolve";
import { readCommitChecksValueSchema } from "@/server/runtime/protocol";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { drainDueJob } from "../helpers/drain-due-job";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";

vi.mock("@/server/git/remote-credentials", { spy: true });

const readCommitChecks = vi.fn<(input: { sha: string }) => Promise<CommitChecks>>();
const getPullRequestStatus = vi.fn<(input: { number: number }) => Promise<PullRequestStatus>>();

const HEAD = "a".repeat(40);
const repository = { provider: "github" as const, host: "github.com", forgeRepoId: "123" };
const prUrl = "https://github.com/o/r/pull/42";
const branch = "feature";

beforeEach(() => {
  readCommitChecks.mockReset();
  getPullRequestStatus.mockReset();
  const provider = {
    readCommitChecks,
    getPullRequestStatus,
    getCheckRunDetails: () => Promise.resolve({ annotations: [] }),
    listCiJobArtifacts: () =>
      Promise.resolve({
        scope: "check:42",
        artifacts: [],
        totalCount: 0,
        truncated: false,
      }),
  } satisfies Pick<
    Awaited<ReturnType<typeof pinnedCiProvider>>,
    "readCommitChecks" | "getPullRequestStatus" | "getCheckRunDetails" | "listCiJobArtifacts"
  >;
  vi.mocked(pinnedCiProvider)
    .mockReset()
    .mockResolvedValue(provider as never);
});

type InventoryItem = Extract<CommitChecks, { status: "ok" }>["items"][number];
function inventory(
  ...items: {
    status?: "in_progress" | "completed";
    id: number;
    name: string;
    conclusion: "success" | "failure" | "cancelled" | null;
  }[]
): CommitChecks {
  return readCommitChecksValueSchema.parse({
    status: "ok",
    items: items.map(({ status, id, name, conclusion }, index): InventoryItem => ({
      kind: "run",
      id: String(id),
      attempt: index + 1,
      name,
      status: status ?? "completed",
      conclusion,
    })),
    settlements: items.map((item) =>
      gitHubCheckRunSettlement({ ...item, status: item.status ?? "completed" }),
    ),
    failedJobs: [],
  });
}

async function fixture(db: TestDb) {
  const s = await scaffoldTask(db, { withWorker: false });
  const { runtimeId } = await createTestRuntime(db, s);
  await connectTestRuntime(db, runtimeId);
  const a = ulid();
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, s.taskId)),
    id: a,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR",
    prNumber: 42,
    prUrl,
    refData: {
      providerId: "10",
      repository,
      headSha: HEAD,
      headBranch: branch,
      providerTargetBranch: "main",
    },
  });
  const [task] = await db
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(eq(tasks.id, s.taskId));
  if (!task?.remoteId) throw new Error("Missing fixture attachment");
  const machine = createForgeMachine(db, {
    upgrade: () => Promise.reject(new Error("No CI hooks")),
  });
  const { jobs } = createForgeMachineJobs(db, machine);
  const job = jobs.find((j) => j.name === "forge-pinned-ci");
  const requests = jobs.find((j) => j.name === "forge-pinned-delivery");
  if (!job || !requests) throw new Error("Missing pinned Forge jobs");
  const runRequest = async () => {
    const [item] = await requests.claim(db, { limit: 1 });
    if (!item) throw new Error("Missing exact request demand");
    await executeDueWorkItem(requests, item);
  };
  const arm = () =>
    db.transaction((tx) => admitEvidence(tx, { taskId: s.taskId, artifactId: a, sha: HEAD }));
  const run = async (count = 1) => {
    await db
      .update(forgeCiHeadStates)
      .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
      .where(
        and(eq(forgeCiHeadStates.accountId, s.accountId), eq(forgeCiHeadStates.headSha, HEAD)),
      );
    const items = await job.claim(db, { limit: 1 });
    expect(items).toHaveLength(count);
    for (const item of items) await executeDueWorkItem(job, item);
  };
  const read = async () => {
    const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, a));
    if (!artifact) throw new Error("Missing fixture artifact");
    return artifact.refData;
  };
  const head = async () => {
    const [row] = await db
      .select()
      .from(forgeCiHeadStates)
      .where(
        and(eq(forgeCiHeadStates.accountId, s.accountId), eq(forgeCiHeadStates.headSha, HEAD)),
      );
    return row;
  };
  const completedEvents = () =>
    db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted")));
  return { ...s, a, remoteId: task.remoteId, arm, run, runRequest, read, head, completedEvents };
}

describe("Pinned CI reconciliation without a webhook", () => {
  it("settles the full inventory once, including checks with no progress event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      expect(await f.arm()).toBe(true);
      const build = { id: 100, name: "Build", conclusion: "failure" } as const;
      const lint = { id: 105, name: "Lint", conclusion: "success" } as const;
      readCommitChecks.mockResolvedValue(inventory(build, lint));
      await f.run();
      expect(await f.read()).toMatchObject({ ci_build: "failure", ci_lint: "success" });
      expect(await f.head()).toMatchObject({ inventoryStatus: "failed" });
      expect(await f.completedEvents()).toMatchObject([
        {
          payload: {
            type: "WebhookCheckCompleted",
            prNumber: 42,
            succeeded: ["Lint"],
            failed: ["Build"],
          },
        },
      ]);

      readCommitChecks.mockResolvedValue(inventory(build, lint));
      await f.run();
      expect(await f.completedEvents()).toHaveLength(1);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("notifies only the frozen published Result after the registered CI and review-ready lanes settle", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const { resultId, attemptId } = await seedSubmittedResult(db, f.taskId, "ready to review");
      const itemId = ulid();
      await db.insert(resultItems).values({
        id: itemId,
        projectId: f.projectId,
        attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: branch,
        displayMetadata: {},
        snapshotSourceTaskId: f.taskId,
        snapshotBranch: branch,
        snapshotHeadSha: HEAD,
        snapshotProvider: "github",
      });
      await db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: f.projectId,
        taskId: f.taskId,
        resultId,
        attemptId,
        primaryItemId: itemId,
        provider: "github",
        providerPullRequestId: "10",
        providerPullRequestNumber: 42,
        providerPullRequestUrl: prUrl,
        baseBranch: "main",
        headBranch: branch,
        submittedHeadSha: HEAD,
        publicationCommandId: ulid(),
      });
      const review = await ensureDeliverableReviewFixture(db, f.taskId);
      expect(review.eligible).toBe(true);
      const notices = () =>
        db.select().from(userNotifications).where(eq(userNotifications.taskId, f.taskId));
      expect(await f.arm()).toBe(true);
      const before = await drainDueJob(db, "review-ready-notification");
      expect(before.errors).toEqual([]);
      expect(await notices()).toEqual([]);

      readCommitChecks.mockResolvedValue(
        inventory({ id: 110, name: "Build", conclusion: "success" }),
      );
      await f.run();
      const settled = await f.head();
      expect(settled?.inventoryStatus).toBe("passed");
      expect(settled?.coveredDemandRevision).toBe(settled?.demandRevision);
      await drainDueJob(db, "review-ready-notification");
      expect(await notices()).toEqual([]);
      getPullRequestStatus.mockResolvedValue({
        id: "10",
        number: 42,
        state: "open",
        webUrl: prUrl,
        headSha: HEAD,
        headBranch: branch,
        targetBranch: "main",
        mergeable: true,
        mergeabilityState: "settled",
        mergedAt: null,
        mergeCommitSha: null,
        sourceRepositoryId: repository.forgeRepoId,
        targetRepositoryId: repository.forgeRepoId,
      });
      await f.runRequest();
      const after = await drainDueJob(db, "review-ready-notification");
      expect(after.errors).toEqual([]);
      expect(after.claimed).toBe(1);
      expect(await notices()).toMatchObject([{ category: "taskReview", userId: f.userId }]);
      await f.run();
      await drainDueJob(db, "review-ready-notification");
      expect(await notices()).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("discards a successful read if newer evidence changes the inventory obligation in flight", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      expect(await f.arm()).toBe(true);
      const previous = await f.head();
      readCommitChecks.mockImplementationOnce(async () => {
        expect(await f.arm()).toBe(true);
        return inventory({ id: 111, name: "Build", conclusion: "success" });
      });
      await f.run();
      const after = await f.head();
      expect(after?.demandRevision).toBeGreaterThan(previous?.demandRevision ?? 0);
      expect(after?.coveredDemandRevision).not.toBe(after?.demandRevision);
      expect(await f.read()).not.toHaveProperty("ci_build");
      expect(await f.completedEvents()).toHaveLength(0);

      readCommitChecks.mockResolvedValue(
        inventory({ id: 112, name: "Build", conclusion: "failure" }),
      );
      await f.run();
      expect(await f.read()).toMatchObject({ ci_build: "failure" });
      expect((await f.head())?.inventoryStatus).toBe("failed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["retired attachment", "closed task"] as const)(
    "discards checks from a %s during the provider read",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        expect(await f.arm()).toBe(true);
        readCommitChecks.mockImplementationOnce(async () => {
          if (change === "closed task") {
            const owner = await resolveTaskState(db, f.taskId);
            if (!owner) throw new Error("Missing live fixture task");
            expect(
              await claimTaskCloseTransition(db, f.taskId, {
                status: "cancelled",
                cause: "user",
                commandId: ulid(),
                ingress: "browser",
                expectedRevision: owner.revision,
                eagerDevNotification: false,
              }),
            ).not.toBeNull();
          } else {
            await db
              .update(projectGitRemotes)
              .set({ state: "retiring", isDefault: false })
              .where(eq(projectGitRemotes.id, f.remoteId));
          }
          return inventory({ id: 180, name: "Build", conclusion: "success" });
        });
        await f.run();
        expect(readCommitChecks).toHaveBeenCalledOnce();
        expect(await f.read()).not.toHaveProperty("ci_build");
        expect(await f.completedEvents()).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses an artifact stamped for a different repository at the same path", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db
        .update(artifacts)
        .set({
          refData: { ...(await f.read()), repository: { ...repository, forgeRepoId: "124" } },
        })
        .where(eq(artifacts.id, f.a));
      expect(await f.arm()).toBe(false);
      expect(await f.head()).toBeUndefined();
      expect(readCommitChecks).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
describe("commit status revision fencing", () => {
  it("does not let an older pending status supersede a newer completed status", async () => {
    const { acceptsCiProgress } = await import("@/server/integrations/forge/artifact-state");
    const current = {
      ciRun: {
        jobs: {
          "status:external": { id: 42, name: "status:external", status: "failure" as const },
        },
      },
    };
    expect(
      acceptsCiProgress(current, {
        jobs: [{ key: "status:external", id: 41, name: "status:external", status: "queued" }],
      }),
    ).toBe(false);
    expect(
      acceptsCiProgress(current, {
        jobs: [{ key: "status:external", id: 43, name: "status:external", status: "queued" }],
      }),
    ).toBe(true);
  });
});

describe("PR artifact immutable repository evidence", () => {
  const source = { ...repository, repoUrl: "https://github.com/o/r" };
  const verified = { id: "10", number: 42, webUrl: "https://github.com/o/r/pull/42" };
  const artifact = {
    prNumber: 42,
    prUrl: verified.webUrl,
    refData: { providerId: "10", headSha: HEAD },
  };
  it("keeps frozen source independent of externally advanced heads and repository renames", () => {
    const refData = withPrArtifactRepository(artifact.refData, source);
    expect(
      authorizesPrArtifactRepository(
        { ...artifact, refData: { ...refData, headSha: "b".repeat(40) } },
        { ...source, repoUrl: "https://github.com/o/renamed" },
      ),
    ).toBe(true);
    expect(
      authorizesPrArtifactRepository(
        { ...artifact, refData },
        { ...source, forgeRepoId: "8" },
        verified,
      ),
    ).toBe(false);
    expect(() => withPrArtifactRepository(refData, { ...source, forgeRepoId: "8" })).toThrow(
      "repository changed",
    );
  });
  it("refuses source-less artifacts even with a matching provider observation", () => {
    expect(authorizesPrArtifactRepository(artifact, source, verified)).toBe(false);
    expect(authorizesPrArtifactRepository(artifact, source)).toBe(false);
    expect(authorizesPrArtifactRepository(artifact, source, { ...verified, id: "11" })).toBe(false);
    expect(authorizesPrArtifactRepository(artifact, source, { ...verified, number: 43 })).toBe(
      false,
    );
    expect(
      authorizesPrArtifactRepository(artifact, source, {
        ...verified,
        webUrl: "https://github.com/foreign/r/pull/42",
      }),
    ).toBe(false);
    expect(
      authorizesPrArtifactRepository(
        { ...artifact, refData: { ...artifact.refData, repository: null } },
        source,
        verified,
      ),
    ).toBe(false);
  });
});

it("compares immutable provider source and observed global PR ids centrally", () => {
  const source = {
    provider: "github" as const,
    host: "github.com",
    forgeRepoId: "7",
    pullRequestId: "123",
  };
  expect(sameForgeSource(source, { ...source })).toBe(true);
  for (const changed of [
    { ...source, provider: "gitlab" as const },
    { ...source, host: "other.host" },
    { ...source, forgeRepoId: "8" },
    { ...source, pullRequestId: "890" },
    null,
  ])
    expect(sameForgeSource(source, changed)).toBe(false);
});
