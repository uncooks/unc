import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  artifacts,
  codeOwnershipRecords,
  events,
  forgeCiHeadStates,
  integrationInboxDeliveries,
  projectGitRemotes,
  projects,
  providerEventReceipts,
  runtimes,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { mergeabilityEpisode } from "@/server/engine/mergeability-state";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { pinnedCiProvider } from "@/server/git/remote-credentials";
import { applyMergeabilityStatusInTransaction } from "@/server/integrations/forge/artifact-state";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectGitToken } from "../helpers/secrets";

vi.mock("@/server/git/remote-credentials", { spy: true });
const getPullRequestStatus = vi.fn<(input: { number: number }) => Promise<PullRequestStatus>>();

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const branch = "feature/live";
const base = "main";
const number = 395;
const id = "10";
const forgeRepoId = "7";
type Provider = "github" | "gitlab";
const repoUrlFor = (provider: Provider) => `https://${provider}.com/o/r`;
const prUrlFor = (provider: Provider, repoUrl = repoUrlFor(provider)) =>
  `${repoUrl}${provider === "gitlab" ? "/-/merge_requests/" : "/pull/"}${String(number)}`;

beforeEach(() => {
  getPullRequestStatus.mockReset();
  vi.mocked(pinnedCiProvider)
    .mockReset()
    .mockResolvedValue({ getPullRequestStatus } as never);
});

async function fixture(db: TestDb, provider: Provider = "gitlab") {
  const repoUrl = repoUrlFor(provider);
  const s = await scaffoldTask(db, {
    withWorker: false,
    repository: { repoUrl, defaultBranch: base, forgeRepoId },
  });
  const [task] = await db
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(eq(tasks.id, s.taskId));
  if (!task?.remoteId) throw new Error("Missing fixture attachment");
  await db.update(projects).set({ nudgeOnMergeConflict: true }).where(eq(projects.id, s.projectId));
  await seedProjectGitToken(db, s);
  const { runtimeId } = await createTestRuntime(db, s);
  await db
    .update(runtimes)
    .set({ capabilities: [...PINNED_GITLAB_CI] })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  const a = ulid();
  const repo = { provider, host: new URL(repoUrl).host, forgeRepoId };
  const prUrl = prUrlFor(provider);
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, s.taskId)),
    id: a,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR",
    refData: {
      repository: repo,
      providerId: id,
      headSha: A,
      headBranch: branch,
      providerTargetBranch: base,
      merge_conflict: "true",
      merge_conflict_err: "Conflict with 'main'",
    },
    prNumber: number,
    prUrl,
  });
  const api = createForgeMachineJobs(
    db,
    createForgeMachine(db, { upgrade: () => Promise.reject(new Error("No hooks in this poll")) }),
  );
  const job = api.jobs.find((j) => j.name === "forge-pinned-delivery");
  if (!job) throw new Error("Pinned request job is not registered");
  const artifact = async () => {
    const [row] = await db.select().from(artifacts).where(eq(artifacts.id, a));
    if (!row) throw new Error("Missing fixture artifact");
    return row;
  };
  const project = {
    id: s.projectId,
    accountId: s.accountId,
    nudgeOnMergeConflict: true,
    gitProvider: provider,
    repoUrl,
    forgeRepoId,
  };
  const applyObservation = async (
    state: "checking" | "mergeable" | "conflict",
    evidence?: "provider" | "git" | "refusal",
  ) => {
    const row = await artifact();
    return db.transaction((tx) =>
      applyMergeabilityStatusInTransaction(tx, project, row, state, {
        prNumber: number,
        headSha: A,
        targetBranch: base,
        evidence,
        ...(evidence === "provider" && {
          mergeabilityState: state === "checking" ? "checking" : "settled",
        }),
        repository: { ...repo, repoUrl },
      }),
    );
  };
  const arm = (sha = A) =>
    db.transaction((tx) => admitEvidence(tx, { taskId: s.taskId, artifactId: a, sha }));
  const outcome = (patch: Partial<PullRequestStatus> = {}): PullRequestStatus => ({
    id,
    number,
    state: "open",
    webUrl: prUrl,
    headSha: A,
    headBranch: branch,
    targetBranch: base,
    mergeable: true,
    mergeabilityState: "settled",
    mergedAt: null,
    mergeCommitSha: null,
    sourceRepositoryId: forgeRepoId,
    targetRepositoryId: forgeRepoId,
    ...patch,
  });
  const run = async (count = 1) => {
    const items = await job.claim(db, { limit: 1 });
    expect(items).toHaveLength(count);
    for (const item of items) await executeDueWorkItem(job, item);
  };
  return {
    ...s,
    a,
    remoteId: task.remoteId,
    artifact,
    project,
    applyObservation,
    arm,
    outcome,
    run,
  };
}

