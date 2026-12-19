import { deriveCiProgress } from "@/lib/ci-status";
import type { JsonObject } from "@/lib/json-value";
import type { ArtifactRefData } from "@/server/db/json-types";
import {
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import {
  transferArtifactCiDemand as transferCiDemand,
  selectCiReconcileCandidates,
} from "@/server/engine/ci-demand-transfer";
import {
  authorizesPrArtifactRepository,
  withPrArtifactRepository,
} from "@/server/engine/pr-artifact-repository";
import { projectRepoSelection } from "@/server/engine/repo";
import {
  gitHubCheckRunSettlement,
  gitLabPipelineSettlement,
  type CiSettlement,
} from "@/server/git/ci-settlement";
import { normalizeProjectWebhook } from "@/server/git/project-webhook-dispatch";
import { createGitProviderForProject } from "@/server/git/provider";
import type {
  CommitChecks,
  PullRequestChecks,
  PullRequestStatus,
} from "@/server/git/provider-types";
import { sameForgeSource } from "@/server/git/source-authority";
import {
  handleCheckCleared,
  handleCheckCompleted,
  handleGitHubJobProgress,
  handleGitLabJobProgress,
} from "../helpers/forge-state";
import * as forgeAuthority from "@/server/integrations/forge/authority";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask as scaffoldTaskFixture } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

type InventoryItem = Extract<CommitChecks, { status: "ok" }>["items"][number];

/** A repository task whose account has a connected runtime, so CI heads run instead of parking. */
const scaffoldTask: typeof scaffoldTaskFixture = async (db, input) => {
  const result = await scaffoldTaskFixture(db, input);
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, result.projectId));
  if (!input?.accountId) {
    const { runtimeId } = await createTestRuntime(db, { accountId: result.accountId });
    await connectTestRuntime(db, runtimeId);
  }
  return result;
};

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutationWithoutPreImage: vi.fn(),
}));

const getPullRequestStatus = vi.fn<(ref: { number: number }) => Promise<PullRequestStatus>>();
const getPullRequestChecks = vi.fn<(ref: { number: number }) => Promise<PullRequestChecks>>();
let currentReadNumber = 42;
const inventoryByHead = new Map<string, PullRequestChecks>();
/** Provider inventory items, when a test states them apart from the settlements. */
let commitItems: InventoryItem[] | null = null;
vi.mock("@/server/git/provider", async (original) => {
  const fakeProvider = () => ({
    getPullRequestChecks,
    getPullRequestTarget: async (ref: { number: number }) => {
      const checks = await getPullRequestChecks(ref);
      inventoryByHead.set(checks.headSha, checks);
      return {
        id: "10",
        number: ref.number,
        webUrl: `https://github.com/o/r/pull/${String(ref.number)}`,
        state: checks.state,
        headSha: checks.headSha,
      };
    },
    readCommitChecks: async ({ sha }: { sha: string }) => {
      const checks =
        inventoryByHead.get(sha) ?? (await getPullRequestChecks({ number: currentReadNumber }));
      inventoryByHead.delete(sha);
      const settlements =
        checks.headSha === sha && checks.state === "open" ? checks.settlements : [];
      return {
        status: "ok",
        items:
          commitItems ??
          settlements.map((settlement, index) => ({
            kind: "run",
            // A provider item carries its job id, so a re-run is a new inventory.
            id: String(settlement.progress?.jobs[0]?.id ?? index),
            attempt: 1,
            name: "CI",
            status: settlement.kind === "running" ? "in_progress" : "completed",
            conclusion:
              settlement.kind === "running"
                ? null
                : settlement.kind === "completed" && settlement.failed.length
                  ? "failure"
                  : "success",
          })),
        failedJobs: [],
        settlements,
      };
    },
    getPullRequestStatus,
    getCheckRunDetails: vi.fn(() => Promise.resolve({ annotations: [] })),
  });
  const actual = await original<typeof import("@/server/git/provider")>();
  return {
    ...actual,
    prepareForgeRuntimeProvider: vi
      .spyOn(actual, "prepareForgeRuntimeProvider")
      .mockImplementation(() =>
        Promise.resolve(
          fakeProvider() as never as ReturnType<typeof actual.createForgeRuntimeProvider>,
        ),
      ),
    createGitProviderForProject: vi
      .spyOn(actual, "createGitProviderForProject")
      .mockImplementation(() =>
        Promise.resolve(
          fakeProvider() as never as ReturnType<typeof actual.createForgeRuntimeProvider>,
        ),
      ),
    createForgeRuntimeProvider: vi
      .spyOn(actual, "createForgeRuntimeProvider")
      .mockImplementation(
        () => fakeProvider() as never as ReturnType<typeof actual.createForgeRuntimeProvider>,
      ),
  };
});

