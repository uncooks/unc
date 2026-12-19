import {
  artifacts,
  events,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  pendingAgentInputs,
  projects,
  prReconciles,
  tasks,
} from "@/server/db/schema";
import { projectRepoSelection, requireRepo, type RepoProject } from "@/server/engine/repo";
import type { ResolvedGitCredential } from "@/server/git/credentials";
import { resolveGitCredential } from "@/server/git/credentials";
import type { PullRequestStatus } from "@/server/git/provider-types";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { and, eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { drainDueJob } from "../helpers/drain-due-job";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { forgeGithubComment, ingestAndDrainForgeFacts } from "../helpers/forge-routing";

import { createGitProviderForProject } from "@/server/git/provider";

const stubProvider = {
  getCollaboratorPermission:
    vi.fn<() => Promise<{ permission: "admin" | "write" | "read" | "none"; userId: string }>>(),
  getMemberAccessLevel: vi.fn<() => Promise<{ accessLevel: number }>>(),

  getPullRequestStatus: vi.fn<(ref: { number: number }) => Promise<PullRequestStatus>>(),
};
vi.mock("@/server/git/provider", async (original) => ({
  ...(await original<typeof import("@/server/git/provider")>()),
  createForgeRuntimeProvider: () => stubProvider,
  prepareForgeRuntimeProvider: () => Promise.resolve(stubProvider),
  createGitProviderForProject: vi.fn(
    async (
      db: AppDbOrTx,
      opts: {
        projectId: string;
        onCredentialUsed?: (
          op: { type: "getCollaboratorPermission" },
          credential: ResolvedGitCredential,
        ) => void;
      },
    ) => {
      if (opts.onCredentialUsed)
        opts.onCredentialUsed(
          { type: "getCollaboratorPermission" },
          await resolveGitCredential(db, {
            projectId: opts.projectId,
            actor: null,
            op: "provider_read",
            operation: "getCollaboratorPermission",
          }),
        );
      return stubProvider;
    },
  ),
}));

function status(mergeable: boolean | null): PullRequestStatus {
  return {
    id: "173",
    number: 173,
    state: "open",
    webUrl: "https://github.com/o/r/pull/173",
    mergeable,
    mergeabilityState: mergeable === null ? "checking" : "settled",
    headBranch: "feature",
    headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    mergeCommitSha: null,
    targetBranch: "main",
    mergedAt: null,
  };
}

beforeEach(() => {
  process.env.VITEST = "true";
  stubProvider.getCollaboratorPermission
    .mockReset()
    .mockResolvedValue({ permission: "write", userId: "77" });
  stubProvider.getMemberAccessLevel.mockReset().mockResolvedValue({ accessLevel: 30 });
  vi.mocked(createGitProviderForProject).mockClear();
  stubProvider.getPullRequestStatus.mockReset();
  stubProvider.getPullRequestStatus.mockResolvedValue(status(null));
});

async function seedPr(db: TestDb, opts: { terminal?: boolean; conflicted?: boolean } = {}) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    taskStatus: opts.terminal ? "completed" : "running",
  });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  const artifactId = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id: artifactId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "MR 173",
    refData: {
      providerId: "173",
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      headSha: "a".repeat(40),
      headBranch: "feature",
      ...(opts.conflicted
        ? { merge_conflict: "true", merge_conflict_err: "Conflict with 'main'" }
        : {}),
    },
    prNumber: 173,
    prUrl: "https://github.com/o/r/pull/173",
  });
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (!project) throw new Error("project not found");
  return { ...s, project, artifactId };
}

async function ingestPush(db: TestDb, project: RepoProject, branch: string) {
  const deliveryId = ulid();
  const payload = {
    ref: `refs/heads/${branch}`,
    after: createHash("sha256").update(deliveryId).digest("hex").slice(0, 40),
  };
  expect(
    await ingestAndDrainForgeFacts(db, {
      project: { ...project, ...requireRepo(project) },
      route: "project",
      event: "push",
      payload,
      deliveryId,
      payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    }),
  ).toMatchObject({ outcome: "done" });
  // Provider reads belong to the durable job after the receipt commits.
  expect(stubProvider.getPullRequestStatus).not.toHaveBeenCalled();
  const scheduled = await db.select().from(artifacts);
  const deadlines = scheduled.flatMap((row) => row.mergeabilityNextCheckAt ?? []);
  if (!deadlines.length) return { claimed: 0, failed: 0 };
  return drainDueJob(db, "pr-mergeability-recheck", new Date(Math.max(...deadlines.map(Number))));
}

async function conflictEvents(db: TestDb, taskId: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "WebhookMergeConflict")));
}