describe("GitLab mergeability recheck for an exact request", () => {
  it("clears the stale error while checking, then settles mergeability through the registered poll", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      expect(await f.arm()).toBe(true);
      getPullRequestStatus.mockResolvedValue(
        f.outcome({ mergeable: null, mergeabilityState: "checking" }),
      );
      await f.run();
      expect((await f.artifact()).refData.merge_conflict).toBe("checking");
      expect((await f.artifact()).refData).not.toHaveProperty("merge_conflict_err");

      await db
        .update(integrationInboxDeliveries)
        .set({ dueAt: sql`clock_timestamp() - interval '1 second'` })
        .where(
          and(
            eq(integrationInboxDeliveries.taskId, f.taskId),
            eq(integrationInboxDeliveries.machineKind, "request"),
          ),
        );
      getPullRequestStatus.mockResolvedValue(f.outcome());
      await f.run();
      expect((await f.artifact()).refData.merge_conflict).toBe("false");
      expect((await f.artifact()).refData).not.toHaveProperty("merge_conflict_err");
      expect(getPullRequestStatus).toHaveBeenNthCalledWith(1, { number });
      expect(getPullRequestStatus).toHaveBeenNthCalledWith(2, { number });
      const changed = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, f.taskId), eq(events.eventType, "WebhookMergeabilityChanged")),
        );
      expect(changed.map(({ payload }) => payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "checking" }),
          expect.objectContaining({ status: "mergeable" }),
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { latest: "checking", evidence: "provider", late: null },
    { latest: "checking", evidence: "provider", late: false },
    { latest: "mergeable", evidence: "provider", late: null },
    { latest: "mergeable", evidence: "provider", late: false },
    { latest: "conflict", evidence: "git", late: null },
    { latest: "conflict", evidence: "git", late: true },
    { latest: "conflict", evidence: "refusal", late: null },
    { latest: "conflict", evidence: "refusal", late: true },
  ] as const)(
    "does not let the in-flight $late poll overrule $latest ($evidence)",
    async ({ latest, evidence, late }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        await f.applyObservation("checking");
        const sampled = await f.artifact();
        expect(await f.arm()).toBe(true);
        getPullRequestStatus.mockImplementation(async () => {
          await f.applyObservation(latest, evidence);
          return f.outcome({
            mergeable: late,
            mergeabilityState: late === null ? "checking" : "settled",
          });
        });
        await f.run();
        const after = await f.artifact();
        expect(after.refData.merge_conflict).toBe(
          latest === "mergeable" ? "false" : latest === "conflict" ? "true" : "checking",
        );
        const episode = mergeabilityEpisode(after.refData);
        if (latest === "checking") {
          expect(episode?.checkingObserved).toBe(true);
          if (late === false) expect(episode?.probeId).toBeTypeOf("string");
        } else {
          expect(episode?.generation).not.toBe(mergeabilityEpisode(sampled.refData)?.generation);
          expect(episode?.probeId).toBeUndefined();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("Pinned request poll repository and head ownership", () => {
  it("follows A to B to C to B and atomically arms CI for adopted heads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db, "github");
      expect(await f.arm()).toBe(true);
      for (const headSha of [B, C, B]) {
        getPullRequestStatus.mockResolvedValue(f.outcome({ headSha }));
        await f.run();
        expect((await f.artifact()).refData.headSha).toBe(headSha);
        const heads = await db
          .select()
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.headSha, headSha));
        expect(heads).toMatchObject([{ forgeRepoId, projectIds: [f.projectId] }]);
        expect(heads[0]?.dueAt).toBeInstanceOf(Date);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("converges on the same saved attachment after the canvas default changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db, "github");
      expect(await f.arm()).toBe(true);
      await db
        .update(projectGitRemotes)
        .set({ isDefault: false })
        .where(eq(projectGitRemotes.id, f.remoteId));
      await db.insert(projectGitRemotes).values({
        id: ulid(),
        state: "attached",
        projectId: f.projectId,
        accountId: f.accountId,
        name: "next",
        gitProvider: "github",
        repoUrl: "https://github.com/o/b",
        repoUrlKey: "github.com/o/b",
        defaultBranch: base,
        origin: "https://github.com",
        forgeRepoId: "8",
        isDefault: true,
      });
      getPullRequestStatus.mockResolvedValue(f.outcome({ headSha: B }));
      await f.run();
      expect((await f.artifact()).refData.headSha).toBe(B);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["reused request number", { id: "999" }],
    ["different URL", { webUrl: "https://github.com/o/b/pull/395" }],
    ["fork source", { sourceRepositoryId: "8" }],
    ["swapped target", { targetRepositoryId: "8" }],
    ["wrong branch", { headBranch: "feature/other" }],
  ] as const)("does not settle a merge from a %s", async (_label, patch) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db, "github");
      expect(await f.arm()).toBe(true);
      const before = await f.artifact();
      getPullRequestStatus.mockResolvedValue(
        f.outcome({
          state: "merged",
          mergedAt: new Date().toISOString(),
          mergeCommitSha: B,
          ...patch,
        }),
      );
      await f.run();
      expect(await f.artifact()).toEqual(before);
      expect(await db.select().from(providerEventReceipts)).toHaveLength(0);
      expect(await db.select().from(codeOwnershipRecords)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["closed", "merged", "unattributed close"] as const)(
    "requires the exact provider timestamp for %s",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db, "github");
        expect(await f.arm()).toBe(true);
        const at = new Date().toISOString();
        getPullRequestStatus.mockResolvedValue(
          f.outcome({
            state: kind === "merged" ? "merged" : "closed",
            mergedAt: kind === "merged" ? at : null,
            mergeCommitSha: kind === "merged" ? B : null,
            ...(kind === "closed" ? { closedAt: at } : {}),
          }),
        );
        await f.run();
        const receipts = await db.select().from(providerEventReceipts);
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
        if (kind === "unattributed close") {
          expect(receipts).toHaveLength(0);
          expect(state?.phase).not.toBe("closed");
        } else {
          expect(receipts).toMatchObject([{ taskId: f.taskId, eventPayload: { occurredAt: at } }]);
          expect(state?.phase).toBe("closed");
        }
        expect(await db.select().from(codeOwnershipRecords)).toMatchObject(
          kind === "merged" ? [{ taskId: f.taskId, forgeRepoId, commitSha: B, kind: "merge" }] : [],
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
describe("PR URL repository identity", () => {
  it.each([
    {
      provider: "github",
      repo: "https://github.com/ACME/WIDGET.git/",
      pr: "https://github.com/Acme/Widget/pull/1",
      matches: true,
    },
    {
      provider: "gitlab",
      repo: "https://gitlab.example.com/ACME/TOOLS/WIDGET.git/",
      pr: "https://gitlab.example.com/Acme/Tools/Widget/-/merge_requests/1",
      matches: true,
    },
    {
      provider: "github",
      repo: "https://github.com/acme/widget",
      pr: "https://github.com/Acme/Other/pull/1",
      matches: false,
    },
    {
      provider: "gitlab",
      repo: "https://gitlab.example.com/acme/tools/widget",
      pr: "https://gitlab.example.com/Acme/Tools/Other/-/merge_requests/1",
      matches: false,
    },
    {
      provider: "github",
      repo: "https://GITHUB.com/o/r.git/",
      pr: "https://www.github.com/o/r/pull/7",
      matches: true,
    },
    {
      provider: "github",
      repo: "https://www.github.com/o/r/",
      pr: "https://github.com/o/r/pull/7",
      matches: true,
    },
    {
      provider: "gitlab",
      repo: "https://GITLAB.example.com/group/sub/repo.git/",
      pr: "https://gitlab.example.com/group/sub/repo/-/merge_requests/1",
      matches: true,
    },
    {
      provider: "gitlab",
      repo: "https://gitlab.example.com/o/a",
      pr: "https://gitlab.example.com/o/b/-/merge_requests/1",
      matches: false,
    },
    {
      provider: "gitlab",
      repo: "https://gitlab-a.example.com/o/r",
      pr: "https://gitlab-b.example.com/o/r/-/merge_requests/1",
      matches: false,
    },
    {
      provider: "gitlab",
      repo: "https://gitlab.example.com/o/r",
      pr: "https://gitlab.example.com:8443/o/r/-/merge_requests/1",
      matches: false,
    },
    {
      provider: "github",
      repo: "https://github.com/o/r",
      pr: "http://github.com/o/r/pull/7",
      matches: false,
    },
    {
      provider: "github",
      repo: "https://github.com/o/r",
      pr: "https://github.com/o/r/issues/7",
      matches: false,
    },
    { provider: "github", repo: "https://github.com/o/r", pr: "invalid", matches: false },
    { provider: "github", repo: "https://github.com/o/r", pr: null, matches: false },
  ] as const)("compares repository $repo with PR $pr", async ({ provider, repo, pr, matches }) => {
    const { pullRequestBelongsToRepository } = await import("@/server/git/repo-url");
    expect(pullRequestBelongsToRepository(pr, repo, provider)).toBe(matches);
  });
});
