import { forgeCiHeadStates } from "@/server/db/schema";
import { projectRepoSelection, type RepoProject } from "@/server/engine/repo";
import { drainDueJob } from "../helpers/drain-due-job";
/**
 * GitLab recomputes MR mergeability asynchronously after a source-branch push
 * (a rebase force-push) and does NOT fire a settled follow-up MR webhook. The
 * webhook route therefore flips the PR artifact to a neutral "checking" state
 * (`handleMergeabilityChecking`) and schedules a delayed re-poll of
 * `getPullRequestStatus` that routes to `handleMergeConflictResolved` /
 * `handleMergeConflictEvent` once the real state settles. Without this, a stale
 * `merge_conflict: "true"` flag — and its red sidebar dot — would stick even
 * after the coordinator resolves the merge conflict.
 *
 * These tests exercise that recheck loop via the exported engine function,
 * injecting a stub `getPullRequestStatus` through `vi.mock`.
 */
import { artifacts, events, projects, taskStates } from "@/server/db/schema";
import type { GitProvider, PullRequestStatus } from "@/server/git/provider-types";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { ScaffoldResult } from "../helpers/fixtures";
import { scaffoldTask } from "../helpers/fixtures";

type ProjectRow = RepoProject;

const stubProvider: Partial<GitProvider> & {
  getPullRequestStatus: (ref: { number: number }) => Promise<PullRequestStatus>;
} = {
  getPullRequestStatus: vi.fn(),
};

vi.mock("@/server/git/provider", () => ({
  createGitProviderForProject: vi.fn(() => stubProvider),
  prepareForgeRuntimeProvider: vi.fn(() => stubProvider),
}));

import { handleMergeabilityChecking } from "../helpers/forge-state";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(stubProvider.getPullRequestStatus).mockReset();
});

function fixtureRepository(project: ProjectRow, forgeRepoId = "7") {
  return {
    provider: project.gitProvider ?? "github",
    host: new URL(project.repoUrl ?? "").host,
    forgeRepoId,
  };
}

async function seedConflictedPr(
  db: TestDb,
  s: ScaffoldResult,
  prNumber: number,
  knownIdentity = true,
): Promise<ProjectRow> {
  if (knownIdentity)
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  const project = (
    await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId))
      .limit(1)
  )[0];
  if (!project) throw new Error("project not found");
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: `MR ${String(prNumber)}`,
    refData: {
      providerId: "10",
      repository: fixtureRepository(project),
      headSha: "a".repeat(40),
      headBranch: "feature/recheck",
      merge_conflict: "true",
      merge_conflict_err: "Conflict with 'main'",
    },
    prNumber,
    prUrl: `${project.repoUrl ?? ""}${project.gitProvider === "gitlab" ? "/-/merge_requests/" : "/pull/"}${String(prNumber)}`,
    createdAt: new Date(),
  });
  return project;
}

