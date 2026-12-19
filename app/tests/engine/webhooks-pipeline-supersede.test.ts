import { forgeCiHeadStates } from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
/**
 * CI progress and settlements accumulate on their exact head. Live PR reconciliation
 * advances the head and clears obsolete CI keys; a repeated head preserves progress.
 */
import { deriveCiState } from "@/lib/ci-status";
import type { ArtifactRefData } from "@/server/db/json-types";
import { artifacts, events, projects } from "@/server/db/schema";
import {
  gitHubCheckRunSettlement,
  gitHubWorkflowJobProgress,
  gitLabJobUpdate,
  gitLabPipelineSettlement,
} from "@/server/git/ci-settlement";
import {
  handleCheckCleared,
  handleCheckCompleted,
  handleCheckStarted,
  handleGitHubJobProgress,
  handleGitLabJobProgress,
} from "../helpers/forge-state";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

// Surface-only handlers publish a taskChanged signal; stub it out.
vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutation: vi.fn(),
}));

beforeEach(() => {
  process.env.VITEST = "true";
});

/** Seed a PR artifact and return {project, taskId, artifactId}. */
async function seed(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  refData: ArtifactRefData,
) {
  const s = await scaffoldTask(db, { withWorker: false });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
  const prNumber = 55;
  const artifactId = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id: artifactId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "Test PR",
    refData: {
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
      providerId: "55",
      ...refData,
    },
    prNumber,
    prUrl: "https://github.com/o/r/pull/55",
    createdAt: new Date(),
  });
  const project = (
    await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId))
      .limit(1)
  )[0];
  if (!project) throw new Error("project not found");
  return { project, taskId: s.taskId, artifactId, prNumber };
}

async function readRefData(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  artifactId: string,
): Promise<any> {
  const row = (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)).limit(1))[0];
  if (!row) throw new Error("artifact not found");
  return row.refData;
}

/** Drive the production live PR reader rather than a direct head-reset route. */
async function reconcilePrHead(
  project: Parameters<typeof handleCheckStarted>[0],
  input: { prNumber: number; headSha: string },
) {
  const { getDb } = await import("@/server/db/client");
  const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
  const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
  const { prReconciles } = await import("@/server/db/schema");
  const { RuntimeGitProvider } = await import("@/server/git/provider");
  const db = getDb();
  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.prNumber, input.prNumber));
  if (!artifact) throw new Error("missing PR artifact");
  const status = vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus").mockResolvedValue({
    id: typeof artifact.refData.providerId === "string" ? artifact.refData.providerId : "55",
    number: input.prNumber,
    state: "open",
    webUrl: artifact.prUrl ?? "",
    headSha: input.headSha,
    headBranch:
      typeof artifact.refData.headBranch === "string" ? artifact.refData.headBranch : "feature",
    targetBranch: "main",
    mergeable: true,
    mergeCommitSha: null,
    mergedAt: null,
  });
  try {
    await db.transaction((tx) => armPrReconcile(tx, project, input));
    await db.update(prReconciles).set({ dueAt: new Date(0) });
    const job = createPrReconcileJob(db);
    const [row] = await job.claim(db, { limit: 1 });
    if (!row) throw new Error("missing PR demand");
    const outcome = await job.run(row);
    expect(outcome).toMatchObject({ next: null });
    await job.complete(row, outcome);
  } finally {
    status.mockRestore();
  }
}