/** Drive recovery through the same per-head provider inventory and settlement as production. */
async function runAggregateRecovery(db: TestDb, artifactId: string) {
  inventoryByHead.clear();
  const [witness] = await db
    .select({ number: artifacts.prNumber })
    .from(artifacts)
    .where(eq(artifacts.id, artifactId));
  currentReadNumber = witness?.number ?? 42;
  const { forgeCiHeadStates, projects, tasks } = await import("@/server/db/schema");
  const { createForgeCiHeadJob, forgeCiColumns } =
    await import("@/server/integrations/forge/ci-settle");
  const { claimDueRows } = await import("@/server/scheduler/due-work");
  await transferCiDemand(db, artifactId);
  const [scope] = await db
    .select({ accountId: projects.accountId, refData: artifacts.refData })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(artifacts.id, artifactId));
  if (!scope || typeof scope.refData.headSha !== "string") return;
  const [head] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, scope.accountId),
        eq(forgeCiHeadStates.headSha, scope.refData.headSha),
      ),
    );
  if (!head) return;
  await db
    .update(forgeCiHeadStates)
    .set({ dueAt: new Date(0), retryNotBefore: null })
    .where(eq(forgeCiHeadStates.id, head.id));
  const [row] = await claimDueRows(db, {
    ...forgeCiColumns,
    limit: 1,
    leaseMs: 300_000,
    extraPredicate: eq(forgeCiHeadStates.id, head.id),
  });
  if (!row) return;
  const job = createForgeCiHeadJob(db);
  const outcome = await job.run(row);
  await job.complete(row, outcome);
}
async function reconcileMissedCiStatus(db: TestDb) {
  let afterId: string | null = null,
    candidates = 0,
    applied = 0,
    errors = 0;
  for (;;) {
    const page = await selectCiReconcileCandidates(db, { afterId, limit: 50 });
    for (const candidate of page) {
      candidates++;
      try {
        await runAggregateRecovery(db, candidate.artifactId);
        const after = await refDataOf(db, candidate.artifactId);
        if (JSON.stringify(after) !== JSON.stringify(candidate.refData)) applied++;
      } catch {
        errors++;
      }
    }
    if (page.length < 50) break;
    afterId = page.at(-1)?.artifactId ?? null;
  }
  return { candidates, applied, errors };
}
const HEAD = "a".repeat(40);

/** The pipeline the provider reports and the webhook route would have delivered. */
const failedPipeline = gitLabPipelineSettlement(
  "failed",
  [
    { id: 1, name: "lint", status: "success" },
    { id: 2, name: "test-runtime", status: "failed" },
    { id: 3, name: "deploy", status: "skipped" },
  ],
  41,
) as CiSettlement & { kind: "completed" };

/** One provider inventory item; a null conclusion is still in progress. */
function item(
  kind: InventoryItem["kind"],
  id: string,
  conclusion: InventoryItem["conclusion"],
): InventoryItem {
  return {
    kind,
    id,
    attempt: 1,
    name: "CI",
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
  };
}

/** One GitHub Actions check run of workflow run `runId`, settled as the webhook would. */
function checkRun(id: number, name: string, conclusion: string | null, runId = 900) {
  return gitHubCheckRunSettlement({
    id,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    details_url: `https://github.com/o/r/actions/runs/${String(runId)}/job/${String(id)}`,
  });
}

function open(settlements: CiSettlement[], headSha = HEAD): PullRequestChecks {
  return { state: "open", headSha, settlements };
}

const repository = { provider: "github" as const, host: "github.com", forgeRepoId: "7" };
const gitLabRepository = { ...repository, provider: "gitlab" as const };
/** A task on a GitLab project: Pipeline Hooks write their own settle event. */
async function scaffoldGitLabTask(db: TestDb) {
  const s = await scaffoldTask(db, { withWorker: false });
  await db.update(projects).set({ gitProvider: "gitlab" }).where(eq(projects.id, s.projectId));
  return s;
}
const runningRefData = {
  repository,
  headSha: HEAD,
  ci_lint: "running",
  ci_test_runtime: "running",
  ci_deploy: "running",
};

async function insertPr(
  db: TestDb,
  taskId: string,
  prNumber: number,
  refData: ArtifactRefData,
): Promise<string> {
  const owner = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];
  if (!owner) throw new Error("task missing");
  const project = await projectRow(db, owner.projectId);
  const id = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id,
    taskId,
    type: "pr",
    title: "PR",
    refData: {
      repository: {
        provider: project.gitProvider ?? "github",
        host: new URL(project.repoUrl ?? "https://github.com/o/r").host,
        forgeRepoId: project.forgeRepoId ?? "7",
      },
      ...refData,
    },
    prNumber,
    prUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
  });
  return id;
}

async function projectRow(db: TestDb, projectId: string) {
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new Error("project missing");
  return project;
}

async function refDataOf(db: TestDb, artifactId: string) {
  const [row] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
  if (!row) throw new Error("artifact missing");
  return row.refData;
}

async function settleCounts(db: TestDb, taskId: string) {
  const settleEvents = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "WebhookCheckCompleted")));
  const notices = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.taskId, taskId));
  return { events: settleEvents.length, notices: notices.length };
}

beforeEach(() => {
  process.env.VITEST = "true";
  getPullRequestChecks.mockReset();
  currentReadNumber = 42;
  inventoryByHead.clear();
  commitItems = null;
  vi.mocked(createGitProviderForProject).mockClear();
});