describe("push ingress sibling MR mergeability recheck", () => {
  it("emits WebhookMergeConflict when the durable recheck reports a conflict", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      stubProvider.getPullRequestStatus
        .mockResolvedValueOnce(status(null))
        .mockResolvedValue(status(false));
      expect(await ingestPush(db, s.project, "main")).toMatchObject({ claimed: 1, failed: 0 });
      const [pending] = await db.select().from(artifacts).where(eq(artifacts.id, s.artifactId));
      if (!pending?.mergeabilityNextCheckAt) throw new Error("checking round missing");
      await drainDueJob(db, "pr-mergeability-recheck", pending.mergeabilityNextCheckAt);
      expect(await conflictEvents(db, s.taskId)).toHaveLength(1);
      expect(stubProvider.getPullRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({ number: 173 }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the conflict marker when the MR is mergeable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db, { conflicted: true });
      stubProvider.getPullRequestStatus.mockResolvedValue(status(true));
      await ingestPush(db, s.project, "main");
      const [updated] = await db.select().from(artifacts).where(eq(artifacts.id, s.artifactId));
      expect(updated?.refData.merge_conflict).toBe("false");
      expect(updated?.refData).not.toHaveProperty("merge_conflict_err");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps checking without a conflict event while the provider is undecided", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      await ingestPush(db, s.project, "main");
      expect(await conflictEvents(db, s.taskId)).toHaveLength(0);
      const [updated] = await db.select().from(artifacts).where(eq(artifacts.id, s.artifactId));
      expect(updated?.refData.merge_conflict).toBe("checking");
      expect(updated?.mergeabilityNextCheckAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits ingress despite provider failure and keeps retry demand", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      stubProvider.getPullRequestStatus.mockRejectedValue(new Error("gitlab down"));
      expect(await ingestPush(db, s.project, "main")).toMatchObject({ claimed: 1 });
      expect(await conflictEvents(db, s.taskId)).toHaveLength(0);
      const [updated] = await db.select().from(artifacts).where(eq(artifacts.id, s.artifactId));
      expect(updated?.mergeabilityNextCheckAt).toBeInstanceOf(Date);
      expect(updated?.mergeabilityRetryAttempts).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not recheck unrelated branches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      expect(await ingestPush(db, s.project, "feature-branch")).toMatchObject({ claimed: 0 });
      expect(stubProvider.getPullRequestStatus).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks an active task's custom base branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      await db.update(tasks).set({ baseBranch: "feature-base" }).where(eq(tasks.id, s.taskId));
      expect(await ingestPush(db, s.project, "feature-base")).toMatchObject({ claimed: 1 });
      expect(stubProvider.getPullRequestStatus).toHaveBeenCalledWith(
        expect.objectContaining({ number: 173 }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not recheck a terminal task's custom base branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db, { terminal: true });
      await db.update(tasks).set({ baseBranch: "feature-base" }).where(eq(tasks.id, s.taskId));
      expect(await ingestPush(db, s.project, "feature-base")).toMatchObject({ claimed: 0 });
      expect(stubProvider.getPullRequestStatus).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("routing ingress review comment boundary", () => {
  it("arms PR reconcile while admitting the comment through the inbox", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await seedPr(db);
      const payload = forgeGithubComment();
      payload.repository = { id: 123, full_name: "o/r", html_url: "https://github.com/o/r" };
      payload.pull_request = { number: 173 };
      await db.update(projects).set({ forgeRepoId: "123" }).where(eq(projects.id, s.projectId));
      const result = await ingestAndDrainForgeFacts(db, {
        project: { ...s.project, ...requireRepo(s.project), forgeRepoId: "123" },
        route: "project",
        event: "pull_request_review_comment",
        payload,
        deliveryId: "review-routing",
        payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      });
      expect(result.outcome).toBe("done");
      expect(await db.select().from(prReconciles)).toMatchObject([
        { projectId: s.projectId, generation: 1 },
      ]);
      const inbox = await db.select().from(integrationInbox);
      expect(inbox.filter((row) => row.eventClass === "fresh")).toMatchObject([
        { provider: "github", eventType: "github.comment.created" },
      ]);
      expect(inbox.filter((row) => row.eventClass === "provider_state_fact")).toEqual([]);
      const facts = await db
        .select()
        .from(integrationReceipts)
        .where(eq(integrationReceipts.eventClass, "provider_state_fact"));
      expect(facts).toMatchObject([
        {
          accountId: s.accountId,
          provider: "github",
          connectionKey: `pat:${s.projectId}`,
          occurrenceId: expect.stringContaining('"core:pull_request_review_comment"') as string,
          decision: "action",
          reason: "state_fact_recorded",
        },
      ]);
      expect(await db.select().from(integrationInboxDeliveries)).toMatchObject([
        {
          inboxId: must(
            inbox.find((row) => row.eventClass === "fresh"),
            "comment inbox",
          ).id,
        },
      ]);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