describe("GitLab mergeability recheck after source-branch push", () => {
  it("flips a recorded conflict to a neutral 'checking' state and strips the stale error", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const prNumber = 395;
      const project = await seedConflictedPr(db, s, prNumber);

      await handleMergeabilityChecking(project, { prNumber, targetBranch: "main" });

      const art = (
        await db.select().from(artifacts).where(eq(artifacts.prNumber, prNumber)).limit(1)
      )[0];
      if (!art) throw new Error("artifact not found");
      const refData = art.refData as Record<string, string>;
      expect(refData.merge_conflict).toBe("checking");
      expect(refData).not.toHaveProperty("merge_conflict_err");

      const evs = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookMergeabilityChanged")),
        );
      expect(evs).toHaveLength(1);
      const firstEvent = evs[0];
      if (!firstEvent) throw new Error("mergeability event not found");
      expect((firstEvent.payload as { status?: string }).status).toBe("checking");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the conflict flag once the delayed re-poll reports the MR mergeable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const prNumber = 395;
      const project = await seedConflictedPr(db, s, prNumber);

      vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
        id: "10",
        number: prNumber,
        state: "open",
        webUrl: `https://git.ex.test/acme/unc/-/merge_requests/${String(prNumber)}`,
        mergeable: true,
        headBranch: "feature/recheck",
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        mergeCommitSha: null,
        targetBranch: "main",
        mergedAt: null,
      });

      await handleMergeabilityChecking(project, { prNumber, targetBranch: "main" });
      const [scheduled] = await db.select().from(artifacts).where(eq(artifacts.prNumber, prNumber));
      if (!scheduled?.mergeabilityNextCheckAt) throw new Error("recheck deadline missing");
      await drainDueJob(db, "pr-mergeability-recheck", scheduled.mergeabilityNextCheckAt);

      expect(stubProvider.getPullRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({ number: prNumber }),
      );

      const art = (
        await db.select().from(artifacts).where(eq(artifacts.prNumber, prNumber)).limit(1)
      )[0];
      if (!art) throw new Error("artifact not found");
      const refData = art.refData as Record<string, string>;
      expect(refData.merge_conflict).toBe("false");
      expect(refData).not.toHaveProperty("merge_conflict_err");

      const resolvedEvents = await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookMergeabilityChanged")),
        );
      // One "checking" (from handleMergeabilityChecking) + one "mergeable" (resolved).
      expect(
        resolvedEvents.some((e) => (e.payload as { status?: string }).status === "mergeable"),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("live PR demand reconciliation", () => {
  it("follows A to B to C to B using live reads and arms CI for every new head", async () => {
    const { db, pglite } = await createTestDatabase();
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const { prReconciles } = await import("@/server/db/schema");
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await seedConflictedPr(db, s, 395);
      if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
      const a = "a".repeat(40),
        b = "b".repeat(40),
        c = "c".repeat(40);
      await db
        .update(artifacts)
        .set({ refData: { repository: fixtureRepository(project), providerId: "10", headSha: a } })
        .where(eq(artifacts.prNumber, 395));
      for (const [index, head] of [b, c, b].entries()) {
        vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
          id: "10",
          number: 395,
          state: "open",
          webUrl: "https://github.com/o/r/pull/395",
          headSha: head,
          headBranch: "feature/live",
          targetBranch: "main",
          mergeable: true,
          mergedAt: null,
          mergeCommitSha: null,
        });
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
          route: "project",
          event: "pull_request",
          payload: {
            action: "synchronize",
            pull_request: {
              number: 395,
              updated_at: new Date(1_800_000_000_000 + index * 1000).toISOString(),
              head: { sha: a },
            },
          },
          deliveryId: `pr-live-${String(index)}`,
          payloadHash: "a".repeat(64),
        });
        const result = await drainDueJob(db, "pr-reconcile");
        expect(result.errors).toEqual([]);
        const [artifact] = await db.select().from(artifacts).where(eq(artifacts.prNumber, 395));
        expect(artifact?.refData.headSha).toBe(head);
        expect(artifact?.ciReconcileHead).toBeNull();
        {
          const heads = await db
            .select()
            .from(forgeCiHeadStates)
            .where(eq(forgeCiHeadStates.headSha, head));
          expect(heads).toHaveLength(1);
          expect(heads[0]?.dueAt).toBeInstanceOf(Date);
        }
      }
      const [demand] = await db.select().from(prReconciles);
      expect(demand?.generation).toBe(3);
      expect(demand?.reconciledGeneration).toBe(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("discards a fetched value after a newer demand bump, then reads again", async () => {
    const { db, pglite } = await createTestDatabase();
    const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
    const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
    const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
    const { prReconciles } = await import("@/server/db/schema");
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await seedConflictedPr(db, s, 395);
      const a = "a".repeat(40),
        c = "c".repeat(40);
      await db
        .update(artifacts)
        .set({ refData: { repository: fixtureRepository(project), providerId: "10", headSha: a } })
        .where(eq(artifacts.prNumber, 395));
      await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
      vi.mocked(stubProvider.getPullRequestStatus).mockImplementationOnce(async () => {
        await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
        return {
          id: "10",
          number: 395,
          state: "open",
          webUrl: "https://github.com/o/r/pull/395",
          headSha: "b".repeat(40),
          headBranch: "feature/live",
          targetBranch: "main",
          mergeable: false,
          mergedAt: null,
          mergeCommitSha: null,
        };
      });
      const job = createPrReconcileJob(db);
      const [item] = await job.claim(db, { limit: 1 });
      if (!item) throw new Error("missing demand claim");
      await executeDueWorkItem(job, item);
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.prNumber, 395)))[0]?.refData.headSha,
      ).toBe(a);
      expect((await db.select().from(prReconciles))[0]?.reconciledGeneration).toBe(0);
      vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
        id: "10",
        number: 395,
        state: "open",
        webUrl: "https://github.com/o/r/pull/395",
        headSha: c,
        headBranch: "feature/live",
        targetBranch: "main",
        mergeable: true,
        mergedAt: null,
        mergeCommitSha: null,
      });
      await drainDueJob(db, "pr-reconcile");
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.prNumber, 395)))[0]?.refData.headSha,
      ).toBe(c);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("PR repository identity discovery", () => {
  it.each(["discovery", "url_repoint", "known_id_repoint"] as const)(
    "handles %s between signed delivery and PR reconcile",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      const { prReconciles, providerEventReceipts, taskStates } =
        await import("@/server/db/schema");
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db
          .update(projects)
          .set({ forgeRepoId: change === "known_id_repoint" ? "10" : null })
          .where(eq(projects.id, s.projectId));
        const project = await seedConflictedPr(db, s, 395, false);
        if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
        const headSha = "a".repeat(40);
        const closedAt = new Date(Date.now() + 1000).toISOString();
        await db
          .update(artifacts)
          .set({
            refData: {
              repository: fixtureRepository(
                project,
                change === "discovery" ? "11" : change === "known_id_repoint" ? "10" : "7",
              ),
              headSha,
              providerId: "10",
              headBranch: "feature/live",
            },
          })
          .where(eq(artifacts.prNumber, 395));
        vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
          id: "10",
          number: 395,
          state: "closed",
          headSha,
          headBranch: "feature/live",
          webUrl: "https://github.com/o/r/pull/395",
          targetBranch: "main",
          mergeable: null,
          mergedAt: null,
          mergeCommitSha: null,
        });
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
          route: "project",
          event: "pull_request",
          deliveryId: "closed-before-discovery",
          payloadHash: "f".repeat(64),
          payload: { action: "closed", pull_request: { number: 395, closed_at: closedAt } },
        });
        await db
          .update(projects)
          .set({
            forgeRepoId: "11",
            ...(change === "url_repoint" ? { repoUrl: "https://github.com/o/other" } : {}),
          })
          .where(eq(projects.id, project.id));
        expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
        const receipts = await db.select().from(providerEventReceipts);
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        const [demand] = await db.select().from(prReconciles);
        if (change === "discovery") {
          expect(receipts).toHaveLength(1);
          expect(receipts[0]?.eventPayload.occurredAt).toBe(closedAt);
          expect(state).toMatchObject({ phase: "closed" });
          expect(demand).toMatchObject({
            generation: 1,
            reconciledGeneration: 1,
            hintClosedAt: new Date(closedAt),
            dueAt: null,
          });
        } else {
          expect(receipts).toHaveLength(0);
          expect(state?.phase).not.toBe("closed");
          expect(stubProvider.getPullRequestStatus).not.toHaveBeenCalled();
          expect(demand?.reconciledGeneration).toBe(0);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("PR terminal occurrence timestamps", () => {
  it.each(["live", "closed_hint", "transition_hint", "missing"] as const)(
    "uses %s without inventing a reconcile timestamp",
    async (source) => {
      const { db, pglite } = await createTestDatabase();
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      const { providerEventReceipts } = await import("@/server/db/schema");
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db
          .update(projects)
          .set({ gitProvider: "gitlab", repoUrl: "https://gitlab.com/o/r" })
          .where(eq(projects.id, s.projectId));
        const project = await seedConflictedPr(db, s, 395);
        if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
        const headSha = "a".repeat(40),
          stamp = new Date(Date.now() + 1000).toISOString();
        await db
          .update(artifacts)
          .set({
            refData: {
              repository: fixtureRepository(project),
              headSha,
              providerId: "10",
              headBranch: "feature/live",
            },
          })
          .where(eq(artifacts.prNumber, 395));
        vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
          id: "10",
          number: 395,
          state: "closed",
          webUrl: "https://gitlab.com/o/r/-/merge_requests/395",
          headSha,
          headBranch: "feature/live",
          targetBranch: "main",
          mergeable: null,
          mergedAt: null,
          mergeCommitSha: null,
          ...(source === "live" ? { closedAt: stamp } : {}),
        });
        const input = {
          project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
          route: "project" as const,
          event: "Merge Request Hook",
          payloadHash: "d".repeat(64),
          payload: {
            object_attributes: {
              iid: 395,
              state: "closed",
              action: "close",
              ...(source === "closed_hint" ? { closed_at: stamp } : {}),
              ...(source === "transition_hint" ? { updated_at: stamp } : {}),
            },
          },
        };
        await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "closed-first" });
        const first = await drainDueJob(db, "pr-reconcile");
        expect(first.errors).toEqual([]);
        await ingestAndDrainForgeFacts(db, { ...input, deliveryId: "closed-copy" });
        expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
        const receipts = await db.select().from(providerEventReceipts);
        expect(receipts).toHaveLength(source === "missing" ? 0 : 1);
        if (source !== "missing") expect(receipts[0]?.eventPayload.occurredAt).toBe(stamp);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it("records distinct close occurrences after a reopen at the same head", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  const { providerEventReceipts } = await import("@/server/db/schema");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const project = await seedConflictedPr(db, s, 395);
    if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
    const headSha = "a".repeat(40),
      first = new Date(Date.now() + 1000).toISOString(),
      last = new Date(Date.now() + 3000).toISOString();
    await db
      .update(artifacts)
      .set({
        refData: {
          repository: fixtureRepository(project),
          headSha,
          providerId: "10",
          headBranch: "feature/live",
        },
      })
      .where(eq(artifacts.prNumber, 395));
    for (const [index, closedAt] of [first, null, last].entries()) {
      vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
        id: "10",
        number: 395,
        state: closedAt ? "closed" : "open",
        closedAt,
        webUrl: "https://github.com/o/r/pull/395",
        headSha,
        headBranch: "feature/live",
        targetBranch: "main",
        mergeable: null,
        mergedAt: null,
        mergeCommitSha: null,
      });
      await ingestAndDrainForgeFacts(db, {
        project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
        route: "project",
        event: "pull_request",
        deliveryId: `close-reopen-${String(index)}`,
        payloadHash: "e".repeat(64),
        payload: {
          action: closedAt ? "closed" : "reopened",
          pull_request: { number: 395, closed_at: closedAt },
        },
      });
      expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    }
    const receipts = await db.select().from(providerEventReceipts);
    expect(receipts).toHaveLength(2);
    expect(new Set(receipts.map((receipt) => receipt.eventPayload.occurredAt))).toEqual(
      new Set([first, last]),
    );
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("journals a delayed live PR close without superseding a newer user terminal action", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  const { providerEventReceipts, taskStates } = await import("@/server/db/schema");
  const { claimTaskCloseTransition } = await import("@/server/engine/close-transition");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const project = await seedConflictedPr(db, s, 395);
    if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
    await claimTaskCloseTransition(db, s.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: "newer-user-terminal",
      ingress: "browser",
      eagerDevNotification: false,
    });
    const [before] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
      id: "10",
      number: 395,
      state: "closed",
      closedAt: "2020-01-01T00:00:00.000Z",
      webUrl: "https://github.com/o/r/pull/395",
      headSha: "a".repeat(40),
      headBranch: "feature/live",
      targetBranch: "main",
      mergeable: null,
      mergedAt: null,
      mergeCommitSha: null,
    });
    await ingestAndDrainForgeFacts(db, {
      project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
      route: "project",
      event: "pull_request",
      deliveryId: "delayed-close",
      payloadHash: "f".repeat(64),
      payload: {
        action: "closed",
        pull_request: { number: 395, closed_at: "2020-01-01T00:00:00.000Z" },
      },
    });
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    const [after] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(after).toMatchObject({
      phase: before?.phase,
      outcome: before?.outcome,
      closureCause: before?.closureCause,
      finishedAt: before?.finishedAt,
      lifecycleVersion: before?.lifecycleVersion,
    });
    const [receipt] = await db
      .select()
      .from(providerEventReceipts)
      .where(eq(providerEventReceipts.taskId, s.taskId));
    expect(receipt).toMatchObject({ resolution: "ignored", eventKind: "pull_request_closed" });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("live PR artifact provider identity", () => {
  it.each(["closed", "merged"] as const)(
    "leaves repository A's task and artifact untouched when repository B's PR is %s",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await seedConflictedPr(db, s, 7);
        await db
          .update(projects)
          .set({
            repoUrl: "https://github.com/o/b",
            forgeRepoId: "222",
          })
          .where(eq(projects.id, s.projectId));
        const [project] = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId));
        if (!project?.repoUrl || !project.gitProvider) throw new Error("repository missing");
        const beforeArtifacts = await db.select().from(artifacts);
        const beforeStates = await db.select().from(taskStates);
        const at = new Date().toISOString();
        vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
          id: "999",
          number: 7,
          state,
          closedAt: at,
          mergedAt: state === "merged" ? at : null,
          webUrl: "https://github.com/o/b/pull/7",
          headSha: "b".repeat(40),
          headBranch: "feature/b",
          targetBranch: "main",
          mergeable: true,
          mergeCommitSha: null,
        });
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
          route: "project",
          event: "pull_request",
          payload: { action: "closed", pull_request: { number: 7 } },
          deliveryId: "repoint-close",
          payloadHash: "b".repeat(64),
        });
        expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
        expect(await db.select().from(artifacts)).toEqual(beforeArtifacts);
        expect(await db.select().from(taskStates)).toEqual(beforeStates);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["10", "999"])(
    "selects the current repository artifact with provider id %s among artifacts sharing its number",
    async (providerId) => {
      const { db, pglite } = await createTestDatabase();
      const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const project = await seedConflictedPr(db, s, 7);
        if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
        const [before] = await db.select().from(artifacts);
        if (!before) throw new Error("artifact missing");
        await db
          .update(artifacts)
          .set({ prUrl: "https://github.com/o/old/pull/7" })
          .where(eq(artifacts.id, before.id));
        const oldArtifact = { ...before, prUrl: "https://github.com/o/old/pull/7" };
        const id = ulid();
        await db.insert(artifacts).values({
          seq: 2,
          id,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "Current PR",
          prNumber: 7,
          prUrl: "https://www.github.com/o/r/pull/7",
          refData: { repository: fixtureRepository(project), providerId, headSha: "a".repeat(40) },
        });
        vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
          id: providerId,
          number: 7,
          state: "open",
          mergedAt: null,
          mergeCommitSha: null,
          webUrl: "https://github.com/o/r/pull/7",
          headSha: "b".repeat(40),
          headBranch: "feature/current",
          targetBranch: "main",
          mergeable: true,
        });
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
          route: "project",
          event: "pull_request",
          payload: { action: "synchronize", pull_request: { number: 7 } },
          deliveryId: "matching-pr",
          payloadHash: "c".repeat(64),
        });
        expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
        expect(
          (await db.select().from(artifacts).where(eq(artifacts.id, id)))[0]?.refData.headSha,
        ).toBe("b".repeat(40));
        expect((await db.select().from(artifacts).where(eq(artifacts.id, before.id)))[0]).toEqual(
          oldArtifact,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it("preserves repository A task when a new GitLab instance has the same MR database id", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const s = await scaffoldTask(db, { withWorker: false });
    await db.insert(artifacts).values({
      seq: 3,
      id: crypto.randomUUID(),
      taskId: s.taskId,
      agentId: s.coordinator.id,
      type: "pr",
      title: "A PR",
      prNumber: 1,
      prUrl: "https://gitlab-a.example.com/o/a/-/merge_requests/1",
      refData: {
        repository: { provider: "gitlab", host: "gitlab-a.example.com", forgeRepoId: "111" },
        providerId: "1",
        headSha: "a".repeat(40),
        headBranch: "feature/a",
      },
    });
    await db
      .update(projects)
      .set({
        repoUrl: "https://gitlab-b.example.com/o/b",
        forgeRepoId: "222",
        gitProvider: "gitlab",
      })
      .where(eq(projects.id, s.projectId));
    const beforeArtifacts = await db.select().from(artifacts);
    const beforeStates = await db.select().from(taskStates);
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId));
    if (!project?.repoUrl || !project.gitProvider) throw Error("missing");
    vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
      id: "1",
      number: 1,
      state: "closed",
      closedAt: new Date().toISOString(),
      webUrl: "https://gitlab-b.example.com/o/b/-/merge_requests/1",
      headSha: "b".repeat(40),
      headBranch: "feature/b",
      targetBranch: "main",
      mergeable: null,
      mergedAt: null,
      mergeCommitSha: null,
    });
    await ingestAndDrainForgeFacts(db, {
      project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
      route: "project",
      event: "Merge Request Hook",
      payload: { object_attributes: { iid: 1, action: "close", state: "closed" } },
      deliveryId: "different-repo",
      payloadHash: "b".repeat(64),
    });
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).not.toBe("closed");
    expect(await db.select().from(artifacts)).toEqual(beforeArtifacts);
    expect(await db.select().from(taskStates)).toEqual(beforeStates);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each([
  {
    provider: "github",
    repoUrl: "https://github.com/acme/widget",
    prUrl: "https://github.com/Acme/Widget/pull/1",
  },
  {
    provider: "gitlab",
    repoUrl: "https://gitlab.example.com/acme/tools/widget",
    prUrl: "https://gitlab.example.com/Acme/Tools/Widget/-/merge_requests/1",
  },
] as const)(
  "applies a current $provider PR when stored owner and repository path use different casing",
  async ({ provider, repoUrl, prUrl }) => {
    const { db, pglite } = await createTestDatabase();
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 4,
        id: artifactId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "Current PR",
        prNumber: 1,
        prUrl,
        refData: {
          repository: { provider, host: new URL(repoUrl).host, forgeRepoId: "222" },
          providerId: "1",
          headSha: "a".repeat(40),
          headBranch: "feature/a",
          merge_conflict: "true",
        },
      });
      await db
        .update(projects)
        .set({ repoUrl, forgeRepoId: "222", gitProvider: provider })
        .where(eq(projects.id, s.projectId));
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project?.repoUrl || !project.gitProvider) throw new Error("repository missing");
      vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
        id: "1",
        number: 1,
        state: "closed",
        closedAt: new Date().toISOString(),
        webUrl: prUrl,
        headSha: "b".repeat(40),
        headBranch: "feature/b",
        targetBranch: "main",
        mergeable: null,
        mergedAt: null,
        mergeCommitSha: null,
      });
      await ingestAndDrainForgeFacts(db, {
        project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
        route: "project",
        event: provider === "github" ? "pull_request" : "Merge Request Hook",
        payload:
          provider === "github"
            ? { action: "closed", pull_request: { number: 1 } }
            : { object_attributes: { iid: 1, action: "close", state: "closed" } },
        deliveryId: "case-variant-repository",
        payloadHash: "b".repeat(64),
      });
      expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(state?.phase).toBe("closed");
      const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      expect(artifact?.refData).toMatchObject({ headSha: "b".repeat(40), merge_conflict: "false" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("rechecks the persisted PR repository URL after locking the artifact", async () => {
  const { db, pglite } = await createTestDatabase();
  const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
  const { providerEventReceipts, prReconciles } = await import("@/server/db/schema");
  const mismatch = vi.spyOn(console, "warn");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const project = await seedConflictedPr(db, s, 7);
    const [before] = await db.select().from(artifacts);
    if (!before) throw new Error("artifact missing");
    const beforeStates = await db.select().from(taskStates);
    vi.mocked(stubProvider.getPullRequestStatus).mockImplementation(async () => {
      await db
        .update(artifacts)
        .set({ prUrl: "https://github.com/o/other/pull/7" })
        .where(eq(artifacts.id, before.id));
      return {
        id: "10",
        number: 7,
        state: "closed",
        closedAt: new Date().toISOString(),
        webUrl: "https://github.com/o/r/pull/7",
        headSha: "b".repeat(40),
        headBranch: "feature/current",
        targetBranch: "main",
        mergeable: true,
        mergedAt: null,
        mergeCommitSha: null,
      };
    });
    await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 7 }));
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    expect(await db.select().from(artifacts)).toEqual([
      { ...before, prUrl: "https://github.com/o/other/pull/7" },
    ]);
    expect(await db.select().from(taskStates)).toEqual(beforeStates);
    expect(await db.select().from(providerEventReceipts)).toEqual([]);
    expect((await db.select().from(prReconciles))[0]?.reconciledGeneration).toBe(0);
    expect(mismatch).toHaveBeenCalledWith(
      "[pr-reconcile] provider_identity_mismatch",
      expect.objectContaining({ providerPullRequestId: "10" }),
    );
  } finally {
    mismatch.mockRestore();
    await destroyTestDatabase(pglite);
  }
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

