import { POST } from "@/app/api/webhooks/[projectId]/route";
import type { JsonObject } from "@/lib/json-value";
import { encryptAppSecret } from "@/server/app-secrets";
import { setTestDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  pendingAgentInputs,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  taskEffects,
  uploads,
} from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { handleCheckCompleted } from "../helpers/forge-state";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { EFFECT_INTENT_SPECS } from "@/server/task-state/effects/intents";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { and, eq } from "drizzle-orm";
import { createHmac } from "node:crypto";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";

const providerReads = vi.hoisted(() => ({
  logs: vi.fn(() => Promise.resolve({ annotations: [], logText: "error: secret log" })),
}));
vi.mock("@/server/git/provider", async () => ({
  ...(await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider")),
  createGitProviderForProject: vi.fn(() => ({
    getCheckRunDetails: providerReads.logs,
    listFiles: vi.fn(() => Promise.resolve({ files: [], truncated: false })),
    listOpenMergeRequests: vi.fn(() => Promise.resolve([])),
  })),
}));
beforeEach(() => {
  process.env.VITEST = "true";
  providerReads.logs.mockClear();
});
afterEach(() => {
  setTestDb(null);
});
const HEAD = "a".repeat(40);
const SECRET = "signed-ci-state";

async function setup(provider: "github" | "gitlab" = "github") {
  const result = await createTestDatabase();
  const { db } = result;
  setTestDb(db);
  const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
  await db
    .update(projects)
    .set({
      gitProvider: provider,
      repoUrl: `https://${provider}.com/o/r`,
      forgeRepoId: "7",
      webhookSecret: encryptAppSecret(
        { table: "projects", column: "webhook_secret_ciphertext", rowId: s.projectId },
        SECRET,
      ),
    })
    .where(eq(projects.id, s.projectId));
  await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId, plaintext: "t" });
  return { ...result, s };
}
async function hook(
  db: TestDb,
  projectId: string,
  provider: "github" | "gitlab",
  event: string,
  payload: JsonObject,
  deliveryId = crypto.randomUUID(),
) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> =
    provider === "github"
      ? {
          "x-github-event": event,
          "x-github-delivery": deliveryId,
          "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
        }
      : { "x-gitlab-event": event, "x-gitlab-token": SECRET, "x-gitlab-event-uuid": deliveryId };
  const response = await POST(
    new Request(`http://localhost/api/webhooks/${projectId}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    }),
    { params: Promise.resolve({ projectId }) },
  );
  expect(response.status).toBe(200);
  // Admission does not run owner engines; durable fact processing does.
  for (const row of await db.select().from(integrationInboxDeliveries))
    if (row.status === "pending") await processIntegrationDelivery(db, row.id);
}
function githubFailure(prNumber = 42): JsonObject {
  return {
    action: "completed",
    repository: { id: 7, full_name: "o/r", html_url: "https://github.com/o/r" },
    check_run: {
      id: 777,
      name: "Tests",
      status: "completed",
      conclusion: "failure",
      head_sha: HEAD,
      output: { title: "Tests failed", summary: "One assertion failed" },
      check_suite: {
        id: 100,
        head_sha: HEAD,
        head_branch: "feature",
        pull_requests: [{ number: prNumber }],
      },
    },
  };
}
async function assertNoLegacyDelivery(db: TestDb, taskId: string) {
  expect(
    await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, taskId)),
  ).toHaveLength(0);
  expect(await db.select().from(uploads).where(eq(uploads.taskId, taskId))).toHaveLength(0);
  expect(
    (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
      (row) => row.eventType === "SystemInput",
    ),
  ).toHaveLength(0);
  expect(providerReads.logs).not.toHaveBeenCalled();
}

describe("registered CI state facts leave delivery to loops", () => {
  it("applies a signed GitHub failure once without a coordinator notice or log fetch", async () => {
    const { db, pglite, s } = await setup();
    try {
      const id = ulid();
      await db.insert(artifacts).values({
        seq: 1,
        id,
        taskId: s.taskId,
        type: "pr",
        prNumber: 42,
        refData: {
          headSha: HEAD,
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        },
      });
      const deliveryId = crypto.randomUUID();
      await hook(db, s.projectId, "github", "check_run", githubFailure(), deliveryId);
      await hook(db, s.projectId, "github", "check_run", githubFailure(), deliveryId);
      expect(
        (await db.select().from(artifacts).where(eq(artifacts.id, id)))[0]?.refData,
      ).toMatchObject({ ci_tests: "failure", ci_tests_err: "Tests failed" });
      // A GitHub check run settles its gate only; the head's chat settle
      // event comes from the settled commit-check inventory.
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted"))),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.eventClass, "provider_state_fact")),
      ).toMatchObject([
        {
          accountId: s.accountId,
          provider: "github",
          connectionKey: `pat:${s.projectId}`,
          occurrenceId: expect.stringContaining('"core:check_run"') as string,
          decision: "action",
          reason: "state_fact_recorded",
        },
      ]);
      expect(await db.select().from(integrationInbox)).toEqual([]);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([]);
      await assertNoLegacyDelivery(db, s.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("retains the submitted Result when only a raw GitHub failure is available", async () => {
    const { db, pglite, s } = await setup();
    try {
      const branch = "reviewed-43";
      const headSha = "a".repeat(40);
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      await db.update(agents).set({ branchName: branch }).where(eq(agents.id, s.coordinator.id));
      const sourceArtifactId = ulid();
      await db.insert(artifacts).values({
        seq: 2,
        id: sourceArtifactId,
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "commit",
        title: "Reviewed head",
        refData: { branch, sha: headSha, message: "Reviewed head" },
      });
      const attempt = await commitResultSubmission(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: "reviewed-43", summary: "Reviewed Code Result", include: [] },
        repository: {
          kind: "repository_snapshot",
          branch,
          headSha,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
          sourceArtifactId,
        },
      });
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, s.taskId),
            eq(taskEffects.effectKind, "result_publish"),
            eq(taskEffects.target, attempt.attemptId),
          ),
        );
      if (!effect) throw new Error("publication effect missing");
      const intent = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
      const runtime = await createTestRuntime(db, { accountId: s.accountId });
      await db.insert(gitPushRequests).values({
        id: ulid(),
        taskId: s.taskId,
        projectId: s.projectId,
        runtimeId: runtime.runtimeId,
        coordinatorAgentId: s.coordinator.id,
        repoUrl: "https://github.com/o/r",
        forgeRepoId: "7",
        gitProvider: "github",
        defaultBranch: "main",
        branch,
        origin: "publication",
        ownerEffectId: effect.id,
        timeoutSeconds: 60,
        state: "succeeded",
        headSha,
        deadlineAt: new Date(),
        completedAt: new Date(),
      });
      const [item] = await db
        .select({ id: resultItems.id })
        .from(resultItems)
        .where(and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")))
        .limit(1);
      if (!item) throw new Error("reviewed Result primary item missing");
      await db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        primaryItemId: item.id,
        provider: "github",
        providerPullRequestId: "43",
        providerPullRequestNumber: 43,
        providerPullRequestUrl: "https://github.com/o/r/pull/43",
        baseBranch: "main",
        headBranch: branch,
        submittedHeadSha: headSha,
        publicationCommandId: intent.publicationCommandId,
      });
      await db.insert(artifacts).values({
        seq: 3,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR 43",
        refData: {
          headSha,
          providerId: "43",
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        },
        prNumber: 43,
        prUrl: "https://github.com/o/r/pull/43",
      });

      await hook(db, s.projectId, "github", "check_run", githubFailure(43));
      expect(
        (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attempt.attemptId)))[0]
          ?.state,
      ).toBe("submitted");
      expect(
        await db
          .select({ ingress: resultReviews.ingress, actorUserId: resultReviews.actorUserId })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, attempt.attemptId)),
      ).toEqual([]);
      await assertNoLegacyDelivery(db, s.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("settles a signed GitLab pipeline and clears skipped jobs without out-of-loop delivery", async () => {
    const { db, pglite, s } = await setup("gitlab");
    try {
      const id = ulid();
      await db.insert(artifacts).values({
        seq: 4,
        id,
        taskId: s.taskId,
        type: "pr",
        prNumber: 7,
        refData: {
          headSha: HEAD,
          ci_deploy: "running",
          repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        },
      });
      await hook(db, s.projectId, "gitlab", "Pipeline Hook", {
        object_kind: "pipeline",
        project: { id: 7, path_with_namespace: "o/r", web_url: "https://gitlab.com/o/r" },
        object_attributes: { id: 500, status: "failed", ref: "feature", sha: HEAD },
        merge_request: { iid: 7 },
        builds: [
          { id: 21, name: "Tests", status: "failed" },
          { id: 22, name: "deploy", status: "skipped" },
        ],
      });
      const refData = (await db.select().from(artifacts).where(eq(artifacts.id, id)))[0]?.refData;
      expect(refData).toMatchObject({ ci_tests: "failure" });
      expect(refData).not.toHaveProperty("ci_deploy");
      await assertNoLegacyDelivery(db, s.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("deduplicates CI presentation without invoking a legacy decision checkpoint", async () => {
    const { db, pglite, s } = await setup();
    const stageModule = await import("@/server/task-state/effects/webhook-stages");
    const stageSpy = vi.spyOn(stageModule, "advanceWebhookEffectStage");
    try {
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project) throw new Error("project missing");
      await db.insert(artifacts).values({
        seq: 5,
        id: ulid(),
        taskId: s.taskId,
        type: "pr",
        prNumber: 42,
        refData: {
          headSha: HEAD,
          repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
        },
      });
      stageSpy.mockRejectedValueOnce(new Error("checkpoint unavailable"));
      const payload = {
        prNumber: 42,
        headSha: HEAD,
        succeeded: [],
        failed: ["Tests"],
        failedJobs: [{ id: "777", name: "Tests" }],
      };
      await handleCheckCompleted(project, payload);
      expect(stageSpy).not.toHaveBeenCalled();
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "webhook_ci_completion"),
            ),
          ),
      ).toEqual([]);
      await handleCheckCompleted(project, payload);
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "WebhookCheckCompleted"))),
      ).toHaveLength(0);
      await assertNoLegacyDelivery(db, s.taskId);
    } finally {
      stageSpy.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