describe("CI commit-sha supersede guard", () => {
  it("two workflows on the SAME commit both apply (the reported red-dot bug)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Head sha recorded; no CI keys yet (a new commit resets them).
      const { project, artifactId, prNumber } = await seed(db, { headSha: "sha1" });

      // Workflow B (Test Novels E2E — would carry a *higher* check_suite id)
      // completes success first.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["Test Novels E2E"],
        failed: [],
        headSha: "sha1",
      });
      // Workflow A (Lint & Build — *lower* suite id) completes success second.
      // Under the old run-id guard this was dropped as "superseded"; now it
      // applies because it shares the current head sha.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["Lint & Build"],
        failed: [],
        headSha: "sha1",
      });

      // ciCheckKey replaces every non-alphanumeric run char-by-char with "_".
      const refData = await readRefData(db, artifactId);
      expect(refData.ci_test_novels_e2e).toBe("success");
      expect(refData.ci_lint___build).toBe("success");
      expect(deriveCiState(refData).hasFailure).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a check from a superseded (older) commit does NOT overwrite the current head nor emit an event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, taskId, artifactId, prNumber } = await seed(db, {
        headSha: "sha2",
        ci_build: "running",
      });

      // Old commit's completion arrives late — must be dropped.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["build"],
        failed: [],
        headSha: "sha1",
      });

      let refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("running");

      const evRows = await db.select().from(events).where(eq(events.taskId, taskId));
      expect(evRows.filter((e) => e.eventType === "WebhookCheckCompleted")).toHaveLength(0);

      // The current head's completion applies.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["build"],
        failed: [],
        headSha: "sha2",
      });
      refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("success");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a superseded commit's cancel/clear does NOT strip the current head's running key", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha2",
        ci_build: "running",
      });

      await handleCheckCleared(project, { prNumber, cleared: ["build"], headSha: "sha1" });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recording a new head sha resets the previous commit's ci_* keys", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha1",
        ci_build: "failure",
        ci_build_err: "boom",
        headBranch: "feat/x",
      });

      await reconcilePrHead(project, { prNumber, headSha: "sha2" });

      const refData = await readRefData(db, artifactId);
      expect(refData.headSha).toBe("sha2");
      expect(refData).not.toHaveProperty("ci_build");
      expect(refData).not.toHaveProperty("ci_build_err");
      // Non-CI keys are preserved.
      expect(refData.headBranch).toBe("feat/x");
      expect(deriveCiState(refData).hasCiData).toBe(false);

      // The new head's checks now apply and accumulate.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["build"],
        failed: [],
        headSha: "sha2",
      });
      expect((await readRefData(db, artifactId)).ci_build).toBe("success");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recording the SAME head sha is a no-op (keeps ci_* keys)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha1",
        ci_build: "success",
      });

      await reconcilePrHead(project, { prNumber, headSha: "sha1" });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("success");
      expect(refData.headSha).toBe("sha1");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("bootstrap: a check applies when no head sha is recorded yet", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {});

      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["build"],
        failed: [],
        headSha: "sha1",
      });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("success");
      // CI completion records its head when the artifact has no head witness.
      expect(refData.headSha).toBe("sha1");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("legacy caller (no head sha) is ungated and writes no headSha key", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha2",
        ci_build: "running",
      });

      // No headSha on the payload → ungated, applies regardless of stored head.
      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["build"],
        failed: [],
      });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_build).toBe("success");
      expect(refData.headSha).toBe("sha2");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // A repeated provider head retains progress from a pipeline observed first.
  it("head-sha reset for the sha already on the artifact does not strip running CI", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, { headSha: "sha-open" });

      // Pipeline Hook lands first, writing the in-progress keys.
      await handleCheckStarted(project, {
        prNumber,
        running: ["test app", "test runtime"],
        headSha: "sha-open",
      });
      expect((await readRefData(db, artifactId)).ci_test_app).toBe("running");

      // MR Hook for the *same* commit follows. It must not reset anything.
      await reconcilePrHead(project, { prNumber, headSha: "sha-open" });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_test_app).toBe("running");
      expect(refData.ci_test_runtime).toBe("running");
      expect(deriveCiState(refData).hasRunning).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Exact-CAS replay includes the observed refData base as well as the CI payload.
  it("a redelivered CI-start still applies after the base refData shifted underneath it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // The exact production shape: artifact born without `headSha`, as
      // `push.ts` used to create it.
      const { project, artifactId, prNumber } = await seed(db, {
        providerId: "832",
        headBranch: "feature",
      });

      // GitLab fires pending → running for one pipeline. Both carry the same
      // sha and the same job set, so both derive the SAME command id.
      const hook = { prNumber, running: ["build"], headSha: "sha1" } as const;

      await handleCheckStarted(project, hook);
      expect((await readRefData(db, artifactId)).ci_build).toBe("running");

      // The MR Hook lands between them. With no `headSha` on the artifact this
      // reads as a head change, so it strips the key — shifting the base that
      // the first transition recorded as `expected`.
      await reconcilePrHead(project, { prNumber, headSha: "sha1" });
      expect((await readRefData(db, artifactId)).ci_build).toBeUndefined();

      // Second hook of the same pipeline: identical command id, different base.
      // This threw TaskStateReplayConflictError and 500'd the webhook, leaving
      // the PR permanently without CI keys and the sidebar dot absent.
      await handleCheckStarted(project, hook);

      expect((await readRefData(db, artifactId)).ci_build).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("GitLab: all jobs of one pipeline (same sha) record correctly", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, { headSha: "shaG" });

      await handleCheckCompleted(project, {
        prNumber,
        succeeded: ["test", "lint"],
        failed: [],
        headSha: "shaG",
      });

      const refData = await readRefData(db, artifactId);
      expect(refData.ci_test).toBe("success");
      expect(refData.ci_lint).toBe("success");
      expect(deriveCiState(refData).hasFailure).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("CI progress (refData.ciRun)", () => {
  async function checkCompletedEvents(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskId: string,
  ) {
    return (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (row) => row.eventType === "WebhookCheckCompleted",
    );
  }

  it("GitLab: a running pipeline records finished builds and Job Hooks move jobs, gates untouched", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, taskId, artifactId, prNumber } = await seed(db, { headSha: "sha1" });
      const running = gitLabPipelineSettlement(
        "running",
        [
          { id: 1, name: "lint", status: "success", finished_at: "2026-10-18 08:00:30 UTC" },
          { id: 2, name: "test", status: "running", started_at: "2026-10-18 08:00:31 UTC" },
          { id: 3, name: "e2e", status: "pending" },
        ],
        900,
      );
      if (running?.kind !== "running") throw new Error("expected a running settlement");
      await handleCheckStarted(project, {
        prNumber,
        running: running.running,
        progress: running.progress,
        headSha: "sha1",
      });
      let refData = await readRefData(db, artifactId);
      expect(refData).not.toHaveProperty("ci_lint");
      expect(refData.ci_test).toBe("running");
      expect(refData.ci_e2e).toBe("running");
      expect(refData.ciRun.pipelineId).toBe(900);
      expect(refData.ciRun.jobs.lint.status).toBe("success");
      expect(refData.ciRun.jobs.e2e.status).toBe("queued");

      const job = (status: string, extra: Record<string, string> = {}) => {
        const update = gitLabJobUpdate({ id: 3, name: "e2e", status, ...extra });
        if (!update) throw new Error("expected a job update");
        return update;
      };
      await handleGitLabJobProgress(project, {
        pipelineId: 900,
        job: job("running", { started_at: "2026-10-18 08:01:00 UTC" }),
      });
      refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs.e2e).toEqual({
        id: 3,
        name: "e2e",
        status: "running",
        startedAt: "2026-10-18T08:01:00Z",
      });
      await handleGitLabJobProgress(project, {
        pipelineId: 900,
        job: job("failed", { finished_at: "2026-10-18 08:02:00 UTC" }),
      });
      // A job of a pipeline that does not own the record is dropped.
      await handleGitLabJobProgress(project, { pipelineId: 899, job: job("success") });
      refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs.e2e.status).toBe("failure");
      expect(refData.ci_e2e).toBe("running");
      expect(deriveCiState(refData).hasFailure).toBe(false);
      expect(await checkCompletedEvents(db, taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("GitLab: a newer pipeline on the same head replaces the record, a late older one does not", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, { headSha: "sha1" });
      const start = async (pipelineId: number, names: string[]) => {
        const settlement = gitLabPipelineSettlement(
          "running",
          names.map((name, index) => ({ id: pipelineId * 10 + index, name, status: "running" })),
          pipelineId,
        );
        if (settlement?.kind !== "running") throw new Error("expected a running settlement");
        await handleCheckStarted(project, {
          prNumber,
          running: settlement.running,
          progress: settlement.progress,
          headSha: "sha1",
        });
      };
      await start(10, ["lint", "branch-only"]);
      await start(11, ["lint"]);
      await start(10, ["lint", "branch-only"]);
      const refData = await readRefData(db, artifactId);
      expect(refData.ciRun).toEqual({
        pipelineId: 11,
        jobs: { lint: { id: 110, name: "lint", status: "running" } },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("GitLab: a canceled job retried by hand shows running again with its requeued downstream job", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, { headSha: "sha1" });
      const pipeline = async (status: string, builds: Parameters<typeof gitLabJobUpdate>[0][]) => {
        const settlement = gitLabPipelineSettlement(status, builds, 900);
        if (settlement?.kind === "running")
          await handleCheckStarted(project, {
            prNumber,
            running: settlement.running,
            progress: settlement.progress,
            headSha: "sha1",
          });
        else if (settlement?.kind === "cleared")
          await handleCheckCleared(project, {
            prNumber,
            cleared: settlement.cleared,
            progress: settlement.progress,
            headSha: "sha1",
          });
        else throw new Error(`unexpected ${status} settlement`);
      };
      const late = (id: number, name: string, status: string) => {
        const job = gitLabJobUpdate({ id, name, status });
        if (!job) throw new Error("expected a job update");
        return handleGitLabJobProgress(project, { pipelineId: 900, job });
      };
      await pipeline("running", [
        { id: 11, name: "test", status: "running" },
        { id: 12, name: "deploy", status: "created" },
      ]);
      await pipeline("canceled", [
        { id: 11, name: "test", status: "canceled" },
        { id: 12, name: "deploy", status: "skipped" },
      ]);
      let refData = await readRefData(db, artifactId);
      expect(refData).not.toHaveProperty("ci_test");
      expect(refData.ciFinalJobs).toEqual({ "900/test": 11 });
      expect(refData.ciClearedJobs).toEqual({ "900/test": 11, "900/deploy": 12 });
      // A late delivery of the canceled attempt stays cleared.
      await late(11, "test", "running");
      refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs).toEqual({});
      expect(refData).not.toHaveProperty("ci_test");

      await pipeline("running", [
        { id: 13, name: "test", status: "pending" },
        { id: 12, name: "deploy", status: "created" },
      ]);
      refData = await readRefData(db, artifactId);
      expect(refData.ci_test).toBe("running");
      expect(refData.ci_deploy).toBe("running");
      expect(refData.ciRun.jobs).toEqual({
        test: { id: 13, name: "test", status: "queued" },
        deploy: { id: 12, name: "deploy", status: "queued" },
      });
      await late(11, "test", "running");
      await late(12, "deploy", "running");
      refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs.test).toEqual({ id: 13, name: "test", status: "queued" });
      expect(refData.ciRun.jobs.deploy).toEqual({ id: 12, name: "deploy", status: "running" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("GitLab: pre-upgrade cleared tombstones and unmarked clears never block a same-id resume", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha1",
        ci_test: "running",
        ciClearedJobs: { "900/test": 11, "900/deploy": 12 },
        ciRun: { pipelineId: 900, jobs: { test: { id: 13, name: "test", status: "running" } } },
      });
      const deploy = (status: "queued" | "running" | "cleared") =>
        handleGitLabJobProgress(project, {
          pipelineId: 900,
          job: { key: "deploy", id: 12, name: "deploy", status },
        });
      await deploy("queued");
      let refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs.deploy).toEqual({ id: 12, name: "deploy", status: "queued" });
      // An older runtime reports clears without the `final` marker.
      await handleCheckCleared(project, {
        prNumber,
        cleared: ["deploy"],
        progress: {
          pipelineId: 900,
          jobs: [{ key: "deploy", id: 12, name: "deploy", status: "cleared" }],
        },
        headSha: "sha1",
      });
      refData = await readRefData(db, artifactId);
      expect(refData).not.toHaveProperty("ciFinalJobs");
      expect(refData.ciRun.jobs).not.toHaveProperty("deploy");
      await deploy("running");
      // The legacy tombstone still refuses an older attempt.
      await handleGitLabJobProgress(project, {
        pipelineId: 900,
        job: { key: "test", id: 11, name: "test", status: "running" },
      });
      refData = await readRefData(db, artifactId);
      expect(refData.ciRun.jobs).toEqual({
        test: { id: 13, name: "test", status: "running" },
        deploy: { id: 12, name: "deploy", status: "running" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a new head strips ciRun with the ci_* keys", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, artifactId, prNumber } = await seed(db, {
        headSha: "sha1",
        ci_build: "running",
        ciRun: { pipelineId: 5, jobs: { build: { name: "build", status: "running" } } },
      });
      await reconcilePrHead(project, { prNumber, headSha: "sha2" });
      expect(await readRefData(db, artifactId)).not.toHaveProperty("ciRun");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("GitHub: workflow_job moves a check run created queued to running, check_run still settles its gate", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { project, taskId, artifactId, prNumber } = await seed(db, { headSha: "sha1" });
      const [pr] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      await db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        taskId,
        agentId: pr?.agentId ?? null,
        type: "branch-pushed",
        title: "feat/x",
        refData: {
          branch: "feat/x",
          sha: "sha1",
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
          providerId: "55",
        },
        createdAt: new Date(),
      });
      const checkRun = {
        id: 456,
        name: "test",
        details_url: "https://github.com/o/r/actions/runs/123/job/456",
        check_suite: { id: 77 },
      };
      const created = gitHubCheckRunSettlement({ ...checkRun, status: "queued" });
      if (created.kind !== "running") throw new Error("expected a running settlement");
      await handleCheckStarted(project, {
        prNumber,
        running: created.running,
        progress: created.progress,
        headSha: "sha1",
      });
      expect((await readRefData(db, artifactId)).ciRun.jobs["123/test"].status).toBe("queued");

      const progress = gitHubWorkflowJobProgress({
        id: 456,
        run_id: 123,
        name: "test",
        status: "in_progress",
        started_at: "2026-10-18T08:00:05Z",
        check_run_url: "https://api.github.com/repos/o/r/check-runs/456",
      });
      if (!progress) throw new Error("expected progress");
      await handleGitHubJobProgress(project, { branchRef: "feat/x", headSha: "sha1", progress });
      // A job on an older head is dropped.
      await handleGitHubJobProgress(project, { branchRef: "feat/x", headSha: "sha0", progress });
      expect((await readRefData(db, artifactId)).ciRun.jobs["123/test"]).toEqual({
        id: 456,
        name: "test",
        status: "running",
        startedAt: "2026-10-18T08:00:05Z",
      });

      const completed = gitHubCheckRunSettlement({
        ...checkRun,
        status: "completed",
        conclusion: "success",
        completed_at: "2026-10-18T08:03:00Z",
      });
      if (completed.kind !== "completed") throw new Error("expected a completed settlement");
      await handleCheckCompleted(project, { prNumber, ...completed, headSha: "sha1" });
      const refData = await readRefData(db, artifactId);
      expect(refData.ci_test).toBe("success");
      expect(refData.ciRun.jobs["123/test"]).toMatchObject({
        status: "success",
        startedAt: "2026-10-18T08:00:05Z",
        finishedAt: "2026-10-18T08:03:00Z",
      });
      // One check run settles its gate only: the head's chat settle event
      // comes from the settled commit-check inventory.
      expect(await checkCompletedEvents(db, taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("CI completion retry identity", () => {
  it("dedupes pipeline copies and records a second failure after a job retry", async () => {
    const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
    const { db, pglite } = await createTestDatabase();
    try {
      const {
        project: seededProject,
        taskId,
        artifactId,
        prNumber,
      } = await seed(db, {
        headSha: "a".repeat(40),
      });
      await db
        .update(projects)
        .set({ gitProvider: "gitlab" })
        .where(eq(projects.id, seededProject.id));
      await db
        .update(artifacts)
        .set({
          refData: {
            headSha: "a".repeat(40),
            repository: { provider: "gitlab", host: "github.com", forgeRepoId: "7" },
          },
        })
        .where(eq(artifacts.id, artifactId));
      const project = { ...seededProject, gitProvider: "gitlab" as const };
      if (!project.repoUrl) throw new Error("repository missing");
      for (const [index, [status, jobId, expectedState, expectedEvents]] of (
        [
          ["failed", 100, "failure", 1],
          ["failed", 100, "failure", 1],
          ["running", 101, "running", 1],
          ["failed", 101, "failure", 2],
          ["failed", 101, "failure", 2],
        ] as const
      ).entries()) {
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl },
          route: "project",
          event: "Pipeline Hook",
          payload: {
            object_attributes: { id: 46, status, sha: "a".repeat(40), ref: "feature/a" },
            merge_request: { iid: prNumber },
            builds: [{ id: jobId, name: "tests", status }],
          },
          deliveryId: `pipeline-retry-${String(index)}`,
          payloadHash: String(index).repeat(64),
        });
        expect((await readRefData(db, artifactId)).ci_tests).toBe(expectedState);
        const completions = (
          await db.select().from(events).where(eq(events.taskId, taskId))
        ).filter((event) => event.eventType === "WebhookCheckCompleted");
        expect(completions).toHaveLength(expectedEvents);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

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

describe.each(["gitlab", "github"] as const)("%s progress recovery guards", (provider) => {
  it.each([
    "matching",
    "older-job",
    "older-target",
    "branch",
    "running",
    "queued",
    "cleared",
  ] as const)("%s progress only arms current PR discrepancies", async (scenario) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const key = provider === "gitlab" ? "tests" : "123/tests";
      const { project, artifactId, taskId } = await seed(db, {
        headSha: "a".repeat(40),
        sha: "a".repeat(40),
        headBranch: "feat/retry",
        ci_tests: "failure",
        ci_tests_err: "tests",
        ciRun: {
          ...(provider === "gitlab" ? { pipelineId: 46 } : {}),
          jobs: { [key]: { id: 200, name: "tests", status: "failure" } },
        },
      });
      if (scenario === "branch") {
        await db
          .update(artifacts)
          .set({ type: "branch-pushed", title: "feat/retry", prNumber: null })
          .where(eq(artifacts.id, artifactId));
      } else if (provider === "github") {
        await db.insert(artifacts).values({
          seq: 3,
          id: ulid(),
          taskId,
          type: "branch-pushed",
          title: "feat/retry",
          refData: {
            sha: "a".repeat(40),
            repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
            providerId: "55",
          },
        });
      }
      const status =
        scenario === "matching"
          ? "failure"
          : scenario === "running"
            ? "running"
            : scenario === "queued"
              ? "queued"
              : scenario === "cleared"
                ? "cleared"
                : "success";
      const job = { key, id: scenario === "older-job" ? 199 : 201, name: "tests", status } as const;
      if (provider === "gitlab") {
        await handleGitLabJobProgress(project, {
          pipelineId: scenario === "older-target" ? 45 : 46,
          job,
        });
      } else {
        await handleGitHubJobProgress(project, {
          branchRef: "feat/retry",
          headSha: scenario === "older-target" ? "0".repeat(40) : "a".repeat(40),
          progress: { jobs: [job] },
        });
      }
      const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
      if (!artifact) throw new Error("artifact missing");
      expect(artifact.refData.ci_tests).toBe("failure");
      const needsRead = scenario === "running" || scenario === "queued" || scenario === "cleared";
      expect(artifact.ciReconcileHead).toBeNull();
      expect(artifact.ciNextCheckAt).toBeNull();
      const demand = await db.select().from(forgeCiHeadStates);
      expect(demand).toHaveLength(needsRead ? 1 : 0);
      if (needsRead)
        expect(demand[0]).toMatchObject({ headSha: "a".repeat(40), dueAt: expect.any(Date) });
      expect(
        (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
          (event) => event.eventType === "WebhookCheckCompleted",
        ),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("pr-reconcile owner supersession", () => {
  it("retries a lost owner race in one second without an internal error or a retry charge", async () => {
    const { db, pglite } = await createTestDatabase();
    const error = vi.spyOn(console, "error");
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      const { project, prNumber } = await seed(db, { headSha: "sha1" });
      const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
      const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
      const { prReconciles } = await import("@/server/db/schema");
      const now = new Date("2026-11-01T00:00:00.000Z");
      await db.transaction((tx) => armPrReconcile(tx, project, { prNumber }));
      await db.update(prReconciles).set({ dueAt: now });
      const job = createPrReconcileJob(db);
      const [item] = await job.claim(db, { limit: 1, now });
      if (!item) throw new Error("missing PR demand");
      // A rearm under the live claim moves ownership without changing the claim token.
      await db.update(prReconciles).set({ generation: sql`${prReconciles.generation} + 1` });
      const outcome = await job.run(item);
      const retryAt = new Date(now.getTime() + 1000);
      expect(outcome).toEqual({ next: retryAt, preserveRetry: true });
      await job.complete(item, outcome);
      expect((await db.select().from(prReconciles))[0]).toMatchObject({
        dueAt: retryAt,
        claimToken: null,
        claimUntil: null,
        retryAttempts: 0,
        retryLastError: null,
      });
      expect(error).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("[pr-reconcile] admission superseded", {
        id: item.row.id,
        reason: "owner",
      });
      expect(await job.claim(db, { limit: 1, now })).toEqual([]);
      expect(await job.claim(db, { limit: 1, now: retryAt })).toHaveLength(1);
    } finally {
      error.mockRestore();
      info.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