describe("selectCiReconcileCandidates", () => {
  it("selects running checks on open tasks of repo-backed projects only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const live = await scaffoldTask(db, { withWorker: false });
      const included = await insertPr(db, live.taskId, 1, runningRefData);
      await insertPr(db, live.taskId, 2, { headSha: HEAD, ci_lint: "success" });
      await insertPr(db, live.taskId, 3, { merge_conflict: "checking", ci_lint: "failure" });

      const closed = await scaffoldTask(db, { withWorker: false, taskStatus: "completed" });
      await insertPr(db, closed.taskId, 4, runningRefData);

      const repoless = await scaffoldTask(db, { withWorker: false });
      await db
        .update(projects)
        .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
        .where(eq(projects.id, repoless.projectId));
      await deleteSecrets(db, "project", repoless.projectId, [SECRET_NAMES.gitToken]);
      await insertPr(db, repoless.taskId, 5, runningRefData);

      const page = await selectCiReconcileCandidates(db, { afterId: null, limit: 50 });
      expect(page.map((c) => c.artifactId)).toEqual([included]);
      expect(page[0]).toMatchObject({
        taskId: live.taskId,
        projectId: live.projectId,
        prNumber: 1,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("reconcileMissedCiStatus", () => {
  it("refuses cached repository recovery after same-path replacement with the same PR and head", async () => {
    const { db, pglite } = await createTestDatabase();
    const freeze = forgeAuthority.freezeForgeProjectConnection;
    const frozen = vi.spyOn(forgeAuthority, "freezeForgeProjectConnection");
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      const artifactId = await insertPr(db, s.taskId, 42, runningRefData);
      getPullRequestChecks.mockResolvedValue(
        open([
          {
            kind: "completed",
            succeeded: ["lint", "test-runtime", "deploy"],
            failed: [],
            cleared: [],
            failedJobs: [],
          },
        ]),
      );
      frozen.mockImplementationOnce(async (writer, input) => {
        await writer.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, s.projectId));
        return freeze(writer, input);
      });
      expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 0 });
      expect(getPullRequestChecks).not.toHaveBeenCalled();
      expect(await refDataOf(db, artifactId)).toEqual(runningRefData);
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 0, notices: 0 });
    } finally {
      frozen.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["matching", "foreign-id", "missing-id", "foreign-host", "conflicting-repository"])(
    "rejects unsupported source-less ordinary PR recovery: %s",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTarget,
        ).toBeNull();
        const artifactId = await insertPr(db, s.taskId, 42, runningRefData);
        const data = Object.fromEntries(
          Object.entries(runningRefData).filter(([key]) => key !== "repository"),
        );
        await db
          .update(artifacts)
          .set({
            refData: {
              ...data,
              ...(mode === "missing-id"
                ? {}
                : { providerId: mode === "foreign-id" ? "other-pr" : "10" }),
              ...(mode === "conflicting-repository"
                ? { repository: { ...repository, forgeRepoId: "8" } }
                : {}),
            },
            prUrl:
              mode === "foreign-host"
                ? "https://elsewhere.test/o/r/pull/42"
                : "https://github.com/o/r/pull/42",
            ciReconcileHead: HEAD,
          })
          .where(eq(artifacts.id, artifactId));
        getPullRequestChecks.mockResolvedValue(open([failedPipeline]));
        expect(await reconcileMissedCiStatus(db)).toMatchObject({
          applied: 0,
          errors: 0,
        });
        const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
        expect(artifact?.ciReconcileHead).toBe(HEAD);
        expect(artifact?.refData.ci_test_runtime).toBe("running");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("discards recovered checks when repository identity changes during the provider read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 42, runningRefData);
      getPullRequestChecks.mockImplementationOnce(async () => {
        await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, s.projectId));
        return open([
          {
            kind: "completed",
            succeeded: ["lint", "test-runtime", "deploy"],
            failed: [],
            cleared: [],
            failedJobs: [],
          },
        ]);
      });
      expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 0, errors: 1 });
      expect(await refDataOf(db, artifactId)).toEqual(runningRefData);
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 0, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // https://docs.github.com/en/rest/checks/runs#update-a-check-run
  it.each(["timed_out", "action_required"])(
    "retains a runtime %s failure after late check and workflow hooks",
    async (conclusion) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const artifactId = await insertPr(db, s.taskId, 7, {
          headSha: HEAD,
          ci_test: "running",
          headBranch: "feature",
        });
        const runtime: CiSettlement = {
          kind: "completed",
          succeeded: [],
          failed: ["test"],
          failedJobs: [{ name: "test", id: "9" }],
          cleared: [],
          progress: { jobs: [{ key: "123/test", id: 9, name: "test", status: "failure" }] },
        };
        getPullRequestChecks.mockResolvedValue(open([runtime]));
        expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 1 });
        const before = await refDataOf(db, artifactId);
        const counts = await settleCounts(db, s.taskId);
        const project = await projectRow(db, s.projectId);
        if (!project.repoUrl) throw new Error("repository missing");
        for (const [event, payload] of [
          [
            "check_run",
            {
              action: "completed",
              check_run: {
                id: 9,
                name: "test",
                status: "completed",
                conclusion,
                details_url: "https://github.com/o/r/actions/runs/123/job/9",
                check_suite: { head_sha: HEAD, pull_requests: [{ number: 7 }] },
              },
            },
          ],
          [
            "workflow_job",
            {
              action: "completed",
              workflow_job: {
                id: 9,
                run_id: 123,
                name: "test",
                status: "completed",
                conclusion,
                check_run_url: "https://api.github.com/repos/o/r/check-runs/9",
                head_sha: HEAD,
                head_branch: "feature",
              },
            },
          ],
        ] satisfies [string, JsonObject][]) {
          const normalized = normalizeProjectWebhook({
            provider: "github",
            event,
            payload,
          });
          expect(normalized.cores).toHaveLength(1);
          for (const core of normalized.cores) {
            if (core.kind === "ci_completed") await handleCheckCompleted(project, core.payload);
            else if (core.kind === "check_cleared") await handleCheckCleared(project, core.payload);
            else if (core.kind === "github_progress")
              await handleGitHubJobProgress(project, core.payload);
            else throw new Error("unexpected hook mapping");
          }
        }
        expect(await refDataOf(db, artifactId)).toEqual(before);
        expect((await refDataOf(db, artifactId)).ci_test).toBe("failure");
        expect(deriveCiProgress(before)?.counts.failure).toBe(1);
        expect(await settleCounts(db, s.taskId)).toEqual(counts);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  // https://docs.gitlab.com/ci/yaml/#allow_failure
  // https://docs.gitlab.com/user/project/integrations/webhook_events/#job-events
  it.each([true, undefined])(
    "retains a successful runtime settlement after late Pipeline and Job Hooks with allow_failure=%s",
    async (allow_failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldGitLabTask(db);
        const artifactId = await insertPr(db, s.taskId, 7, {
          headSha: HEAD,
          ci_lint: "running",
          ci_optional: "running",
        });
        const runtime: CiSettlement = {
          kind: "completed",
          succeeded: ["lint"],
          failed: [],
          failedJobs: [],
          cleared: ["optional"],
          progress: {
            pipelineId: 41,
            jobs: [
              { key: "lint", id: 1, name: "lint", status: "success" },
              { key: "optional", id: 2, name: "optional", status: "cleared", final: true },
            ],
          },
        };
        getPullRequestChecks.mockResolvedValue(open([runtime]));
        expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 1 });
        const before = await refDataOf(db, artifactId);
        const counts = await settleCounts(db, s.taskId);
        const project = await projectRow(db, s.projectId);
        if (!project.repoUrl) throw new Error("repository missing");
        const normalized = normalizeProjectWebhook({
          provider: "gitlab",
          event: "Pipeline Hook",
          payload: {
            object_attributes: { id: 41, status: "success", sha: HEAD },
            merge_request: { iid: 7 },
            builds: [
              { id: 1, name: "lint", status: "success" },
              {
                id: 2,
                name: "optional",
                status: "failed",
                ...(allow_failure === undefined ? {} : { allow_failure }),
              },
            ],
          },
        });
        expect(normalized.cores.filter((core) => core.kind === "ci_completed")).toHaveLength(1);
        for (const core of normalized.cores) {
          if (core.kind === "pr") continue;
          if (core.kind !== "ci_completed") throw new Error("unexpected pipeline mapping");
          await handleCheckCompleted(project, core.payload);
        }
        expect(await refDataOf(db, artifactId)).toEqual(before);
        const jobHook = normalizeProjectWebhook({
          provider: "gitlab",
          event: "Job Hook",
          payload: {
            build_id: 2,
            build_name: "optional",
            build_status: "failed",
            build_allow_failure: true,
            pipeline_id: 41,
          },
        });
        expect(jobHook.cores).toHaveLength(1);
        for (const core of jobHook.cores) {
          if (core.kind !== "gitlab_progress") throw new Error("unexpected job mapping");
          await handleGitLabJobProgress(project, core.payload);
        }
        expect(await refDataOf(db, artifactId)).toEqual(before);
        expect((await refDataOf(db, artifactId)).ci_optional).toBeUndefined();
        expect(deriveCiProgress(before)?.counts.failure).toBe(0);
        expect(await settleCounts(db, s.taskId)).toEqual(counts);
        expect(counts.notices).toBe(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles a missed failed pipeline once without direct agent feedback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldGitLabTask(db);
      const artifactId = await insertPr(db, s.taskId, 7, {
        ...runningRefData,
        repository: gitLabRepository,
      });
      getPullRequestChecks.mockResolvedValue(open([failedPipeline]));

      const summary = await reconcileMissedCiStatus(db);
      expect(summary).toMatchObject({ candidates: 1, applied: 1, errors: 0 });
      expect(getPullRequestChecks).toHaveBeenCalledWith({ number: 7 });
      expect(await refDataOf(db, artifactId)).toEqual({
        repository: gitLabRepository,
        headSha: HEAD,
        ciClearedJobs: { "41/deploy": 3 },
        ci_lint: "success",
        ci_test_runtime: "failure",
        ci_test_runtime_err: "test-runtime",
        ciRun: {
          pipelineId: 41,
          jobs: {
            lint: { id: 1, name: "lint", status: "success" },
            "test-runtime": { id: 2, name: "test-runtime", status: "failure" },
          },
        },
      });
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });

      // The Pipeline Hook GitLab could not deliver, redelivered after the pass.
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 7,
        ...failedPipeline,
        headSha: HEAD,
      });
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });

      // Settled keys drop the artifact from the next pass.
      getPullRequestChecks.mockClear();
      expect(await reconcileMissedCiStatus(db)).toMatchObject({ candidates: 0 });
      expect(getPullRequestChecks).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does nothing after the webhook already settled the pipeline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldGitLabTask(db);
      await insertPr(db, s.taskId, 7, { ...runningRefData, repository: gitLabRepository });
      await handleCheckCompleted(await projectRow(db, s.projectId), {
        prNumber: 7,
        ...failedPipeline,
        headSha: HEAD,
      });
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });

      expect(await reconcileMissedCiStatus(db)).toMatchObject({ candidates: 0, applied: 0 });
      expect(getPullRequestChecks).not.toHaveBeenCalled();
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles once when the webhook lands between the provider read and the apply", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldGitLabTask(db);
      await insertPr(db, s.taskId, 7, { ...runningRefData, repository: gitLabRepository });
      const project = await projectRow(db, s.projectId);
      getPullRequestChecks.mockImplementation(async () => {
        await handleCheckCompleted(project, { prNumber: 7, ...failedPipeline, headSha: HEAD });
        expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
        return open([failedPipeline]);
      });

      await reconcileMissedCiStatus(db);
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles once when the webhook and the provider read list the jobs in different orders", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldGitLabTask(db);
      await insertPr(db, s.taskId, 7, { ...runningRefData, repository: gitLabRepository });
      const project = await projectRow(db, s.projectId);
      const builds = [
        { id: 2, name: "test-runtime", status: "failed" },
        { id: 1, name: "lint", status: "success" },
        { id: 4, name: "test-app", status: "failed" },
        { id: 3, name: "deploy", status: "skipped" },
      ];
      const hook = gitLabPipelineSettlement("failed", builds, 41) as CiSettlement & {
        kind: "completed";
      };
      const read = gitLabPipelineSettlement("failed", [...builds].reverse(), 41) as CiSettlement & {
        kind: "completed";
      };
      expect(read.failed).not.toEqual(hook.failed);
      getPullRequestChecks.mockImplementation(async () => {
        await handleCheckCompleted(project, { prNumber: 7, ...hook, headSha: HEAD });
        expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
        return open([read]);
      });

      await reconcileMissedCiStatus(db);
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears the builds of a canceled pipeline without an event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, { ...runningRefData, other: "keep" });
      getPullRequestChecks.mockResolvedValue(
        open([{ kind: "cleared", cleared: ["lint", "test-runtime", "deploy"] }]),
      );

      await reconcileMissedCiStatus(db);
      expect(await refDataOf(db, artifactId)).toEqual({ repository, headSha: HEAD, other: "keep" });
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 0, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("drops a job canceled in a missed-webhook window from ciRun", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, {
        headSha: HEAD,
        ci_lint: "success",
        ci_e2e: "running",
        ciRun: {
          jobs: {
            lint: { id: 12, name: "lint", status: "success" },
            e2e: { id: 13, name: "e2e", status: "running", startedAt: "2026-10-18T08:00:00Z" },
          },
        },
      });
      getPullRequestChecks.mockResolvedValue(
        open([
          gitHubCheckRunSettlement({
            id: 13,
            name: "e2e",
            status: "completed",
            conclusion: "cancelled",
          }),
        ]),
      );

      expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 1 });
      const refData = await refDataOf(db, artifactId);
      expect(refData.ci_e2e).toBeUndefined();
      const progress = deriveCiProgress(refData);
      expect(progress?.counts).toEqual({ queued: 0, running: 0, success: 1, failure: 0 });
      expect(progress?.active).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips a moved head, a closed PR, and a pipeline still running", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const moved = await insertPr(db, s.taskId, 1, runningRefData);
      const closed = await insertPr(db, s.taskId, 2, runningRefData);
      const running = await insertPr(db, s.taskId, 3, runningRefData);
      getPullRequestChecks.mockImplementation(({ number }) =>
        Promise.resolve(
          number === 1
            ? open([failedPipeline], "b".repeat(40))
            : number === 2
              ? { state: "closed", headSha: HEAD, settlements: [failedPipeline] }
              : open([{ kind: "running", running: ["lint", "test-runtime", "deploy"] }]),
        ),
      );

      expect(await reconcileMissedCiStatus(db)).toMatchObject({
        candidates: 3,
        applied: 0,
      });
      for (const id of [moved, closed, running]) {
        expect(await refDataOf(db, id)).toEqual(runningRefData);
      }
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 0, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the complete GitHub inventory including previously unreported checks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, {
        headSha: HEAD,
        ci_test: "running",
        ci_docs: "success",
        ci_lint: "success",
      });
      getPullRequestChecks.mockResolvedValue(
        open([
          {
            kind: "completed",
            succeeded: [],
            failed: ["test"],
            failedJobs: [{ name: "test", id: "11" }],
            cleared: [],
            errorByCheck: { test: "2 failed" },
          },
          { kind: "completed", succeeded: ["lint"], failed: [], failedJobs: [], cleared: [] },
          { kind: "completed", succeeded: ["docs"], failed: [], failedJobs: [], cleared: [] },
        ]),
      );

      expect(await reconcileMissedCiStatus(db)).toMatchObject({ applied: 1 });
      expect(await refDataOf(db, artifactId)).toEqual({
        repository,
        headSha: HEAD,
        ci_test: "failure",
        ci_test_err: "2 failed",
        ci_docs: "success",
        ci_lint: "success",
      });
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes one GitHub settle event per settled inventory, listing every current job", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, {
        headSha: HEAD,
        ci_lint: "running",
        ci_tests: "running",
      });
      const settleEvents = async () =>
        (await db.select().from(events).where(eq(events.taskId, s.taskId)))
          .filter((event) => event.eventType === "WebhookCheckCompleted")
          .map((event) => event.payload);

      // Two workflows each run a `tests` job; one is still running.
      getPullRequestChecks.mockResolvedValue(
        open([
          checkRun(1, "lint", "success"),
          checkRun(2, "tests", "success"),
          checkRun(3, "tests", null, 901),
        ]),
      );
      await runAggregateRecovery(db, artifactId);
      expect((await refDataOf(db, artifactId)).ci_lint).toBe("success");
      expect(await settleEvents()).toEqual([]);

      const settled = open([
        checkRun(1, "lint", "success"),
        checkRun(2, "tests", "success"),
        checkRun(3, "tests", "failure", 901),
      ]);
      // Every job is terminal but workflow 901 still runs, between dependent jobs.
      commitItems = [
        item("run", "1", "success"),
        item("run", "2", "success"),
        item("run", "3", "failure"),
        item("workflow_run", "901", null),
      ];
      getPullRequestChecks.mockResolvedValue(settled);
      await runAggregateRecovery(db, artifactId);
      expect((await refDataOf(db, artifactId)).ci_tests).toBe("failure");
      expect(await settleEvents()).toEqual([]);

      commitItems = null;
      getPullRequestChecks.mockResolvedValue(settled);
      await runAggregateRecovery(db, artifactId);
      expect(await settleEvents()).toEqual([
        {
          type: "WebhookCheckCompleted",
          prNumber: 7,
          succeeded: ["lint", "tests"],
          failed: ["tests"],
          headSha: HEAD,
        },
      ]);

      // A re-read of the same inventory writes nothing.
      getPullRequestChecks.mockResolvedValue(settled);
      await runAggregateRecovery(db, artifactId);
      expect(await settleEvents()).toHaveLength(1);

      // A re-run of the failed job is a new settled inventory.
      getPullRequestChecks.mockResolvedValue(
        open([
          checkRun(1, "lint", "success"),
          checkRun(2, "tests", "success"),
          checkRun(4, "tests", "success", 901),
        ]),
      );
      await runAggregateRecovery(db, artifactId);
      const after = await settleEvents();
      expect(after).toHaveLength(2);
      expect(after[1]).toMatchObject({ succeeded: ["lint", "tests", "tests"], failed: [] });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lists only the current GitHub invocation when progress still holds a superseded run", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, {
        headSha: HEAD,
        ci_tests: "failure",
        ci_tests_err: "tests",
        ciRun: { jobs: { "800/tests": { id: 10, name: "tests", status: "failure" } } },
      });
      getPullRequestChecks.mockResolvedValue(open([checkRun(20, "tests", "success", 801)]));

      await runAggregateRecovery(db, artifactId);
      const [event] = (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
        (row) => row.eventType === "WebhookCheckCompleted",
      );
      expect(event?.payload).toMatchObject({ succeeded: ["tests"], failed: [] });
      expect((await refDataOf(db, artifactId)).ci_tests).toBe("success");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes no GitHub settle event when the task closes during the provider read", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, { headSha: HEAD, ci_lint: "running" });
      getPullRequestChecks.mockImplementation(async () => {
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "success",
            closureCause: "user",
            finishedAt: new Date(),
          })
          .where(eq(taskStates.taskId, s.taskId));
        return open([checkRun(1, "lint", "success")]);
      });

      await runAggregateRecovery(db, artifactId);
      // The gate still settles; only the chat row belongs to open tasks.
      expect((await refDataOf(db, artifactId)).ci_lint).toBe("success");
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 0, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("writes a new GitHub settle event when a cancelled retry returns to an earlier result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, { headSha: HEAD, ci_a: "running" });
      const settleEvents = async () =>
        (await db.select().from(events).where(eq(events.taskId, s.taskId)))
          .filter((event) => event.eventType === "WebhookCheckCompleted")
          .map((event) => event.payload);

      getPullRequestChecks.mockResolvedValue(open([checkRun(1, "a", "success")]));
      await runAggregateRecovery(db, artifactId);
      getPullRequestChecks.mockResolvedValue(
        open([checkRun(1, "a", "success"), checkRun(2, "b", "failure", 901)]),
      );
      await runAggregateRecovery(db, artifactId);
      // The retry's cancellation makes the inventory itself cancelled.
      const cancelled = open([checkRun(1, "a", "success"), checkRun(3, "b", "cancelled", 901)]);
      commitItems = [item("run", "1", "success"), item("run", "3", "cancelled")];
      getPullRequestChecks.mockResolvedValue(cancelled);
      await runAggregateRecovery(db, artifactId);
      getPullRequestChecks.mockResolvedValue(cancelled);
      await runAggregateRecovery(db, artifactId);

      expect(await settleEvents()).toEqual([
        expect.objectContaining({ succeeded: ["a"], failed: [] }),
        expect.objectContaining({ succeeded: ["a"], failed: ["b"] }),
        expect.objectContaining({ succeeded: ["a"], failed: [] }),
      ]);
      expect((await refDataOf(db, artifactId)).ci_b).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reaches a recoverable failure behind more than a page of unresolvable candidates", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const junk = await scaffoldTask(db, { withWorker: false });
      for (let n = 1000; n < 1060; n += 1) {
        await insertPr(db, junk.taskId, n, runningRefData);
      }
      const s = await scaffoldTask(db, { withWorker: false });
      const artifactId = await insertPr(db, s.taskId, 7, runningRefData);
      getPullRequestChecks.mockImplementation(({ number }) => {
        if (number === 7) return Promise.resolve(open([failedPipeline]));
        if (number < 1020) {
          return Promise.resolve({ state: "closed", headSha: HEAD, settlements: [] });
        }
        if (number < 1040) return Promise.reject(new Error("provider down"));
        return Promise.resolve(open([failedPipeline], "b".repeat(40)));
      });

      expect(await reconcileMissedCiStatus(db)).toMatchObject({
        candidates: 61,
        applied: 1,
      });
      expect((await refDataOf(db, artifactId)).ci_test_runtime).toBe("failure");
      expect(await settleCounts(db, s.taskId)).toEqual({ events: 1, notices: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it("recovers ordinary H2 CI after PR reconciliation holds H1 without a task-owned H2 push", async () => {
  const { db, pglite } = await createTestDatabase();
  const { armPrReconcile } = await import("@/server/engine/pr-reconcile");
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  const { createPrReconcileJob } = await import("@/server/scheduler/due-work-jobs");
  const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.codeTarget).toBeNull();
    const project = await projectRow(db, s.projectId);
    if (!project.repoUrl || !project.gitProvider) throw new Error("repository missing");
    const h2 = "b".repeat(40);
    const artifactId = await insertPr(db, s.taskId, 42, {
      headSha: HEAD,
      providerId: "10",
      headBranch: "feature",
    });
    await db.transaction((tx) => armPrReconcile(tx, project, { prNumber: 42 }));
    getPullRequestStatus.mockImplementationOnce(async () => {
      for (const action of ["created", "completed"]) {
        await ingestAndDrainForgeFacts(db, {
          project: { ...project, repoUrl: project.repoUrl ?? "", gitProvider: "github" },
          route: "project",
          event: "check_run",
          deliveryId: `h2-${action}`,
          payloadHash: "f".repeat(64),
          payload: {
            action,
            check_run: {
              id: 200,
              name: "Tests",
              status: action === "created" ? "in_progress" : "completed",
              conclusion: action === "completed" ? "failure" : null,
              check_suite: { head_sha: h2, pull_requests: [{ number: 42 }] },
            },
          },
        });
      }
      return {
        id: "10",
        number: 42,
        state: "open",
        headSha: h2,
        headBranch: "feature",
        targetBranch: "main",
        mergeable: true,
        webUrl: "https://github.com/o/r/pull/42",
        mergedAt: null,
        mergeCommitSha: null,
      };
    });
    const job = createPrReconcileJob(db);
    const [item] = await job.claim(db, { limit: 1 });
    if (!item) throw new Error("PR claim missing");
    expect(await executeDueWorkItem(job, item)).toMatchObject({ next: null });
    expect(
      (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0]?.ciReconcileHead,
    ).toBeNull();
    const settlement = gitHubCheckRunSettlement({
      id: 200,
      name: "Tests",
      status: "completed",
      conclusion: "failure",
    });
    getPullRequestChecks.mockResolvedValue(open([settlement], h2));
    await runAggregateRecovery(db, artifactId);
    const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
    expect(artifact?.refData).toMatchObject({ repository, headSha: h2, ci_tests: "failure" });
    expect(artifact?.ciReconcileHead).toBeNull();
    expect(await settleCounts(db, s.taskId)).toMatchObject({ events: 1, notices: 0 });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

async function retryScenario(db: TestDb, provider: "gitlab" | "github") {
  const s = await scaffoldTask(db, { withWorker: false });
  await db.update(projects).set({ gitProvider: provider }).where(eq(projects.id, s.projectId));
  const project = await projectRow(db, s.projectId);
  if (!project.repoUrl) throw new Error("repository missing");
  const branch = "feature/retry";
  const artifactId = await insertPr(db, s.taskId, 42, { headSha: HEAD, headBranch: branch });
  await db.insert(artifacts).values({
    seq: 2,
    id: ulid(),
    taskId: s.taskId,
    type: "branch-pushed",
    title: branch,
    refData: {
      sha: HEAD,
      repository: {
        provider,
        host: new URL(project.repoUrl).host,
        forgeRepoId: project.forgeRepoId ?? "7",
      },
    },
  });
  const { ingestAndDrainForgeFacts } = await import("../helpers/forge-routing");
  let delivery = 0;
  const ingest = (event: string, payload: JsonObject) =>
    ingestAndDrainForgeFacts(db, {
      project: { ...project, repoUrl: project.repoUrl ?? "", gitProvider: provider },
      route: "project",
      event,
      payload,
      deliveryId: `retry-${String(++delivery)}`,
      payloadHash: String(delivery).padStart(64, "0"),
    });
  const check = (name: string, id: number, status: string) => ({
    id,
    name,
    status: status === "running" ? "in_progress" : "completed",
    conclusion: status === "running" ? null : status === "failed" ? "failure" : status,
    details_url: `https://github.com/o/r/actions/runs/123/job/${String(id)}`,
    check_suite: { id: 77, head_sha: HEAD, pull_requests: [{ number: 42 }] },
  });
  const builds = (status: string, offset: number) => [
    { id: offset + 1, name: "test-app", status },
    { id: offset + 2, name: "test-runtime", status },
  ];
  if (provider === "gitlab") {
    await ingest("Pipeline Hook", {
      object_attributes: { id: 46, status: "failed", sha: HEAD, ref: branch },
      builds: builds("failed", 0),
    });
  } else {
    for (const build of builds("failed", 0))
      await ingest("check_run", {
        action: "completed",
        check_run: check(build.name, build.id, "failed"),
      });
  }
  const progress = (name: string, id: number, status: "running" | "success" | "canceled") =>
    provider === "gitlab"
      ? ingest("Job Hook", {
          pipeline_id: 46,
          build_id: id,
          build_name: name,
          build_status: status,
        })
      : ingest("workflow_job", {
          action: status === "running" ? "in_progress" : "completed",
          workflow_job: {
            ...check(name, id, status === "canceled" ? "cancelled" : status),
            run_id: 123,
            run_attempt: 2,
            head_sha: HEAD,
            head_branch: branch,
            check_run_url: `https://api.github.com/repos/o/r/check-runs/${String(id)}`,
          },
        });
  const live = (status: string, offset = 100) => {
    const settlements =
      provider === "gitlab"
        ? [gitLabPipelineSettlement(status, builds(status, offset), 46)]
        : builds(status, offset).map((build) =>
            gitHubCheckRunSettlement(check(build.name, build.id, status)),
          );
    return open(
      settlements.filter((settlement): settlement is CiSettlement => settlement !== null),
    );
  };
  const read = async () => {
    const [artifact] = await db.select().from(artifacts).where(eq(artifacts.id, artifactId));
    if (!artifact) throw new Error("artifact missing");
    return artifact;
  };
  return { taskId: s.taskId, artifactId, progress, live, read };
}

describe.each(["gitlab", "github"] as const)(
  "%s retry recovery through the CI scheduler",
  (provider) => {
    it.each([false, true])(
      "claims job-hook demand and turns two failed gates green, running read=%s",
      async (readRunning) => {
        const { createForgeCiHeadJob } = await import("@/server/integrations/forge/ci-settle");
        const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
        const { derivePrStatus } = await import("@/lib/pr-status");
        const { db, pglite } = await createTestDatabase();
        try {
          const fixture = await retryScenario(db, provider);
          expect((await fixture.read()).ciNextCheckAt).toBeNull();
          expect(derivePrStatus((await fixture.read()).refData, undefined)?.mark).toBe("red");
          const job = createForgeCiHeadJob(db);
          if (readRunning) {
            await fixture.progress("test-app", 101, "running");
            expect(await fixture.read()).toMatchObject({
              ciReconcileHead: null,
              refData: { ci_test_app: "failure", ci_test_runtime: "failure" },
            });
            await fixture.progress("test-runtime", 102, "running");
            getPullRequestChecks.mockResolvedValue(fixture.live("running"));
            const [runningItem] = await job.claim(db, {
              limit: 1,
              now: new Date(Date.now() + 40_000),
            });
            if (!runningItem) throw new Error("immediate retry claim missing");
            expect(runningItem.headSha).toBe(HEAD);
            const runningOutcome = await executeDueWorkItem(job, runningItem);
            expect("next" in runningOutcome && runningOutcome.next).toBeInstanceOf(Date);
            expect(await fixture.read()).toMatchObject({
              ciReconcileHead: null,
              refData: { ci_test_app: "running", ci_test_runtime: "running" },
            });
          }
          await fixture.progress("test-app", 101, "success");
          await fixture.progress("test-runtime", 102, "success");
          const before = await settleCounts(db, fixture.taskId);
          getPullRequestChecks.mockResolvedValue(fixture.live("success"));
          const [item] = await job.claim(db, { limit: 1, now: new Date(Date.now() + 40_000) });
          if (!item) throw new Error("immediate success claim missing");
          expect(item.headSha).toBe(HEAD);
          expect(await executeDueWorkItem(job, item)).toMatchObject({ next: null });
          const artifact = await fixture.read();
          expect(artifact).toMatchObject({
            ciReconcileHead: null,
            ciClaimToken: null,
          });
          expect(artifact.refData).toMatchObject({
            ci_test_app: "success",
            ci_test_runtime: "success",
          });
          expect(artifact.refData).not.toHaveProperty("ci_test_app_err");
          expect(artifact.refData).not.toHaveProperty("ci_test_runtime_err");
          expect(derivePrStatus(artifact.refData, undefined)).toMatchObject({
            mark: "green",
            label: "All checks passing",
          });
          const after = await settleCounts(db, fixture.taskId);
          // One settle event: the GitLab pipeline, or the settled GitHub inventory.
          expect(after.events).toBe(before.events + 1);
          expect(after.notices).toBe(before.notices);
          await fixture.progress("test-app", 101, "success");
          await fixture.progress("test-runtime", 102, "success");
          expect(await job.claim(db, { limit: 1, now: new Date(Date.now() + 40_000) })).toEqual([]);
          expect(await settleCounts(db, fixture.taskId)).toEqual(after);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(["empty", "stale", "in-flight"] as const)(
      "retains demand for %s provider snapshots",
      async (scenario) => {
        const { createForgeCiHeadJob } = await import("@/server/integrations/forge/ci-settle");
        const { forgeCiHeadStates } = await import("@/server/db/schema");
        const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
        const { db, pglite } = await createTestDatabase();
        try {
          const fixture = await retryScenario(db, provider);
          await fixture.progress("test-app", 101, "success");
          await fixture.progress("test-runtime", 102, "success");
          // Job hooks merge ordinary demand; an empty read must not acknowledge
          // a finished pipeline's terminal demand.
          if (scenario === "empty")
            await db.update(forgeCiHeadStates).set({ terminalDemand: true });
          const job = createForgeCiHeadJob(db);
          const [item] = await job.claim(db, { limit: 1, now: new Date(Date.now() + 40_000) });
          if (!item) throw new Error("claim missing");
          getPullRequestChecks.mockImplementationOnce(async () => {
            if (scenario === "in-flight") await fixture.progress("test-app", 201, "running");
            return scenario === "empty"
              ? open([])
              : fixture.live("success", scenario === "stale" ? 0 : 100);
          });
          const outcome = await executeDueWorkItem(job, item);
          // In-flight progress moves demand under the read: a stale read that re-arms the head.
          if (scenario === "in-flight")
            expect(outcome).toMatchObject({ next: expect.any(Date) as Date, preserveRetry: true });
          else expect("next" in outcome && outcome.next).toBeInstanceOf(Date);
          expect(await fixture.read()).toMatchObject({
            ciReconcileHead: null,
            ciClaimToken: null,
          });
          expect((await db.select().from(forgeCiHeadStates))[0]?.dueAt).toBeInstanceOf(Date);
          if (scenario !== "empty")
            expect((await fixture.read()).refData.ci_test_app).toBe("failure");
          await fixture.progress("test-app", 201, "success");
          await fixture.progress("test-runtime", 202, "success");
          getPullRequestChecks.mockResolvedValue(fixture.live("success", 200));
          const nextDue = (await db.select().from(forgeCiHeadStates))[0]?.dueAt;
          if (!nextDue) throw new Error("new progress deadline missing");
          const [next] = await job.claim(db, { limit: 1, now: new Date(nextDue.getTime() + 1) });
          if (!next) throw new Error("new progress claim missing");
          expect(await executeDueWorkItem(job, next)).toMatchObject({ next: null });
          expect((await fixture.read()).ciReconcileHead).toBeNull();
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  },
);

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
