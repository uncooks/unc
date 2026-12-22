import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
/**
 * Webhook handlers that key off a coordinator-owned `branch-pushed` artifact.
 *
 * Publication pushes the frozen head itself, so the artifact it records is the
 * only trace of that push. Both handlers here read it: one to resolve a
 * push-triggered pipeline back to the task's PR, one to decide whether the
 * coordinator has pushed since it was last told about a conflict.
 */
import { agents, artifacts, events, projects, tasks } from "@/server/db/schema";
import { readTaskRepositoryIdentity } from "@/server/git/task-repository";
import { lockedCiEvidence } from "@/server/integrations/forge/ci-pinned-owners";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

import { recordBranchPushArtifact } from "@/server/engine/push";
import { handleMergeConflictEvent } from "../helpers/forge-state";
import { seedProjectGitToken } from "../helpers/secrets";
import { must } from "../helpers/assert";

const BRANCH = "unc/publication-push";
const REPOSITORY = { repoUrl: "https://github.com/o/r", forgeRepoId: "7" };
const HEAD = "c".repeat(40);

/** The push publication performs, recorded exactly as publication records it. */
async function recordPublicationPush(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  sha: string,
) {
  await recordBranchPushArtifact(db, {
    taskId: s.taskId,
    project: { id: s.projectId },
    repository: { provider: "github", ...REPOSITORY },
    stillOwned: async (tx) => {
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("share");
      const [project] = await tx.select().from(projects).where(eq(projects.id, s.projectId));
      if (!task || !project) return false;
      const pin = await readTaskRepositoryIdentity(tx, task, project);
      return (
        pin.repoUrl === REPOSITORY.repoUrl &&
        pin.verifiedOwner.repositoryId === REPOSITORY.forgeRepoId
      );
    },
    agentId: s.coordinator.id,
    branch: BRANCH,
    headSha: sha,
    repositoryHeadAdvance: false,
  });
}

async function seedPr(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>, prNumber: number) {
  const id = ulid();
  await db.insert(artifacts).values({
    seq: (await allocateProjectArtifactSerial(db, s.taskId)).seq,
    id,
    taskId: s.taskId,
    projectId: s.projectId,
    agentId: s.coordinator.id,
    type: "pr",
    title: `PR ${String(prNumber)}`,
    refData: {
      headBranch: BRANCH,
      headSha: HEAD,
      providerId: String(prNumber),
      providerTargetBranch: "main",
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
      const s = await scaffoldTask(db, { withWorker: false, repository: REPOSITORY });
      await db.update(agents).set({ branchName: BRANCH }).where(eq(agents.id, s.coordinator.id));
      await seedProjectGitToken(db, s);
      const prArtifactId = await seedPr(db, s, 812);
      const evidence = () => db.transaction((tx) => lockedCiEvidence(tx, s.taskId, HEAD));
      const before = must((await evidence())?.owner, "pinned PR CI owner");
      expect(before.branches).toEqual([]);

      await recordPublicationPush(db, s, HEAD);

      const owner = must((await evidence())?.owner, "pinned publication CI owner");
      expect(owner.prs.map((pr) => pr.id)).toEqual([prArtifactId]);
      expect(owner.branches).toMatchObject([
        { taskId: s.taskId, agentId: s.coordinator.id, refData: { branch: BRANCH, sha: HEAD } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a second conflict once publication has pushed since the first", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, repository: REPOSITORY });
      const artifactId = await seedPr(db, s, 813);
      const project = { id: s.projectId };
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
