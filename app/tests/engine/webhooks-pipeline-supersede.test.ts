import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { deriveCiState } from "@/lib/ci-status";
import { artifacts } from "@/server/db/schema";
import { gitLabPipelineSettlement, type GitLabBuildStatus } from "@/server/git/ci-settlement";
import {
  handleCheckClearedInTransaction,
  handleCheckStartedInTransaction,
  handleCheckCompletedInTransaction,
} from "@/server/integrations/forge/artifact-state";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

const head = "a".repeat(40);
const repoUrl = "https://gitlab.test/o/r";
const repository = { provider: "gitlab" as const, host: "gitlab.test", forgeRepoId: "123" };
const prNumber = 55;

async function fixture(db: TestDb) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    repository: { repoUrl, forgeRepoId: "123", defaultBranch: "main" },
  });
  const a = ulid();
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, s.taskId)),
    id: a,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "Test MR",
    refData: {
      repository,
      providerId: "625",
      headSha: head,
      headBranch: "feature",
      providerTargetBranch: "main",
    },
    prNumber,
    prUrl: `${repoUrl}/-/merge_requests/${prNumber}`,
  });
  const source = { ...repository, repoUrl };
  const artifact = async () => {
    const [row] = await db.select().from(artifacts).where(eq(artifacts.id, a));
    if (!row) throw new Error("Missing MR artifact");
    return row;
  };
  return {
    ...s,
    async read() {
      return (await artifact()).refData;
    },
    async pipeline(id: number, status: string, builds: GitLabBuildStatus[], sha = head) {
      const exactArtifact = await artifact();
      const target = { exactArtifact, source };
      const settle = gitLabPipelineSettlement(status, builds, id);
      if (!settle) throw new Error("Missing GitLab settlement");
      const payload = { prNumber, headSha: sha, ...settle };
      return db.transaction((tx) =>
        settle.kind === "running"
          ? handleCheckStartedInTransaction(tx, target, { ...payload, ...settle })
          : settle.kind === "cleared"
            ? handleCheckClearedInTransaction(tx, target, { ...payload, ...settle })
            : handleCheckCompletedInTransaction(tx, target, { ...payload, ...settle }),
      );
    },
  };
}

describe("CI projection for an exact GitLab request", () => {
  it("keeps running gates separate from finished and queued job progress", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await f.pipeline(900, "running", [
        { id: 1, name: "lint", status: "success", finished_at: "2026-10-18 08:00:30 UTC" },
        { id: 2, name: "test", status: "running" },
        { id: 3, name: "e2e", status: "pending" },
      ]);
      const ref = await f.read();
      expect(ref).not.toHaveProperty("ci_lint");
      expect(ref).toMatchObject({
        ci_test: "running",
        ci_e2e: "running",
        ciRun: {
          pipelineId: 900,
          jobs: {
            lint: { status: "success", finishedAt: "2026-10-18T08:00:30Z" },
            test: { status: "running" },
            e2e: { status: "queued" },
          },
        },
      });
      expect(deriveCiState(ref).hasFailure).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retires the outgoing same-head pipeline and ignores older or other-head settles", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await f.pipeline(10, "running", [
        { id: 101, name: "lint", status: "running" },
        { id: 102, name: "branch-only", status: "pending" },
      ]);
      await f.pipeline(11, "running", [{ id: 110, name: "lint", status: "running" }]);
      const current = await f.read();
      expect(current).not.toHaveProperty("ci_branch_only");
      expect(current.ciRun).toEqual({
        pipelineId: 11,
        jobs: { lint: { id: 110, name: "lint", status: "running" } },
      });
      await f.pipeline(10, "failed", [{ id: 101, name: "lint", status: "failed" }]);
      await f.pipeline(
        12,
        "canceled",
        [{ id: 120, name: "lint", status: "canceled" }],
        "b".repeat(40),
      );
      expect(await f.read()).toEqual(current);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancellation holds the exact cleared job; a new attempt can requeue the pipeline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await f.pipeline(900, "running", [
        { id: 11, name: "test", status: "running" },
        { id: 12, name: "deploy", status: "created" },
      ]);
      await f.pipeline(900, "canceled", [
        { id: 11, name: "test", status: "canceled" },
        { id: 12, name: "deploy", status: "skipped" },
      ]);
      const canceled = await f.read();
      expect(canceled).not.toHaveProperty("ci_test");
      expect(canceled.ciFinalJobs).toEqual({ "900/test": 11 });
      expect(canceled.ciClearedJobs).toEqual({ "900/test": 11, "900/deploy": 12 });
      await f.pipeline(900, "running", [
        { id: 13, name: "test", status: "pending" },
        { id: 12, name: "deploy", status: "created" },
      ]);
      const retried = await f.read();
      expect(retried.ciRun).toEqual({
        pipelineId: 900,
        jobs: {
          test: { id: 13, name: "test", status: "queued" },
          deploy: { id: 12, name: "deploy", status: "queued" },
        },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("CI completion retry identity", () => {
  it.each(["failed", "canceled"])("keys GitLab %s by the sorted job ids", async (status) => {
    const { normalizeProjectWebhook } = await import("@/server/git/project-webhook-dispatch");
    const normalize = (jobIds: number[]) =>
      normalizeProjectWebhook({
        provider: "gitlab",
        event: "Pipeline Hook",
        payload: {
          object_attributes: { id: 46, status },
          builds: jobIds.map((id) => ({ id, name: String(id), status })),
        },
      }).eventKey;
    expect(normalize([100, 200])).toBe(normalize([200, 100]));
    expect(normalize([100, 200])).not.toBe(normalize([101, 200]));
  });

  it.each(["check_run", "workflow_job"])("keys GitHub %s by its id and attempt", async (event) => {
    const { normalizeProjectWebhook } = await import("@/server/git/project-webhook-dispatch");
    const normalize = (id: number, attempt: number) =>
      normalizeProjectWebhook({
        provider: "github",
        event,
        payload: {
          action: "completed",
          [event]: {
            id,
            run_attempt: attempt,
            name: "tests",
            status: "completed",
            conclusion: "failure",
          },
        },
      }).eventKey;
    expect(normalize(100, 1)).toBe(normalize(100, 1));
    expect(normalize(100, 1)).not.toBe(normalize(101, 1));
    expect(normalize(100, 1)).not.toBe(normalize(100, 2));
  });
});
