import { projectRepoSelection } from "@/server/engine/repo";
/**
 * Webhook handlers that key off a coordinator-owned `branch-pushed` artifact.
 *
 * Publication pushes the frozen head itself, so the artifact it records is the
 * only trace of that push. Both handlers here read it: one to resolve a
 * push-triggered pipeline back to the task's PR, one to decide whether the
 * coordinator has pushed since it was last told about a conflict.
 */
import { artifacts, events, projects } from "@/server/db/schema";
import type { GitProvider, OpenMergeRequest } from "@/server/git/provider-types";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

const stubProvider: Partial<GitProvider> & {
  listOpenMergeRequests: (input: { targetBranch: string }) => Promise<OpenMergeRequest[]>;
} = {
  listOpenMergeRequests: vi.fn(() => Promise.resolve([] as OpenMergeRequest[])),
};

vi.mock("@/server/git/provider", () => ({
  prepareForgeRuntimeProvider: vi.fn(),
  createGitProviderForProject: vi.fn(() => stubProvider),
}));

import { recordBranchPushArtifact } from "@/server/engine/push";
import { handleCheckStarted, handleMergeConflictEvent } from "../helpers/forge-state";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(stubProvider.listOpenMergeRequests).mockReset();
  vi.mocked(stubProvider.listOpenMergeRequests).mockResolvedValue([]);
});

const BRANCH = "unc/publication-push";

async function projectRow(db: TestDb, projectId: string) {
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, projectId));
  const [row] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) throw new Error("project missing");
  return row;
}

/** The push publication performs, recorded exactly as publication records it. */
async function recordPublicationPush(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  sha: string,
) {
  await recordBranchPushArtifact(db, {
    taskId: s.taskId,
    project: await projectRow(db, s.projectId),
    repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
    agentId: s.coordinator.id,
    branch: BRANCH,
    headSha: sha,
    repositoryHeadAdvance: false,
  });
}

async function seedPr(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>, prNumber: number) {
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  const id = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: `PR ${String(prNumber)}`,
    refData: {
      headBranch: BRANCH,
      headSha: "c".repeat(40),
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
    },
    prNumber,
    prUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
  });
  return id;
}

describe("webhooks against a publication push", () => {
  it("resolves a push-triggered pipeline to the task through the recorded push", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const prArtifactId = await seedPr(db, s, 812);
      await recordPublicationPush(db, s, "c".repeat(40));

      await handleCheckStarted(await projectRow(db, s.projectId), {
        branchRef: BRANCH,
        running: ["build"],
        headSha: "c".repeat(40),
      });

      const [pr] = await db.select().from(artifacts).where(eq(artifacts.id, prArtifactId));
      expect(pr?.refData).toMatchObject({ ci_build: "running" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a second conflict once publication has pushed since the first", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await seedPr(db, s, 813);
      const project = await projectRow(db, s.projectId);
      const conflict = { evidence: "git" as const, prNumber: 813, targetBranch: "main" };

      await handleMergeConflictEvent(project, conflict);
      expect(await conflictEvents(db, s.taskId)).toHaveLength(1);

      // Nothing pushed in between, so the coordinator has already been told.
      await handleMergeConflictEvent(project, conflict);
      expect(await conflictEvents(db, s.taskId)).toHaveLength(1);

      await recordPublicationPush(db, s, "c".repeat(40));
      await handleMergeConflictEvent(project, conflict);
      expect(await conflictEvents(db, s.taskId)).toHaveLength(1);
      await recordPublicationPush(db, s, "d".repeat(40));
      const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      if (!artifact) throw new Error("PR missing");
      const { updateWebhookArtifactInTransaction } = await import("../helpers/forge-state");
      await db.transaction((tx) =>
        updateWebhookArtifactInTransaction(tx, artifact, "publication", (data) => ({
          ...data,
          headSha: "d".repeat(40),
        })),
      );
      await handleMergeConflictEvent(project, conflict);
      expect(await conflictEvents(db, s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

function conflictEvents(db: TestDb, taskId: string) {
  return db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "WebhookMergeConflict")));
}