it.each([
  ["github", "reopened"],
  ["github", "closed"],
  ["gitlab", "reopen"],
  ["gitlab", "close"],
] as const)("retains the newest close before an older %s %s delivery", async (provider, action) => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  const { providerEventReceipts } = await import("@/server/db/schema");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const repoUrl = `https://${provider}.com/o/r`;
    await db
      .update(projects)
      .set({ gitProvider: provider, repoUrl })
      .where(eq(projects.id, s.projectId));
    const project = await seedConflictedPr(db, s, 395);
    if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
    const headSha = "a".repeat(40);
    const newest = new Date(Date.now() + 3000).toISOString();
    const older = new Date(Date.now() + 1000).toISOString();
    await db
      .update(artifacts)
      .set({
        refData: {
          repository: fixtureRepository(project),
          providerId: "10",
          headSha,
          headBranch: "feature/live",
        },
      })
      .where(eq(artifacts.prNumber, 395));
    vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
      id: "10",
      number: 395,
      state: "closed",
      webUrl: `${repoUrl}/${provider === "github" ? "pull" : "-/merge_requests"}/395`,
      headSha,
      headBranch: "feature/live",
      targetBranch: "main",
      mergeable: null,
      mergedAt: null,
      mergeCommitSha: null,
    });
    const deliveries: [string, string][] = [
      [provider === "github" ? "closed" : "close", newest],
      [action, older],
    ];
    for (const [index, [transition, stamp]] of deliveries.entries()) {
      const closing = transition === "close" || transition === "closed";
      await ingestAndDrainForgeFacts(db, {
        project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
        route: "project",
        event: provider === "github" ? "pull_request" : "Merge Request Hook",
        deliveryId: `reordered-${String(index)}`,
        payloadHash: "f".repeat(64),
        payload:
          provider === "github"
            ? {
                action: transition,
                pull_request: { number: 395, closed_at: closing ? stamp : null, updated_at: stamp },
              }
            : {
                object_attributes: {
                  iid: 395,
                  action: transition,
                  state: closing ? "closed" : "opened",
                  updated_at: stamp,
                },
              },
      });
    }
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    const receipts = await db.select().from(providerEventReceipts);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.eventPayload.occurredAt).toBe(newest);
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    expect(state?.phase).toBe("closed");
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps merged timestamp evidence separate from a newer unmerged close", async () => {
  const { db, pglite } = await createTestDatabase();
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  const { providerEventReceipts } = await import("@/server/db/schema");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const project = await seedConflictedPr(db, s, 395);
    if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
    const headSha = "a".repeat(40);
    const mergedAt = new Date(Date.now() + 1000).toISOString();
    const closedAt = new Date(Date.now() + 3000).toISOString();
    await db
      .update(artifacts)
      .set({
        refData: {
          repository: fixtureRepository(project),
          providerId: "10",
          headSha,
          headBranch: "feature/live",
        },
      })
      .where(eq(artifacts.prNumber, 395));
    vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
      id: "10",
      number: 395,
      state: "merged",
      webUrl: "https://github.com/o/r/pull/395",
      headSha,
      headBranch: "feature/live",
      targetBranch: "main",
      mergeable: null,
      mergedAt: null,
      mergeCommitSha: null,
    });
    for (const [index, merged] of [true, false].entries()) {
      await ingestAndDrainForgeFacts(db, {
        project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
        route: "project",
        event: "pull_request",
        deliveryId: `state-${String(index)}`,
        payloadHash: "f".repeat(64),
        payload: {
          action: "closed",
          pull_request: { number: 395, merged, closed_at: merged ? mergedAt : closedAt },
        },
      });
    }
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    const receipts = await db.select().from(providerEventReceipts);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.eventPayload.occurredAt).toBe(mergedAt);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("coverage-bound terminal repository identity", () => {
  it.each([false, true])(
    "settles immutable merge ownership with null project metadata, displaced=%s",
    async (displaced) => {
      const { db, pglite } = await createTestDatabase();
      const { accountIntegrations, codeOwnershipRecords, providerEventReceipts } =
        await import("@/server/db/schema");
      const { freezeProviderTerminalRepository, ingestInTransaction, providerStatusTerminalInput } =
        await import("@/server/engine/results/provider-terminal");
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        await db.insert(accountIntegrations).values({
          id: "terminal-app",
          accountId: s.accountId,
          provider: "github_app",
          externalId: "4242",
          displayName: "Acme",
          accessMode: "all_projects",
          config: {
            targetLogin: "Acme",
            targetType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            boundByUserId: null,
            coverageSyncedAt: new Date().toISOString(),
          },
          coverage: [{ repoId: "7", fullName: "o/r", key: "o/r" }],
        });
        const repository = await db.transaction((tx) =>
          freezeProviderTerminalRepository(tx, s.projectId),
        );
        const input = providerStatusTerminalInput({
          repository,
          projectId: s.projectId,
          provider: "github",
          commandRowId: "covered-terminal",
          taskId: s.taskId,
          providerPullRequestId: "10",
          number: 395,
          headBranch: "feature/covered",
          terminalHeadSha: "a".repeat(40),
          mergeCommitSha: "b".repeat(40),
          occurredAt: new Date(),
          state: "merged",
        });
        if (displaced) {
          await db
            .update(accountIntegrations)
            .set({ coverage: [{ repoId: "8", fullName: "o/r", key: "o/r" }] })
            .where(eq(accountIntegrations.id, "terminal-app"));
          await expect(db.transaction((tx) => ingestInTransaction(tx, input))).rejects.toThrow(
            "repository changed",
          );
          expect(await db.select().from(codeOwnershipRecords)).toEqual([]);
          expect(await db.select().from(providerEventReceipts)).toEqual([]);
        } else {
          await db.transaction((tx) => ingestInTransaction(tx, input));
          expect(repository).toEqual({ host: "github.com", forgeRepoId: "7" });
          expect(await db.select().from(codeOwnershipRecords)).toMatchObject([
            {
              taskId: s.taskId,
              host: "github.com",
              forgeRepoId: "7",
              kind: "merge",
              commitSha: "b".repeat(40),
            },
          ]);
          expect(await db.select().from(providerEventReceipts)).toHaveLength(1);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

it.each([
  { initial: "checking", late: "checking" },
  { initial: "checking", late: "conflict" },
  { initial: "mergeable", late: "checking" },
  { initial: "mergeable", late: "conflict" },
] as const)(
  "discards late $late reconciliation after a clean observation from $initial",
  async ({ initial, late }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
      const { applyMergeabilityStatus } = await import("../helpers/forge-state");
      const { mergeabilityEpisode } = await import("@/server/engine/mergeability-state");
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await seedConflictedPr(db, s, 395);
      await handleMergeabilityChecking(project, { prNumber: 395, targetBranch: "main" });
      const current = async () => {
        const [row] = await db.select().from(artifacts).where(eq(artifacts.prNumber, 395));
        if (!row) throw new Error("missing artifact");
        return row;
      };
      const payload = {
        prNumber: 395,
        targetBranch: "main",
        headSha: "a".repeat(40),
        evidence: "provider" as const,
      };
      await applyMergeabilityStatus(db, project, await current(), initial, {
        ...payload,
        mergeabilityState: initial === "checking" ? "checking" : "settled",
      });
      const sampled = await current();
      const status: PullRequestStatus = {
        id: "10",
        number: 395,
        state: "open",
        webUrl: "https://github.com/o/r/pull/395",
        headSha: "a".repeat(40),
        headBranch: "feature/recheck",
        targetBranch: "main",
        mergeable: false,
        mergeabilityState: "settled",
        mergedAt: null,
        mergeCommitSha: null,
      };
      await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
      vi.mocked(stubProvider.getPullRequestStatus).mockImplementationOnce(async () => {
        // The overlapping clean observation commits before this sampled response returns.
        await applyMergeabilityStatus(db, project, await current(), "mergeable", {
          ...payload,
          mergeabilityState: "settled",
        });
        return late === "checking"
          ? { ...status, mergeable: null, mergeabilityState: "checking" }
          : status;
      });
      expect((await drainDueJob(db, "pr-reconcile", undefined, { maxBatches: 1 })).errors).toEqual(
        [],
      );
      const after = await current();
      expect.soft(after.refData.merge_conflict).toBe("false");
      expect.soft(after.mergeabilityNextCheckAt).toBeNull();
      expect.soft(mergeabilityEpisode(after.refData)?.checkingObserved).toBe(false);
      expect.soft(mergeabilityEpisode(after.refData)?.probeId).toBeUndefined();
      expect
        .soft(mergeabilityEpisode(after.refData)?.generation)
        .not.toBe(mergeabilityEpisode(sampled.refData)?.generation);
      // The discarded read rearms reconciliation; cached false requires fresh Git evidence.
      vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue(status);
      expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
      expect(stubProvider.getPullRequestStatus).toHaveBeenCalledTimes(2);
      expect(
        await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
      ).toHaveLength(0);
      const verifying = mergeabilityEpisode((await current()).refData);
      expect(verifying?.checkingObserved).toBe(false);
      expect(verifying?.probeId).toBeTypeOf("string");
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it.each([
  { evidence: "provider", late: "checking" },
  { evidence: "provider", late: "mergeable" },
  { evidence: "git", late: "checking" },
  { evidence: "git", late: "mergeable" },
  { evidence: "refusal", late: "checking" },
  { evidence: "refusal", late: "mergeable" },
] as const)(
  "delivers $evidence-confirmed conflict despite an older $late reconciliation",
  async ({ evidence, late }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
      const { applyMergeabilityStatus, applyMergeabilityStatusInTransaction } =
        await import("../helpers/forge-state");
      const { mergeabilityEpisode } = await import("@/server/engine/mergeability-state");
      const { taskEffects, pendingAgentInputs } = await import("@/server/db/schema");
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      const s = await scaffoldTask(db, { withWorker: false });
      const project = await seedConflictedPr(db, s, 395);
      await handleMergeabilityChecking(project, { prNumber: 395, targetBranch: "main" });
      const current = async () => {
        const [row] = await db.select().from(artifacts).where(eq(artifacts.prNumber, 395));
        if (!row) throw new Error("missing artifact");
        return row;
      };
      const payload = { prNumber: 395, targetBranch: "main", headSha: "a".repeat(40) };
      if (evidence === "provider") {
        await applyMergeabilityStatus(db, project, await current(), "checking", {
          ...payload,
          evidence,
          mergeabilityState: "checking",
        });
      }
      const sampled = await current();
      await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
      let noticeIds: string[] = [];
      vi.mocked(stubProvider.getPullRequestStatus).mockImplementationOnce(async () => {
        // Confirm and arm the notice while the older GET is in flight.
        const settled = await db.transaction((tx) =>
          applyMergeabilityStatusInTransaction(tx, project, sampled, "conflict", {
            ...payload,
            evidence,
            mergeabilityState: "settled",
          }),
        );
        noticeIds = settled.effectIds;
        return {
          id: "10",
          number: 395,
          state: "open",
          webUrl: "https://github.com/o/r/pull/395",
          headSha: "a".repeat(40),
          headBranch: "feature/recheck",
          targetBranch: "main",
          mergeable: late === "checking" ? null : true,
          mergeabilityState: late === "checking" ? "checking" : "settled",
          mergedAt: null,
          mergeCommitSha: null,
        };
      });
      expect((await drainDueJob(db, "pr-reconcile", undefined, { maxBatches: 1 })).errors).toEqual(
        [],
      );
      const after = await current();
      expect.soft(after.refData.merge_conflict).toBe("true");
      expect.soft(after.mergeabilityNextCheckAt).toBeNull();
      expect
        .soft(mergeabilityEpisode(after.refData)?.generation)
        .not.toBe(mergeabilityEpisode(sampled.refData)?.generation);
      expect(noticeIds).toHaveLength(1);
      const noticeId = noticeIds[0];
      if (!noticeId) throw new Error("missing conflict notice");
      await runEffectSweep(db, { effectIds: noticeIds });
      const [notice] = await db.select().from(taskEffects).where(eq(taskEffects.id, noticeId));
      expect(notice?.state).toBe("succeeded");
      const inputs = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(inputs).toHaveLength(1);
      const conflicts = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "WebhookMergeConflict"));
      expect(conflicts).toHaveLength(1);
      expect(inputs[0]?.notificationId).toBe(`merge-conflict:${conflicts[0]?.id}`);
      const instructions = await db
        .select()
        .from(events)
        .where(eq(events.eventType, "SystemInput"));
      expect(instructions).toHaveLength(1);
      expect(instructions[0]?.payload).toMatchObject({ pendingInputId: inputs[0]?.id });
      await runEffectSweep(db, { effectIds: noticeIds });
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("does not confirm an older false GET with a checking witness recorded while it was in flight", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
    const { applyMergeabilityStatusInTransaction } = await import("../helpers/forge-state");
    const { mergeabilityEpisode } = await import("@/server/engine/mergeability-state");
    const { taskEffects } = await import("@/server/db/schema");
    const s = await scaffoldTask(db, { withWorker: false });
    const project = await seedConflictedPr(db, s, 395);
    await handleMergeabilityChecking(project, { prNumber: 395, targetBranch: "main" });
    const [sampled] = await db.select().from(artifacts).where(eq(artifacts.prNumber, 395));
    if (!sampled) throw new Error("missing artifact");
    expect(mergeabilityEpisode(sampled.refData)?.checkingObserved).toBe(false);
    await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
    vi.mocked(stubProvider.getPullRequestStatus).mockImplementationOnce(async () => {
      // This GET sampled cached false before a faster GET observed recomputation.
      await db.transaction((tx) =>
        applyMergeabilityStatusInTransaction(tx, project, sampled, "checking", {
          prNumber: 395,
          targetBranch: "main",
          headSha: "a".repeat(40),
          evidence: "provider",
          mergeabilityState: "checking",
        }),
      );
      return {
        id: "10",
        number: 395,
        state: "open",
        webUrl: "https://github.com/o/r/pull/395",
        headSha: "a".repeat(40),
        headBranch: "feature/recheck",
        targetBranch: "main",
        mergeable: false,
        mergeabilityState: "settled",
        mergedAt: null,
        mergeCommitSha: null,
      };
    });
    expect((await drainDueJob(db, "pr-reconcile", undefined, { maxBatches: 1 })).errors).toEqual(
      [],
    );
    const [after] = await db.select().from(artifacts).where(eq(artifacts.prNumber, 395));
    expect.soft(after?.refData.merge_conflict).not.toBe("true");
    expect
      .soft(await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")))
      .toHaveLength(0);
    expect
      .soft(
        await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "webhook_merge_conflict_notice")),
      )
      .toHaveLength(0);
    expect(mergeabilityEpisode(after?.refData ?? {})?.checkingObserved).toBe(true);
    expect(mergeabilityEpisode(after?.refData ?? {})?.probeId).toBeTypeOf("string");
    // A later GET starts with the witness and may confirm without waiting for Git.
    await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 395 }));
    vi.mocked(stubProvider.getPullRequestStatus).mockResolvedValue({
      id: "10",
      number: 395,
      state: "open",
      webUrl: "https://github.com/o/r/pull/395",
      headSha: "a".repeat(40),
      headBranch: "feature/recheck",
      targetBranch: "main",
      mergeable: false,
      mergeabilityState: "settled",
      mergedAt: null,
      mergeCommitSha: null,
    });
    expect((await drainDueJob(db, "pr-reconcile")).errors).toEqual([]);
    expect(
      await db.select().from(events).where(eq(events.eventType, "WebhookMergeConflict")),
    ).toHaveLength(1);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
