import { applyGitPushOutcome } from "@/server/engine/git-push-requests";
import { recordBranchPushArtifact } from "@/server/engine/push";
import { requestResultChangesAs } from "@/server/engine/results/review";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import { forgeCiHeadHasOwnerSql } from "@/server/scheduler/due-owner-liveness";
import { forgeAuthorityFailureKey } from "@/server/git/forge-retry";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { projectLoops } from "@/server/db/schema";
import { taskCodeTargetSchema, type ArtifactRefData } from "@/server/db/json-types";
import {
  agents,
  artifacts,
  projects,
  taskStates,
  runtimes,
  externalFailureCauses,
} from "@/server/db/schema";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import { transferArtifactCiDemand } from "@/server/engine/ci-demand-transfer";
import { projectRepoSelection } from "@/server/engine/repo";
import { GitProviderError } from "@/server/git/errors";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { PullRequestChecks } from "@/server/git/provider-types";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import { readCommitChecksValueSchema } from "@/server/runtime/protocol";
import { createCiDemandTransferJob } from "@/server/scheduler/due-work-jobs";
import { armCiReconcile } from "@/server/scheduler/due-work-producers";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  createTestDatabase,
  destroyTestDatabase,
  instrumentPgliteStatements,
  type TestDb,
} from "../helpers/db";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { scaffoldTask } from "../helpers/fixtures";

const { getPullRequestChecks, inventoryByHead } = vi.hoisted(() => ({
  getPullRequestChecks: vi.fn<() => Promise<PullRequestChecks>>(),
  inventoryByHead: new Map<string, PullRequestChecks>(),
}));
vi.mock("@/server/git/provider", async (original) => ({
  ...(await original<typeof import("@/server/git/provider")>()),
  createGitProviderForProject: () => ({
    getPullRequestTarget: async () => {
      const checks = await getPullRequestChecks();
      inventoryByHead.set(checks.headSha, checks);
      return { state: checks.state, headSha: checks.headSha };
    },
    readCommitChecks: ({ sha }: { sha: string }) =>
      Promise.resolve({
        status: "ok",
        items: [],
        failedJobs: [],
        settlements: inventoryByHead.get(sha)?.settlements ?? [],
      }),
  }),
}));
const now = new Date("2030-01-01T10:00:00Z");
const head = "a".repeat(40);
const repository = { provider: "github" as const, host: "github.com", forgeRepoId: "7" };
const running = { repository, headSha: head, ci_test: "running" };
function required<T>(rows: T[]): T {
  if (!rows[0]) throw new Error("row missing");
  return rows[0];
}
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let task: Awaited<ReturnType<typeof scaffoldTask>>;
let id: string;
const read = async () => required(await db.select().from(artifacts).where(eq(artifacts.id, id)));
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  task = await scaffoldTask(db, { withWorker: false });
  await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, task.projectId));
  vi.spyOn(RuntimeGitProvider.prototype, "getPullRequestTarget").mockImplementation(
    async ({ number }) => {
      const checks = await getPullRequestChecks();
      inventoryByHead.set(checks.headSha, checks);
      return {
        id: "501",
        number,
        state: checks.state,
        headSha: checks.headSha,
        webUrl: "https://github.com/o/r/pull/42",
        mergeable: true,
        targetBranch: "main",
        headBranch: "feature",
        headRepository: { id: "7", fullPath: "o/r" },
        mergeCommitSha: null,
        mergedAt: null,
      };
    },
  );
  vi.spyOn(RuntimeGitProvider.prototype, "readCommitChecks").mockImplementation(({ sha }) =>
    Promise.resolve(
      readCommitChecksValueSchema.parse({
        status: "ok",
        items: [],
        failedJobs: [],
        settlements: inventoryByHead.get(sha)?.settlements ?? [],
      }),
    ),
  );
  id = ulid();
  await db.insert(artifacts).values({
    id,
    taskId: task.taskId,
    type: "pr",
    title: "PR",
    prNumber: 42,
    refData: running,
    ciNextCheckAt: now,
  });
  getPullRequestChecks
    .mockReset()
    .mockResolvedValue({ state: "open", headSha: head, settlements: [] });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});

describe("CI aggregate recovery demand", () => {
  it.each([null, ""])(
    "repairs a %s repository id before CI authority resolution and parks PAT 403 without a wake",
    async (missing) => {
      await armCiReconcile(db, id, head);
      const frozen = required(await db.select().from(forgeCiHeadStates));
      await db
        .update(projects)
        .set({ forgeRepoId: missing })
        .where(eq(projects.id, task.projectId));
      const probe = vi
        .spyOn(RuntimeGitProvider.prototype, "probe")
        .mockResolvedValue({ gitProvider: "github", defaultBranch: "main", repoId: "7" });
      const provider = vi
        .spyOn(RuntimeGitProvider.prototype, "readCommitChecks")
        .mockRejectedValue(new GitProviderError("private response", 403, "forbidden"));
      const { runtimeId } = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
      const job = createForgeCiHeadJob(db);
      const row = required(await job.claim(db, { limit: 1, now }));
      const outcome = await job.run(row);
      await job.complete(row, outcome);
      expect(probe).toHaveBeenCalledOnce();
      expect(provider).toHaveBeenCalledOnce();
      expect(
        required(await db.select().from(projects).where(eq(projects.id, task.projectId)))
          .forgeRepoId,
      ).toBe("7");
      const settled = required(await db.select().from(forgeCiHeadStates));
      expect(settled.dueAt).toBeNull();
      expect(settled.eligibleCheckedAt).toBeNull();
      expect(settled.retryGaveUpAt).toBeInstanceOf(Date);
      expect(
        (await db.select().from(externalFailureCauses)).some(
          (cause) =>
            cause.workKind === "forge_ci_read:readCommitChecks" && cause.blockedAt !== null,
        ),
      ).toBe(true);
      await db.transaction((tx) =>
        mergeCiHeadDemand(tx, {
          authority: frozen.authority,
          sha: "b".repeat(40),
          projectIds: [task.projectId],
        }),
      );
      expect(await job.claim(db, { limit: 5, now })).toEqual([]);
      expect(provider).toHaveBeenCalledOnce();
      expect(
        (
          await db.execute<{ due: boolean }>(
            sql`SELECT ${runtimeRepositoryDemandSql(runtimeId, now)} AS due`,
          )
        ).rows[0]?.due,
      ).toBe(false);
    },
  );
  it("transfers persisted artifact work without calling a provider", async () => {
    const job = createCiDemandTransferJob(db);
    const item = required(await job.claim(db, { limit: 1, now }));
    const outcome = await job.run(item);
    await job.complete(item, outcome);
    expect(outcome).toMatchObject({ next: null });
    expect(getPullRequestChecks).not.toHaveBeenCalled();
    expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
      { headSha: head, generation: 0 },
    ]);
    expect((await read()).ciNextCheckAt).toBeNull();
  });
  it("progress demand is transactional and rejects a different head", async () => {
    await expect(
      db.transaction(async (tx) => {
        await armCiReconcile(tx, id, head);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    await armCiReconcile(db, id, "b".repeat(40));
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    await armCiReconcile(db, id, head);
    const demand = required(await db.select().from(forgeCiHeadStates));
    expect(demand.headSha).toBe(head);
    expect(demand.dueAt).toBeInstanceOf(Date);
    expect(getPullRequestChecks).not.toHaveBeenCalled();
  });
  it("artifact creation produces aggregate demand and rolls back atomically", async () => {
    const nextId = ulid();
    await expect(
      db.transaction(async (tx) => {
        const reservation = await reserveArtifactInsert(tx, {
          taskId: task.taskId,
          projectId: task.projectId,
        });
        await insertArtifact(
          tx,
          {
            id: nextId,
            taskId: task.taskId,
            type: "pr",
            title: "PR",
            prNumber: 43,
            refData: running,
          },
          { reservation },
        );
        expect(await tx.select().from(forgeCiHeadStates)).toHaveLength(1);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    await insertArtifact(db, {
      id: nextId,
      taskId: task.taskId,
      type: "pr",
      title: "PR",
      prNumber: 43,
      refData: running,
    });
    expect(await db.select().from(forgeCiHeadStates)).toHaveLength(1);
  });
});

import type { JsonObject } from "@/lib/json-value";
import {
  codeOwnershipRecords,
  fileBlobs,
  forgeCiHeadStates,
  gitPushRequests,
  events,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  pendingAgentInputs,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  taskEffects,
  tasks,
  uploads,
} from "@/server/db/schema";
import type { CommitChecks, GitProvider } from "@/server/git/provider-types";
import { freezeForgeConnection } from "@/server/integrations/forge/authority";
import {
  demandResultCi,
  mergeCiHeadDemand,
  onCiObserved,
} from "@/server/integrations/forge/ci-demand";
import { CI_PENDING_STALL_MS, createForgeCiHeadJob } from "@/server/integrations/forge/ci-settle";
import {
  forgeCiPayloadSchema,
  type ForgeFrozenAuthority,
} from "@/server/integrations/forge/contracts";
import { forgeAutomationChoices, forgeSeedNormalizationWitnesses } from "../helpers/forge-routing";
import {
  connectForgeAutomation,
  currentForgeConnection,
} from "@/server/integrations/forge/automation";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { setFileStorageForTests } from "@/server/storage";
import { MemoryFileStorage } from "@/server/storage/testing";
import { githubWebhookPayload, gitlabWebhookPayload } from "../helpers/fake-forge-webhooks";
import { ingestAndDrainForgeFacts } from "../helpers/forge-routing";
import { readUploadText } from "../helpers/upload-storage";
import { ciLogFilename } from "@/server/integrations/forge/ci-log";
import type {
  CiArtifactsUpload,
  CiJobArtifacts,
  UploadCiArtifactsInput,
} from "@/server/git/provider-types";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
/* eslint-disable @typescript-eslint/no-restricted-types -- socket test double */
import type WebSocket from "ws";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntityChangeFrameSchema } from "@/lib/task-entity-frame";
import type { TaskEntity } from "@/lib/task-state/entity";
import { taskActivityFromFacts, taskStateMark } from "@/lib/task-state/presentation";
import { resolveTaskCard } from "@/server/engine/task-views";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { parkReviewDormantFixture } from "../helpers/task-review-state";
import { resetServerEnvCache } from "@/env/server";
import { POST as postCiArtifactUpload } from "@/app/api/ci-artifact-upload/[attemptId]/route";
import {
  abandonCiArtifactBlob,
  ciArtifactUploadUrl,
  findCiArtifactBlob,
} from "@/server/integrations/forge/ci-artifact-upload";

/** The provider boundary supplies authoritative inventory; ingress, leases, storage and routing are real. */
describe("forge per-head CI settlement journeys", () => {
  let authority: ForgeFrozenAuthority;
  let inventory: CommitChecks;
  let storage: MemoryFileStorage;
  let provider: "github" | "gitlab";
  const fullLog =
    "setup completed\nFAIL tests/critical.test.ts: expected 2, received 1\n" +
    Array.from(
      { length: 450 },
      (_, index) =>
        `FAIL diagnostic component ${String.fromCharCode(71 + (index % 20))}${String.fromCharCode(71 + Math.floor(index / 20))}: retained in full uploaded log`,
    ).join("\n") +
    "\nfull diagnostic tail";
  let runtimeProvider: typeof import("@/server/git/provider");
  let readChecks: MockInstance<GitProvider["readCommitChecks"]>;
  function failedInventory(attempt = 1): CommitChecks {
    return {
      status: "ok",
      items: [
        {
          kind: "run",
          id: "501",
          attempt,
          name: "tests",
          status: "completed",
          conclusion: "failure",
        },
      ],
      settlements: [
        { kind: "completed", succeeded: [], failed: ["tests"], cleared: [], failedJobs: [] },
      ],
      failedJobs: [{ checkName: "tests", jobId: "501", name: "tests" }],
    };
  }
  async function setupForge(nextProvider: "github" | "gitlab" = "github") {
    provider = nextProvider;
    const host = provider === "github" ? "github.com" : "gitlab.test";
    await db
      .update(projects)
      .set({ gitProvider: provider, repoUrl: `https://${host}/o/r`, forgeRepoId: "7" })
      .where(eq(projects.id, task.projectId));
    await db
      .update(artifacts)
      .set({
        prUrl: `https://${host}/o/r/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
        refData: {
          repository: { provider, host, forgeRepoId: "7" },
          headSha: head,
          headBranch: "b1",
          ci_tests: "running",
        },
      })
      .where(eq(artifacts.id, id));
    const frozen = await freezeForgeConnection(db, {
      accountId: task.accountId,
      projectId: task.projectId,
      provider,
      repository: { host, id: "7", fullPath: "o/r", url: `https://${host}/o/r` },
    });
    if (!frozen) throw new Error("CI fixture authority missing");
    authority = frozen;
    await db.insert(codeOwnershipRecords).values({
      accountId: task.accountId,
      host,
      forgeRepoId: "7",
      commitSha: head,
      kind: "merge",
      taskId: task.taskId,
      evidenceRef: "confirmed-provider-merge",
    });

    const choices = await forgeAutomationChoices(db, task);
    const current = await currentForgeConnection(db, task.projectId);
    if (!current?.repositoryId) throw new Error("Missing forge setup");
    await connectForgeAutomation(
      db,
      {
        projectId: task.projectId,
        ...choices,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: current.repositoryId,
      },
      task.userId,
    );
  }
  beforeEach(async () => {
    inventory = failedInventory();
    storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    runtimeProvider = await import("@/server/git/provider");
    readChecks = vi
      .spyOn(runtimeProvider.RuntimeGitProvider.prototype, "readCommitChecks")
      .mockImplementation(() => Promise.resolve(inventory));
    vi.spyOn(
      runtimeProvider.RuntimeGitProvider.prototype,
      "getPullRequestTarget",
    ).mockImplementation(({ number }) =>
      Promise.resolve({
        id: "501",
        number,
        state: "open",
        webUrl: `https://${authority.repository.host}/o/r/${provider === "github" ? "pull" : "-/merge_requests"}/${String(number)}`,
        mergeable: true,
        targetBranch: "main",
        headBranch: "b1",
        headSha: head,
        headRepository: { id: "7", fullPath: "o/r" },
        mergeCommitSha: null,
        mergedAt: null,
      }),
    );
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails").mockResolvedValue({
      annotations: [],
      logText: fullLog,
      failedStep: { command: "pnpm test", logText: fullLog },
    });
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "listCiJobArtifacts").mockImplementation(
      (jobId) =>
        Promise.resolve({
          scope: `check:${jobId}`,
          artifacts: [],
          totalCount: 0,
          truncated: false,
        }),
    );
    vi.stubEnv("RUNTIME_UPLOAD_ORIGIN", "http://runtime-upload.test");
    resetServerEnvCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetServerEnvCache();
    setFileStorageForTests("local", null);
  });
  const MIB = 1024 * 1024;
  const artifactZip = Buffer.from("PK\x05\x06" + "\0".repeat(18), "binary");
  /** The runtime's side of `uploadCiArtifacts`: streams the zip to the capability URL. */
  function mockArtifacts(
    listing: (jobId: string) => CiJobArtifacts,
    respond: (
      input: UploadCiArtifactsInput,
      post: () => Promise<number>,
    ) => Promise<CiArtifactsUpload> = async (input, post) => {
      expect(await post()).toBe(200);
      return { sizeBytes: artifactZip.length, included: input.artifactIds, omitted: [] };
    },
  ) {
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "listCiJobArtifacts").mockImplementation(
      (jobId) => Promise.resolve(listing(jobId)),
    );
    return vi
      .spyOn(runtimeProvider.RuntimeGitProvider.prototype, "uploadCiArtifacts")
      .mockImplementation((input) =>
        respond(input, async () => {
          const attemptId = new URL(input.uploadUrl).pathname.split("/").at(-1) ?? "";
          const response = await postCiArtifactUpload(
            new Request(input.uploadUrl, {
              method: "POST",
              body: artifactZip,
              headers: {
                "content-length": String(artifactZip.length),
                "x-unc-filename": input.filename,
              },
            }),
            { params: Promise.resolve({ attemptId }) },
          );
          return response.status;
        }),
      );
  }
  const artifact = (id: string, name: string, sizeBytes = 1000, expired = false) => ({
    id,
    name,
    sizeBytes,
    expired,
  });
  async function incoming(event = "check_run", patch: JsonObject = {}) {
    const [project] = await db.select().from(projects).where(eq(projects.id, task.projectId));
    if (!project?.repoUrl) throw new Error("CI project missing");
    let payload: JsonObject;
    if (provider === "gitlab")
      payload = {
        ...gitlabWebhookPayload(event as Parameters<typeof gitlabWebhookPayload>[0], {
          fullName: "o/r",
        }),
        ...patch,
      };
    else if (event === "check_run")
      payload = {
        ...githubWebhookPayload("check_run", {
          fullName: "o/r",
          prNumber: 42,
          headSha: head,
          conclusion: "failure",
        }),
        ...patch,
      };
    else payload = { repository: { id: 7, html_url: project.repoUrl }, ...patch };
    return ingestAndDrainForgeFacts(db, {
      project: { ...project, repoUrl: project.repoUrl, gitProvider: provider },
      route: "project",
      event,
      payload,
      deliveryId: ulid(),
      payloadHash: "a".repeat(64),
    });
  }
  /** A finished check suite: the run-level completion that sets terminal demand. */
  async function completedSuite() {
    return incoming("check_suite", {
      action: "completed",
      check_suite: { id: 700, head_sha: head, status: "completed", conclusion: "failure" },
    });
  }
  async function observe() {
    await db.transaction((tx) =>
      onCiObserved(tx, {
        accountId: task.accountId,
        provider,
        host: authority.repository.host,
        forgeRepoId: "7",
        sha: head,
        prNumber: 42,
      }),
    );
  }
  async function settle() {
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
    const job = createForgeCiHeadJob(db);
    const row = required(await job.claim(db, { limit: 1 }));
    const result = await job.run(row);
    await job.complete(row, result);
    return result;
  }
  async function outcomes() {
    return db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.eventType, `${provider}.ci`));
  }
  async function recordedStateFacts() {
    return db
      .select()
      .from(integrationReceipts)
      .where(
        and(
          eq(integrationReceipts.accountId, task.accountId),
          eq(integrationReceipts.provider, provider),
          eq(integrationReceipts.eventClass, "provider_state_fact"),
          eq(integrationReceipts.decision, "action"),
          eq(integrationReceipts.reason, "state_fact_recorded"),
        ),
      );
  }
  async function wakes() {
    return db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, task.taskId),
          sql`${pendingAgentInputs.integrationDeliveryId} is not null`,
        ),
      );
  }
  async function deliver() {
    const rows = await db
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInbox)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.inboxId, integrationInbox.id),
      )
      .where(eq(integrationInbox.eventType, `${provider}.ci`));
    for (const row of rows) await processIntegrationDelivery(db, row.id);
  }
  it.each(["github", "gitlab"] as const)(
    "produces every enabled %s system seed event through normalization and CI settlement",
    async (nextProvider) => {
      await setupForge(nextProvider);
      await observe();
      await settle();
      const witnesses = await forgeSeedNormalizationWitnesses(nextProvider);
      const produced = new Set([
        ...witnesses.map((row) => row.envelope.type),
        ...(await outcomes()).map((row) => row.eventType),
      ]);
      const { projectSubscriptions } = await import("@/server/db/schema");
      const subscriptions = await db
        .select({
          eventTypes: projectSubscriptions.eventTypes,
          action: projectLoops.action,
        })
        .from(projectSubscriptions)
        .innerJoin(projectLoops, eq(projectSubscriptions.loopId, projectLoops.id))
        .where(
          and(
            eq(projectLoops.projectId, task.projectId),
            eq(projectLoops.enabled, true),
            eq(projectSubscriptions.enabled, true),
          ),
        );
      expect(subscriptions).toHaveLength(15);
      expect(
        subscriptions.filter(
          (row) =>
            row.action === "follow_up" && row.eventTypes.includes(`${nextProvider}.pr.updated`),
        ),
      ).toHaveLength(0);
      expect(
        subscriptions.filter(
          (row) =>
            row.action === "create" && row.eventTypes.includes(`${nextProvider}.review.submitted`),
        ),
      ).toHaveLength(2);
      expect(
        witnesses.some((row) => row.envelope.type === `${nextProvider}.review.submitted`),
      ).toBe(true);
      for (const { eventTypes } of subscriptions)
        for (const event of eventTypes) expect(produced.has(event), event).toBe(true);
    },
  );
  it.each(["total", "partial", "blocked"] as const)(
    "settles a CI details %s with the owned head and preserves CI routing",
    async (mode) => {
      await setupForge();
      const publicCode = "permission_denied";
      const refusal = Object.assign(
        new GitProviderError("private provider detail", 403, "forbidden"),
        { publicCode },
      );
      const details = vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails");
      if (mode === "partial") {
        details.mockResolvedValue({
          annotations: [],
          logText: fullLog,
          componentErrors: [
            {
              component: "testReport",
              publicCode,
              httpStatus: 403,
              message: "Report access denied https://user:password@example.test",
            },
            { component: "trace", publicCode: "unknown" },
          ],
        });
      } else {
        details.mockRejectedValue(refusal);
      }
      if (mode === "blocked") {
        const key = forgeAuthorityFailureKey(authority, "forge_ci_read", "readFailedJobDetails");
        const admission = await externalCauseGate(db, key, { projectId: task.projectId });
        const stored = await recordExternalFailure(db, externalFailureReport(admission, refusal));
        expect(stored?.blockedAt).toBeInstanceOf(Date);
      }
      await incoming();
      await settle();
      await deliver();
      const notices = () =>
        db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
      if (mode === "blocked") {
        expect(details).not.toHaveBeenCalled();
        expect(await notices()).toEqual([]);
      } else {
        expect(details).toHaveBeenCalled();
        expect(await notices()).toMatchObject([
          {
            taskId: task.taskId,
            agentId: task.coordinator.id,
            dedupeKey: `ci-details-failed:${task.taskId}:${head}`,
            payload: {
              type: "SystemExternalFailed",
              operation: "ci_details",
              reason:
                mode === "partial"
                  ? `test report: ${publicFailureReason(publicCode)}. GitHub said (HTTP 403): Report access denied\nCould not read CI details for trace from GitHub`
                  : publicFailureReason(publicCode),
            },
          },
        ]);
      }
      expect(await wakes()).toHaveLength(1);
      expect(await outcomes()).toHaveLength(1);
      expect(await db.select().from(uploads)).toHaveLength(mode === "partial" ? 1 : 0);
      if (mode === "partial") {
        inventory = failedInventory(2);
        await completedSuite();
        await settle();
        expect(await outcomes()).toHaveLength(2);
        expect(await notices()).toHaveLength(1);
      }
    },
  );

  it.each(["summary-only", "combined", "no-job-details"] as const)(
    "carries sanitized check output through settlement to input (%s)",
    async (mode) => {
      await setupForge();
      const title = "Coverage policy failed token=coverage-title-secret";
      const summary =
        "Coverage decreased by 12 percent: minimum required coverage 90 percent token=coverage-summary-secret";
      const fresh = failedInventory();
      if (fresh.status !== "ok") throw new Error("missing inventory");
      inventory = {
        ...fresh,
        failedJobs: mode === "no-job-details" ? [] : fresh.failedJobs,
        settlements: [
          {
            kind: "completed",
            succeeded: [],
            failed: ["tests"],
            cleared: [],
            failedJobs: [],
            errorByCheck: { tests: title },
            outputSummary: summary,
          },
        ],
      };
      vi.spyOn(
        runtimeProvider.RuntimeGitProvider.prototype,
        "getCheckRunDetails",
      ).mockResolvedValue({
        annotations:
          mode === "combined"
            ? [{ path: "src/coverage.ts", line: 9, message: "annotation coverage diagnostic" }]
            : [],
        ...(mode === "combined" ? { logText: "downloaded coverage diagnostic" } : {}),
      });
      const payload = githubWebhookPayload("check_run", {
        fullName: "o/r",
        prNumber: 42,
        headSha: head,
        conclusion: "failure",
      });
      const check = payload.check_run;
      if (!check || typeof check !== "object" || Array.isArray(check))
        throw new Error("missing check");
      await incoming("check_run", { check_run: { ...check, output: { title, summary } } });
      await settle();
      await deliver();
      const inputs = await wakes();
      expect(inputs).toHaveLength(1);
      const text = required(inputs).payload;
      expect(text).toContain("Coverage policy failed");
      expect(text).toContain("minimum required coverage 90 percent");
      expect(text).not.toContain("coverage-title-secret");
      expect(text).not.toContain("coverage-summary-secret");
      expect(text).toContain("redacted");
      if (mode === "combined") {
        expect(text).toContain("src/coverage.ts:9: annotation coverage diagnostic");
        // The log is attached, never quoted.
        expect(text).not.toContain("downloaded coverage diagnostic");
        expect(text).toContain(`upload://${required(await db.select().from(uploads)).id}`);
      }
      expect(await db.select().from(uploads)).toHaveLength(mode === "combined" ? 1 : 0);
    },
  );
  it.each([false, true])(
    "carries sanitized check annotations through settlement to input (log=%s)",
    async (withLog) => {
      await setupForge();
      vi.spyOn(
        runtimeProvider.RuntimeGitProvider.prototype,
        "getCheckRunDetails",
      ).mockResolvedValue({
        annotations: [
          {
            path: "src/check.ts",
            line: 8,
            message: "specific failure diagnostic token=top-secret-ci-token",
          },
        ],
        ...(withLog ? { logText: "ordinary downloaded job log" } : {}),
      });
      await incoming();
      await settle();
      await deliver();
      const inputs = await wakes();
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.payload).toContain("src/check.ts:8: specific failure diagnostic");
      expect(inputs[0]?.payload).not.toContain("top-secret-ci-token");
      expect(inputs[0]?.payload).toContain("token=\\[redacted\\]");
      expect(await db.select().from(uploads)).toHaveLength(withLog ? 1 : 0);
    },
  );
  it.each([false, true])(
    "ordinary external-head artifact recovery requires persisted source metadata (missing=%s)",
    async (missingSource) => {
      await setupForge();
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).codeTarget,
      ).toBeNull();
      expect(await db.select().from(gitPushRequests)).toHaveLength(0);
      const h2 = "b".repeat(40);
      await db
        .update(artifacts)
        .set({
          refData: {
            ...(missingSource ? {} : { repository }),
            providerId: "501",
            headBranch: "b1",
            headSha: h2,
          },
          ciReconcileHead: h2,
        })
        .where(eq(artifacts.id, id));
      inventory = {
        status: "ok",
        items: [
          {
            kind: "run",
            id: "501",
            attempt: 1,
            name: "tests",
            status: "completed",
            conclusion: "failure",
          },
        ],
        failedJobs: [],
        settlements: [
          {
            kind: "completed",
            failed: ["tests"],
            succeeded: [],
            cleared: [],
            failedJobs: [],
            progress: {
              jobs: [{ key: "run/501", name: "tests", id: 501, status: "failure" }],
            },
          },
        ],
      };
      await incoming("workflow_run", {
        workflow_run: {
          id: 901,
          head_sha: h2,
          head_branch: "b1",
          status: "completed",
          conclusion: "failure",
        },
      });
      expect(await settle()).toMatchObject({ next: null });
      if (missingSource) {
        expect((await read()).refData).toEqual({
          providerId: "501",
          headBranch: "b1",
          headSha: h2,
        });
        expect((await read()).ciReconcileHead).toBe(h2);
      } else {
        expect((await read()).refData).toMatchObject({
          repository,
          headSha: h2,
          ci_tests: "failure",
        });
        expect((await read()).ciReconcileHead).toBeNull();
      }
      expect(await db.select().from(resultReviews)).toHaveLength(0);
    },
  );
  it.each(["foreign-id", "not-found"])(
    "refuses unsupported artifact witnesses without provider corroboration: %s",
    async (mode) => {
      await setupForge();
      await db
        .update(artifacts)
        .set({
          refData: { providerId: "501", headSha: head, headBranch: "b1", ci_tests: "running" },
        })
        .where(eq(artifacts.id, id));
      const before = await read();
      const target = vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getPullRequestTarget");
      if (mode === "not-found")
        target.mockRejectedValueOnce(new GitProviderError("PR not found", 404));
      else
        target.mockResolvedValueOnce({
          id: "502",
          number: 42,
          state: "open",
          webUrl: "https://github.com/o/r/pull/42",
          mergeable: true,
          targetBranch: "main",
          headBranch: "b1",
          headSha: head,
          headRepository: { id: "7", fullPath: "o/r" },
          mergeCommitSha: null,
          mergedAt: null,
        });
      await incoming("workflow_run", {
        workflow_run: {
          id: 901,
          head_sha: head,
          head_branch: "b1",
          status: "completed",
          conclusion: "failure",
        },
      });
      expect(await settle()).toMatchObject({ next: null });
      expect((await read()).refData).toEqual(before.refData);
      expect(target).not.toHaveBeenCalled();
      expect(await outcomes()).toHaveLength(1);
    },
  );
  it("publishes one complete log, one settled CI occurrence and one loop wake, preserving replay", async () => {
    await setupForge();
    await incoming();
    expect(await outcomes()).toEqual([]);
    expect(await settle()).toMatchObject({ next: null });
    const rows = await outcomes();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ outcome: "failed", headSha: head });
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("FAIL tests/critical.test.ts");
    expect(JSON.stringify(rows[0]?.payload)).not.toContain("pnpm test");
    const [upload] = await db.select().from(uploads);
    if (!upload) throw new Error("Full CI log missing");
    expect(await readUploadText(db, upload)).toBe(fullLog);
    expect((await db.select().from(fileBlobs))[0]?.state).toBe("live");
    expect(JSON.stringify(rows[0]?.payload)).toContain(`upload://${upload.id}`);
    await deliver();
    expect(await wakes()).toHaveLength(1);
    expect((await wakes())[0]?.payload).toContain(`upload://${upload.id}`);
    expect((await wakes())[0]?.payload.split(`upload://${upload.id}`)).toHaveLength(2);
    expect((await wakes())[0]?.payload.split(`CI failed on ${head}`)).toHaveLength(2);
    await incoming();
    await observe();
    await settle();
    await deliver();
    expect(await outcomes()).toEqual(rows);
    expect(await db.select().from(uploads)).toHaveLength(1);
    expect(await wakes()).toHaveLength(1);
    expect((await db.select().from(forgeCiHeadStates))[0]?.generation).toBe(1);
  });
  it("lists GitLab shared-suite failures once and links every shard's own log (1774)", async () => {
    await setupForge("gitlab");
    const names = ["test-app 4/4", "test-app 3/4", "test-app 2/4", "test-app 1/4", "test-runtime"];
    inventory = {
      status: "ok",
      items: names.map((name, index) => ({
        kind: "job" as const,
        id: String(24218 - index),
        attempt: null,
        name,
        status: "completed" as const,
        conclusion: "failure" as const,
      })),
      settlements: [],
      failedJobs: names.map((name, index) => ({
        checkName: name,
        jobId: String(24218 - index),
        name,
      })),
    };
    const shared = Array.from({ length: 3 }, (_, i) => ({
      suite: "test-app",
      name: `dispatch > shared failure ${String(i)}`,
      file: "tests/integrations/slack-processor.test.ts",
      message: "AssertionError: expected 500 to be 200",
      suiteJobCount: 4,
    }));
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails").mockImplementation(
      (jobId) =>
        Promise.resolve({
          annotations: [],
          logText: `✓ passing line\nlog of job ${jobId}`,
          failedStep: { command: "pnpm test --shard", logText: `log of job ${jobId}` },
          ...(jobId === "24214" ? {} : { failedTests: shared }),
        }),
    );
    await observe();
    expect(await settle()).toMatchObject({ next: null });
    await deliver();
    const text = required(await wakes()).payload;
    const logs = await db.select().from(uploads);
    expect(logs.map((upload) => upload.filename).sort()).toEqual(
      names.map((name, index) => ciLogFilename(name, String(24218 - index))).sort(),
    );
    for (const upload of logs) {
      expect(text.split(`upload://${upload.id}`)).toHaveLength(2);
      expect(await readUploadText(db, upload)).toContain(
        `log of job ${/(\d+)\.log$/.exec(upload.filename)?.[1] ?? ""}`,
      );
    }
    expect(text).toContain(
      "Failed tests (may have failed in any of test-app 1/4, test-app 2/4, test-app 3/4, test-app 4/4):",
    );
    for (const test of shared) expect(text.split(test.name.replace(">", "\\>"))).toHaveLength(2);
    expect(text).not.toContain("pnpm test");
    expect(text).not.toContain("✓");
    expect(text).not.toContain("omitted");
  });
  function jobsInventory(names: string[]): CommitChecks {
    return {
      status: "ok",
      items: names.map((name, index) => ({
        kind: "job" as const,
        id: String(501 + index),
        attempt: null,
        name,
        status: "completed" as const,
        conclusion: "failure" as const,
      })),
      settlements: [],
      failedJobs: names.map((name, index) => ({
        checkName: name,
        jobId: String(501 + index),
        name,
      })),
    };
  }
  it("attaches one repacked zip per GitHub run to each of its jobs and names what it left out", async () => {
    await setupForge();
    inventory = jobsInventory(["unit", "lint"]);
    const upload = mockArtifacts(
      () => ({
        scope: "run:13",
        artifacts: [
          artifact("41", "traces"),
          artifact("42", "coverage", 10, true),
          artifact("43", "videos", 150 * MIB),
          artifact("44", "reports", 20),
        ],
        totalCount: 104,
        truncated: true,
      }),
      async (input, post) => {
        expect(await post()).toBe(200);
        return {
          sizeBytes: artifactZip.length,
          included: input.artifactIds,
          omitted: [{ id: "44", name: "reports", reason: "partial" }],
        };
      },
    );
    await observe();
    expect(await settle()).toMatchObject({ next: null });
    await deliver();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]?.[0]).toMatchObject({
      id: "502",
      scope: "run:13",
      artifactIds: ["41", "44"],
      filename: "ci-artifacts-run-13.zip",
      maxBytes: 100 * MIB,
    });
    const zip = required(
      await db.select().from(uploads).where(eq(uploads.filename, "ci-artifacts-run-13.zip")),
    );
    expect(zip).toMatchObject({ mimeType: "application/zip", taskId: task.taskId });
    const text = required(await wakes()).payload;
    expect(text.split(`upload://${zip.id}`)).toHaveLength(3);
    expect(text).toContain("Artifacts not attached:");
    for (const line of [
      "coverage (lint, unit): expired",
      "videos (lint, unit): too large (150 MiB)",
      "reports (lint, unit): partially omitted",
      "100 more artifacts of run 13 not listed",
    ])
      expect(text).toContain(line);
    expect(await db.select().from(fileBlobs).where(eq(fileBlobs.state, "pending"))).toEqual([]);
  });
  it.each(["list", "upload", "empty", "mismatch"] as const)(
    "keeps a failed or empty artifact %s optional, on its own failure clock, and abandons its blob",
    async (kind) => {
      await setupForge();
      mockArtifacts(
        () => ({
          scope: "run:13",
          artifacts: [artifact("41", "traces")],
          totalCount: 1,
          truncated: false,
        }),
        async (input, post) => {
          if (kind === "upload") throw new GitProviderError("artifact download failed", 502);
          if (kind === "empty")
            return {
              sizeBytes: 0,
              included: [],
              omitted: [{ id: "41", name: "traces", reason: "not_inspected" }],
            };
          expect(await post()).toBe(200);
          return { sizeBytes: artifactZip.length + 1, included: input.artifactIds, omitted: [] };
        },
      );
      if (kind === "list")
        vi.spyOn(
          runtimeProvider.RuntimeGitProvider.prototype,
          "listCiJobArtifacts",
        ).mockRejectedValue(new GitProviderError("listing failed", 502));
      await observe();
      // A runtime wait stamps the head's retry clock; it is no evidence of an artifact read failure.
      const waitedAt = new Date(Date.now() - 20 * 60 * 60 * 1000);
      await db.update(forgeCiHeadStates).set({ retryFirstFailedAt: waitedAt });
      expect(await settle()).toMatchObject({ next: null });
      if (kind === "list" || kind === "upload") {
        const workKind = `forge_ci_read:${kind === "list" ? "listCiJobArtifacts" : "uploadCiArtifacts"}`;
        const cause = required(
          await db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.workKind, workKind)),
        );
        expect(cause.firstFailedAt?.getTime()).toBeGreaterThan(waitedAt.getTime());
      }
      await deliver();
      expect((await db.select().from(uploads)).map((upload) => upload.filename)).toEqual([
        "ci-tests-501.log",
      ]);
      const text = required(await wakes()).payload;
      expect(text).toContain(
        {
          list: "artifacts (tests): download failed",
          upload: "traces (tests): download failed",
          empty: "traces (tests): compressed or encrypted content not inspected",
          mismatch: "traces (tests): download failed",
        }[kind],
      );
      expect(text).not.toContain("· artifacts:");
      const blobs = await db.select().from(fileBlobs);
      expect(blobs.filter((blob) => blob.state === "pending")).toEqual([]);
      expect(blobs.filter((blob) => blob.state === "deleting")).toHaveLength(
        kind === "mismatch" ? 1 : 0,
      );
    },
  );
  it.each(["details", "list", "upload"] as const)(
    "re-arms the settlement when a %s read meets certified-unsent dispatch contention",
    async (kind) => {
      await setupForge();
      const failedTest = {
        suite: "unit",
        name: "critical retry assertion",
        file: "tests/critical.test.ts",
        message: "expected 2, received 1",
      };
      const contention = new UnsentDispatchContentionError("provider dispatch fence", "lock_busy");
      const details = vi
        .spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails")
        .mockResolvedValue({ annotations: [], logText: fullLog, failedTests: [failedTest] });
      const upload = mockArtifacts(() => ({
        scope: "run:13",
        artifacts: [artifact("41", "traces")],
        totalCount: 1,
        truncated: false,
      }));
      if (kind === "details") details.mockRejectedValueOnce(contention);
      if (kind === "list")
        vi.spyOn(
          runtimeProvider.RuntimeGitProvider.prototype,
          "listCiJobArtifacts",
        ).mockRejectedValueOnce(contention);
      if (kind === "upload") upload.mockRejectedValueOnce(contention);
      await observe();
      // An open provider retry episode whose floor has elapsed: contention must not touch it.
      const episode = {
        retryAttempts: 2,
        retryNotBefore: new Date(Date.now() - 60_000),
        retryLastError: "earlier provider failure",
        retryFirstFailedAt: new Date(Date.now() - 600_000),
        retryGaveUpAt: null,
      };
      await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), ...episode });
      const job = createForgeCiHeadJob(db);
      const first = required(await job.claim(db, { limit: 1 }));
      const deferred = await job.run(first);
      await job.complete(first, deferred);
      expect(deferred).toMatchObject({ preserveRetry: true });
      const next = "next" in deferred ? deferred.next : null;
      if (!(next instanceof Date)) throw new Error("contention did not re-arm the head");
      const armed = required(await db.select().from(forgeCiHeadStates));
      expect(armed).toMatchObject({ ...episode, dueAt: next, claimToken: null });
      expect(await outcomes()).toEqual([]);
      expect(await wakes()).toEqual([]);
      expect(
        await db.select().from(events).where(eq(events.eventType, "SystemExternalFailed")),
      ).toEqual([]);
      // No diagnostic operation opens a cause, even with the head's retry clock running.
      expect(
        (await db.select().from(externalFailureCauses)).filter((cause) =>
          [
            "forge_ci_read:readFailedJobDetails",
            "forge_ci_read:listCiJobArtifacts",
            "forge_ci_read:uploadCiArtifacts",
          ].includes(cause.workKind),
        ),
      ).toEqual([]);
      expect(await db.select().from(uploads)).toEqual([]);
      expect(await db.select().from(fileBlobs).where(eq(fileBlobs.state, "pending"))).toEqual([]);

      // The scheduler claims the retry at the persisted deadline, not before it.
      expect(await job.claim(db, { limit: 1, now: new Date(next.getTime() - 1) })).toEqual([]);
      const retry = required(await job.claim(db, { limit: 1, now: next }));
      const settled = await job.run(retry);
      await job.complete(retry, settled);
      expect(settled).toMatchObject({ next: null });
      await deliver();
      const text = required(await wakes()).payload;
      const files = await db.select().from(uploads);
      expect(files.map((file) => file.filename).sort()).toEqual([
        "ci-artifacts-run-13.zip",
        "ci-tests-501.log",
      ]);
      for (const file of files) expect(text).toContain(`upload://${file.id}`);
      expect(text).toContain(failedTest.name);
      expect(text).not.toContain("download failed");
      expect(
        await db.select().from(events).where(eq(events.eventType, "SystemExternalFailed")),
      ).toEqual([]);
    },
  );
  it("bounds every GitLab job's zip by what the notice has left", async () => {
    await setupForge("gitlab");
    inventory = jobsInventory(["a", "b", "c"]);
    const upload = mockArtifacts(
      (jobId) => ({
        scope: `job:${jobId}`,
        artifacts: [artifact(jobId, `job-${jobId}`, 30 * MIB)],
        totalCount: 1,
        truncated: false,
      }),
      async (input, post) => {
        expect(await post()).toBe(200);
        // The repacked size the endpoint recorded, as the runtime reports it.
        await db
          .update(fileBlobs)
          .set({ sizeBytes: 90 * MIB })
          .where(eq(fileBlobs.state, "pending"));
        return { sizeBytes: 90 * MIB, included: input.artifactIds, omitted: [] };
      },
    );
    await observe();
    expect(await settle()).toMatchObject({ next: null });
    await deliver();
    expect(upload.mock.calls.map(([input]) => [input.filename, input.maxBytes])).toEqual([
      ["ci-artifacts-a-501.zip", 100 * MIB],
      ["ci-artifacts-b-502.zip", 100 * MIB],
    ]);
    const text = required(await wakes()).payload;
    expect(text).toContain("job-503 (c): too large (30 MiB)");
    expect(
      (await db.select().from(uploads)).filter((row) => row.mimeType === "application/zip"),
    ).toHaveLength(2);
  });
  it.each(["log", "overflow list"] as const)(
    "fails the settlement without a notice when a %s upload fails, then retries",
    async (kind) => {
      await setupForge();
      if (kind === "overflow list")
        vi.spyOn(
          runtimeProvider.RuntimeGitProvider.prototype,
          "getCheckRunDetails",
        ).mockResolvedValue({
          annotations: [],
          logText: fullLog,
          failedTests: Array.from({ length: 12 }, (_, i) => ({
            suite: "s",
            name: `case ${String(i)}`,
            message: "expected 2, received 1",
          })),
        });
      const put = storage.put.bind(storage);
      let calls = 0;
      vi.spyOn(storage, "put").mockImplementation((...args) =>
        ++calls === (kind === "log" ? 1 : 2)
          ? Promise.reject(new Error("storage unavailable"))
          : put(...args),
      );
      await observe();
      const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
      const job = createForgeCiHeadJob(db);
      await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
      await executeDueWorkItem(job, required(await job.claim(db, { limit: 1 })));
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        retryAttempts: 1,
        generation: 0,
      });
      expect(await outcomes()).toEqual([]);
      expect(await db.select().from(uploads)).toEqual([]);
      const blobs = await db.select().from(fileBlobs);
      expect(blobs.length).toBeGreaterThan(0);
      expect(blobs.every((blob) => blob.state === "deleting")).toBe(true);
      expect(await settle()).toMatchObject({ next: null });
      await deliver();
      expect(await wakes()).toHaveLength(1);
      expect(await db.select().from(uploads)).toHaveLength(kind === "log" ? 1 : 2);
    },
  );
  it("keeps every job log and overflow link through the rendered default seed", async () => {
    await setupForge();
    const names = Array.from({ length: 12 }, (_, i) => `matrix_${String(i + 1)}`);
    inventory = {
      status: "ok",
      items: names.map((name, index) => ({
        kind: "run" as const,
        id: String(600 + index),
        attempt: 1,
        name,
        status: "completed" as const,
        conclusion: "failure" as const,
      })),
      settlements: [
        {
          kind: "completed",
          succeeded: [],
          failed: ["matrix_1"],
          cleared: [],
          failedJobs: [],
          errorByCheck: { matrix_1: "Coverage <b>failed</b> for **all** packages" },
          outputSummary: Array.from(
            { length: 2000 },
            (_, i) => `| pkg_${String(i)} | <cov> *${String(i % 90)}%* #${String(i)} |`,
          ).join("\n"),
        },
      ],
      failedJobs: names.map((name, index) => ({
        checkName: name,
        jobId: String(600 + index),
        name,
      })),
    };
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails").mockImplementation(
      (jobId) =>
        Promise.resolve({
          annotations: Array.from({ length: 30 }, (_, i) => ({
            path: `src/mod_${String(i)}/index_[x].ts`,
            line: i + 1,
            message: `rule_${String(i)}: <unsafe> **markdown** \`code\` | pipe #hash`,
          })),
          logText: `log of job ${jobId}`,
          failedTests: Array.from({ length: 30 }, (_, i) => ({
            suite: "suite_<a>",
            name: `case_${String(i)} > **bold**`,
            file: `tests/case_${String(i)}.test.ts`,
            message: Array.from(
              { length: 30 },
              (_, line) => `at frame_${String(line)} <anon> [x]`,
            ).join("\n"),
          })),
        }),
    );
    await observe();
    expect(await settle()).toMatchObject({ next: null });
    await deliver();
    const payload = forgeCiPayloadSchema.parse(required(await outcomes()).payload);
    const { markdownRenderedLength } =
      await import("@/server/integrations/routing/template-language/render");
    const { CI_NOTICE_MAX_CHARS } = await import("@/server/engine/messages");
    expect(markdownRenderedLength(payload.failureSummary ?? "")).toBeLessThanOrEqual(
      CI_NOTICE_MAX_CHARS,
    );
    const text = required(await wakes()).payload;
    const attached = await db.select().from(uploads);
    expect(attached.every((upload) => upload.taskId === task.taskId)).toBe(true);
    expect(attached.filter((upload) => upload.filename.endsWith(".log"))).toHaveLength(10);
    expect(
      attached
        .filter((upload) => upload.filename.endsWith(".txt"))
        .map((upload) => upload.filename)
        .sort(),
    ).toEqual(["ci-annotations.txt", "ci-check-output.txt", "ci-failed-tests.txt"]);
    for (const upload of attached) expect(text).toContain(`upload://${upload.id}`);
    expect(text).toContain("… 2 more failed jobs (logs not attached)");
    expect(text).not.toMatch(/test report|check run/i);
    const full = (name: string) =>
      readUploadText(db, required(attached.filter((upload) => upload.filename === name)));
    expect(await full("ci-check-output.txt")).toContain("| pkg_1999 |");
    expect((await full("ci-failed-tests.txt")).match(/^suite_<a> › case_\d+/gm)).toHaveLength(30);
    expect((await full("ci-annotations.txt")).match(/^src\/mod_\d+/gm)).toHaveLength(30);
  });
  it("uploads a complete failed-test list larger than the log bound", async () => {
    await setupForge();
    inventory = {
      status: "ok",
      items: [
        {
          kind: "run",
          id: "700",
          attempt: 1,
          name: "suite",
          status: "completed",
          conclusion: "failure",
        },
      ],
      settlements: [],
      failedJobs: [{ checkName: "suite", jobId: "700", name: "suite" }],
    };
    vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails").mockResolvedValue({
      annotations: [],
      logText: "log",
      failedTests: Array.from({ length: 3000 }, (_, i) => ({
        suite: "setup",
        name: `case_${String(i)}`,
        message: `${String(i)}:${"x".repeat(3990)}`,
      })),
    });
    await observe();
    expect(await settle()).toMatchObject({ next: null });
    const list = required(
      (await db.select().from(uploads)).filter(
        (upload) => upload.filename === "ci-failed-tests.txt",
      ),
    );
    const { CI_LOG_UPLOAD_MAX_BYTES } = await import("@/server/integrations/forge/ci-log");
    expect(list.sizeBytes).toBeGreaterThan(CI_LOG_UPLOAD_MAX_BYTES);
    const body = await readUploadText(db, list);
    expect(body.match(/^setup › case_\d+$/gm)).toHaveLength(3000);
    expect(body).toContain("setup › case_0\n");
  });
  it.each([
    { nextProvider: "github", branchFilter: false, conflict: false },
    { nextProvider: "gitlab", branchFilter: false, conflict: false },
    { nextProvider: "github", branchFilter: true, conflict: false },
    { nextProvider: "gitlab", branchFilter: true, conflict: false },
    { nextProvider: "github", branchFilter: true, conflict: true },
    { nextProvider: "gitlab", branchFilter: true, conflict: true },
  ] as const)(
    "routes ownerless CI ($nextProvider, branchFilter=$branchFilter, conflict=$conflict)",
    async ({ nextProvider, branchFilter, conflict }) => {
      await setupForge(nextProvider);
      await db.delete(codeOwnershipRecords);
      await db.delete(artifacts);
      const scope = nextProvider === "github" ? "run:13" : "job:501";
      mockArtifacts(() => ({
        scope,
        artifacts: [artifact("41", "traces")],
        totalCount: 1,
        truncated: false,
      }));
      vi.spyOn(
        runtimeProvider.RuntimeGitProvider.prototype,
        "getCheckRunDetails",
      ).mockResolvedValue({
        annotations: [],
        logText: fullLog,
        failedTests: Array.from({ length: 12 }, (_, i) => ({
          suite: "ownerless",
          name: `ownerless case ${String(i)}`,
          message: "expected 2, received 1",
        })),
      });
      const { createTestRuntime } = await import("../helpers/runtime-fixtures");
      const runtime = await createTestRuntime(db, {
        accountId: task.accountId,
        availableAdapters: [
          {
            id: "claude",
            name: "Claude",
            models: [
              { efforts: [], id: "sonnet" },
              { efforts: [], id: "opus" },
            ],
          },
        ],
      });

      await db.transaction((tx) =>
        createPreparedLoop(
          tx,
          {
            projectId: task.projectId,
            name: "Create failed CI task",
            action: "create",
            runAsUserId: task.userId,
            workflowId: task.workflowId,
            runtimeId: runtime.runtimeId,
            trigger: {
              provider,
              eventTypes: [`${provider}.ci`],
              authorityConfig: {
                via: "pat",
                projectId: task.projectId,
                repository: { host: authority.repository.host, id: authority.repository.id },
              },
              filter: {
                subject: { outcome: "failed", ...(branchFilter ? { branch: "main" } : {}) },
              },
            },
            config: { title: "Investigate CI failure", content: "{payload.failureSummary}" },
          },
          task.userId,
        ),
      );
      const event = provider === "github" ? "workflow_run" : "Pipeline Hook";
      const hook = (branch: string, runId: number): JsonObject =>
        provider === "github"
          ? {
              action: "completed",
              workflow_run: {
                id: runId,
                head_sha: head,
                head_branch: branch,
                status: "completed",
                conclusion: "failure",
              },
            }
          : { object_attributes: { id: runId, sha: head, ref: branch, status: "failed" } };
      await incoming(event, hook("main", 501));
      if (conflict) await incoming(event, hook("feature/other", 502));
      expect(await settle()).toMatchObject({ next: null });
      await deliver();
      const settled = required(await outcomes());
      expect(forgeCiPayloadSchema.parse(settled.payload).branch).toBe(conflict ? null : "main");
      if (conflict) {
        expect(
          await db.select().from(tasks).where(eq(tasks.title, "Investigate CI failure")),
        ).toEqual([]);
        return;
      }
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.inboxId, settled.id)),
      ).toMatchObject([{ decision: "created", reason: null, status: "settled" }]);
      const created = await db
        .select()
        .from(tasks)
        .where(eq(tasks.title, "Investigate CI failure"));
      expect(created).toHaveLength(1);
      const content = required(created).content;
      // The routed task gets the notice's attachments, linked once and never quoted.
      const attached = await db.select().from(uploads);
      const zipName =
        nextProvider === "github" ? "ci-artifacts-run-13.zip" : "ci-artifacts-tests-501.zip";
      expect(
        attached
          .map((upload) => [upload.taskId, upload.filename, upload.mimeType])
          .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
      ).toEqual(
        [
          [required(created).id, zipName, "application/zip"],
          [required(created).id, "ci-failed-tests.txt", "text/plain"],
          [required(created).id, "ci-tests-501.log", "text/plain"],
        ].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
      );
      for (const upload of attached) expect(content.split(`upload://${upload.id}`)).toHaveLength(2);
      expect(content).not.toContain("FAIL tests/critical.test.ts");
      expect(content).not.toContain("Attachment:");
      expect(
        await readUploadText(db, required(attached.filter((u) => u.filename.endsWith(".log")))),
      ).toBe(fullLog);
      expect(
        await readUploadText(
          db,
          required(attached.filter((u) => u.filename === "ci-failed-tests.txt")),
        ),
      ).toContain("ownerless case 11");
      const { ciInventoryFingerprint } = await import("@/server/integrations/forge/ci-aggregate");
      if (inventory.status !== "ok") throw new Error("Settled inventory missing");
      await db
        .update(forgeCiHeadStates)
        .set({ lastFingerprint: ciInventoryFingerprint(inventory.items) });
      await observe();
      await settle();
      await deliver();
      expect(
        await db.select().from(tasks).where(eq(tasks.title, "Investigate CI failure")),
      ).toHaveLength(1);
      expect(await outcomes()).toHaveLength(1);
      inventory = failedInventory(2);
      await observe();
      await settle();
      await deliver();
      expect(
        await db.select().from(tasks).where(eq(tasks.title, "Investigate CI failure")),
      ).toHaveLength(2);
      expect((await db.select().from(forgeCiHeadStates))[0]).toMatchObject({
        generation: 2,
        retryLastError: null,
        dueAt: null,
      });
    },
  );
  it.each(["github", "gitlab"] as const)(
    "settles ambiguous %s ownership with a visible refusal and no retry",
    async (nextProvider) => {
      await setupForge(nextProvider);
      const other = await scaffoldTask(db, {
        accountId: task.accountId,
        userId: task.userId,
        withWorker: false,
      });
      await db.insert(codeOwnershipRecords).values({
        accountId: task.accountId,
        host: authority.repository.host,
        forgeRepoId: "7",
        commitSha: head,
        kind: "merge",
        taskId: other.taskId,
        evidenceRef: "second-confirmed-merge",
      });
      await observe();
      expect(await settle()).toMatchObject({ next: null });
      await deliver();
      const settled = required(await outcomes());
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.inboxId, settled.id)),
      ).toMatchObject([{ decision: "refused", reason: "ambiguous_owner", status: "settled" }]);
      expect((await db.select().from(forgeCiHeadStates))[0]).toMatchObject({
        generation: 1,
        retryLastError: null,
        dueAt: null,
      });
      await observe();
      await settle();
      await deliver();
      expect(await outcomes()).toHaveLength(1);
      expect(await wakes()).toEqual([]);
      expect(await db.select().from(uploads)).toEqual([]);
    },
  );
  it.each(["github", "gitlab"] as const)(
    "settles foreign %s repository ownership with a visible refusal",
    async (nextProvider) => {
      await setupForge(nextProvider);
      await db.delete(codeOwnershipRecords);
      await db.delete(artifacts);
      const other = await scaffoldTask(db, {
        accountId: task.accountId,
        userId: task.userId,
        withWorker: false,
      });
      await db
        .update(projects)
        .set({ forgeRepoId: "8", repoUrl: `https://${authority.repository.host}/other/repository` })
        .where(eq(projects.id, other.projectId));
      await db.insert(codeOwnershipRecords).values({
        accountId: task.accountId,
        host: authority.repository.host,
        forgeRepoId: "7",
        commitSha: head,
        kind: "merge",
        taskId: other.taskId,
        evidenceRef: "confirmed-owner",
      });
      await observe();
      expect(await settle()).toMatchObject({ next: null });
      await deliver();
      const settled = required(await outcomes());
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.inboxId, settled.id)),
      ).toMatchObject([{ decision: "refused", reason: "owner_unauthorized", status: "settled" }]);
      expect((await db.select().from(forgeCiHeadStates))[0]).toMatchObject({
        generation: 1,
        retryLastError: null,
        dueAt: null,
      });
      expect(await db.select().from(uploads)).toEqual([]);
    },
  );
  it.each([true, false])(
    "keeps a cancelled submitted head in review when CI routing is ambiguous (pending=%s)",
    async (pending) => {
      await setupForge();
      const reviewed = await submitReviewed();
      if (!pending) {
        inventory = passedInventory();
        await settle();
        await deliver();
        expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([]);
      }
      const other = await scaffoldTask(db, {
        accountId: task.accountId,
        userId: task.userId,
        withWorker: false,
      });
      await db.insert(codeOwnershipRecords).values({
        accountId: task.accountId,
        host: authority.repository.host,
        forgeRepoId: "7",
        commitSha: head,
        kind: "merge",
        taskId: other.taskId,
        evidenceRef: "second-confirmed-merge",
      });
      inventory = {
        status: "ok",
        items: [
          {
            kind: "workflow_run",
            id: "901",
            attempt: 1,
            name: "cancelled-workflow",
            status: "completed",
            conclusion: "cancelled",
          },
        ],
        settlements: [],
        failedJobs: [],
      };
      await observe();
      expect((await db.select().from(forgeCiHeadStates))[0]?.pendingAttempts).toHaveLength(
        Number(pending),
      );
      expect(await settle()).toMatchObject({ next: null });
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      await deliver();
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(
            eq(
              integrationInboxDeliveries.inboxId,
              (await outcomes()).find(
                (row) => forgeCiPayloadSchema.parse(row.payload).outcome === "cancelled",
              )?.id ?? "",
            ),
          ),
      ).toMatchObject([{ decision: "refused", reason: "ambiguous_owner", status: "settled" }]);
      const reviews = await db.select().from(resultReviews);
      expect(reviews).toHaveLength(0);
      expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([]);
      await observe();
      await settle();
      await deliver();
      expect(await db.select().from(resultReviews)).toEqual(reviews);
      expect(await outcomes()).toHaveLength(pending ? 1 : 2);
      expect(await wakes()).toEqual([]);
    },
  );
  async function setupCoverageForge() {
    await setupForge();
    const { accountIntegrations } = await import("@/server/db/schema");
    const { freezeForgeProjectConnection } = await import("@/server/integrations/forge/authority");
    const { projectRepoSelection } = await import("@/server/engine/repo");
    const integrationId = ulid();
    await db.insert(accountIntegrations).values({
      id: integrationId,
      accountId: task.accountId,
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
      coverage: [{ repoId: "17", fullName: "o/r", key: "o/r" }],
    });
    await db.update(projects).set({ forgeRepoId: "17" }).where(eq(projects.id, task.projectId));
    await db.update(codeOwnershipRecords).set({ forgeRepoId: "17" });
    await db
      .update(artifacts)
      .set({
        refData: {
          ...(await read()).refData,
          repository: { provider: "github", host: "github.com", forgeRepoId: "17" },
        },
      })
      .where(eq(artifacts.id, id));
    const project = required(
      await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, task.projectId)),
    );
    const covered = await freezeForgeProjectConnection(db, project);
    expect(covered).toMatchObject({ repository: { id: "17" }, config: { via: "installation" } });
    if (!covered) throw new Error("coverage missing");
    authority = covered;
    const current = await currentForgeConnection(db, task.projectId);
    const choices = await forgeAutomationChoices(db, task);
    if (!current?.repositoryId) throw new Error("Missing App setup");
    await connectForgeAutomation(
      db,
      {
        projectId: task.projectId,
        ...choices,
        connectionKey: current.connectionKey,
        host: current.host,
        repositoryId: current.repositoryId,
      },
      task.userId,
    );
    await db
      .update(projectLoops)
      .set({ enabled: false })
      .where(eq(projectLoops.projectId, task.projectId));
    await db.transaction((tx) =>
      createPreparedLoop(
        tx,
        {
          projectId: task.projectId,
          name: "Coverage CI followup",
          action: "follow_up",
          runAsUserId: task.userId,
          trigger: {
            provider: "github",
            eventTypes: ["github.ci"],
            authorityConfig: {
              via: "installation",
              integrationId,
              repository: { host: "github.com", id: "17" },
            },
            filter: { subject: { outcome: "failed" } },
          },
          config: {
            ownerResolver: "task_code",
            messages: { "github.ci": "{payload.failureSummary}" },
            afterClose: { mode: "stop", ttlDays: 0 },
          },
        },
        task.userId,
      ),
    );
  }
  it("coverage-only App same-head Result B rearms and receives changes without a hook", async () => {
    await setupCoverageForge();
    const first = await submitReviewed();
    await db.transaction((tx) =>
      mergeCiHeadDemand(tx, { authority, sha: head, projectIds: [task.projectId] }),
    );
    inventory = {
      status: "ok",
      items: [
        {
          kind: "workflow_run",
          id: "901",
          attempt: 1,
          name: "failed-workflow",
          status: "completed",
          conclusion: "failure",
        },
      ],
      settlements: [],
      failedJobs: [],
    };
    await settle();
    await deliver();
    expect(await attemptState(first.attemptId)).toBe("changes_requested");
    const second = await submitReviewed();
    const demand = required(await db.select().from(forgeCiHeadStates));
    expect(demand.pendingAttempts.map((a) => a.attemptId)).toEqual([second.attemptId]);
    expect(demand.dueAt).not.toBeNull();
    await settle();
    await deliver();
    expect(await attemptState(second.attemptId)).toBe("changes_requested");
    expect(await db.select().from(resultReviews)).toHaveLength(2);
    expect(await outcomes()).toHaveLength(2);
  });
  it("coverage-only App missed-hook recovery produces aggregate demand and a wake", async () => {
    await setupCoverageForge();
    getPullRequestChecks.mockResolvedValue({
      state: "open",
      headSha: head,
      settlements: [
        { kind: "completed", succeeded: [], failed: ["tests"], cleared: [], failedJobs: [] },
      ],
    });
    await transferArtifactCiDemand(db, id);
    expect(await db.select().from(forgeCiHeadStates)).toHaveLength(1);
    inventory = {
      status: "ok",
      items: [
        {
          kind: "workflow_run",
          id: "901",
          attempt: 1,
          name: "CI",
          status: "completed",
          conclusion: "failure",
        },
      ],
      settlements: [
        {
          kind: "completed",
          succeeded: [],
          failed: ["aggregate-only"],
          cleared: [],
          failedJobs: [],
        },
      ],
      failedJobs: [],
    };
    expect(await settle()).toMatchObject({ next: null });
    expect((await read()).refData).toHaveProperty("ci_aggregate_only", "failure");
    await deliver();
    expect(await outcomes()).toHaveLength(1);
    expect(await wakes()).toHaveLength(1);
    await noLegacyInputs();
  });
  it.each([
    ...(["github", "gitlab"] as const).flatMap((nextProvider) =>
      ["fork", "replacement"].flatMap((change) =>
        [true, false].flatMap((pending) =>
          ["cancelled", "failed", "pending"].map((mode) => ({
            nextProvider,
            change,
            pending,
            mode,
          })),
        ),
      ),
    ),
  ])(
    "keeps A's Result submitted for B CI ($nextProvider, $change, pending=$pending, $mode)",
    async ({ nextProvider, change, pending, mode }) => {
      await setupForge(nextProvider);
      const reviewed = await submitReviewed();
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).codeTarget,
      ).toBeNull();
      // Retire submission demand on A, then exercise B's pending list and broad scan separately.
      inventory = passedInventory();
      await settle();
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      const { repointProjectRepository } = await import("@/server/git/webhook-setup");
      const { invalidateAgentExecutionTargets } =
        await import("@/server/engine/agent-execution-repo");
      const project = required(
        await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, task.projectId)),
      );
      const url = `https://${authority.repository.host}/o/${change === "fork" ? "fork" : "r"}`;
      const { sealTestSecret } = await import("../helpers/secrets");
      const { gitTokenBinding } = await import("@/lib/sealed-secret");
      const token = await sealTestSecret(
        db,
        task.accountId,
        "replacement-token",
        gitTokenBinding(url),
      );
      expect(
        await repointProjectRepository(
          db,
          project,
          { repoUrl: url, forgeRepoId: "8" },
          () => invalidateAgentExecutionTargets(db, { executionProjectId: task.projectId }),
          token,
        ),
      ).toBe("ok");
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      if (mode === "failed" && pending) {
        const raw = await import("@/server/integrations/forge/artifact-state");
        const currentProject = required(
          await db
            .select(projectRepoSelection())
            .from(projects)
            .where(eq(projects.id, task.projectId)),
        );
        const before: ArtifactRefData = {
          ...(await read()).refData,
          ci_tests: "running",
          ciRun: { pipelineId: 901, jobs: {} },
        };
        await db.update(artifacts).set({ refData: before }).where(eq(artifacts.id, id));
        if (before.repository === undefined) throw new Error("missing frozen source");
        await db.insert(artifacts).values({
          id: ulid(),
          taskId: task.taskId,
          type: "branch-pushed",
          title: "b1",
          refData: { sha: head, branch: "b1", repository: before.repository },
        });
        const progress = {
          pipelineId: 901,
          jobs: [{ key: "tests", name: "tests", id: 901, status: "failure" as const }],
        };
        for (const prNumber of [42, undefined]) {
          const payload = { prNumber, branchRef: "b1", headSha: head, progress };
          for (const core of [
            () =>
              db.transaction((tx) =>
                raw.handleCheckStartedInTransaction(tx, currentProject, {
                  ...payload,
                  running: ["tests"],
                }),
              ),
            () =>
              db.transaction((tx) =>
                raw.handleCheckClearedInTransaction(tx, currentProject, {
                  ...payload,
                  cleared: ["tests"],
                }),
              ),
            () =>
              db.transaction((tx) =>
                raw.handleCheckCompletedInTransaction(tx, currentProject, {
                  ...payload,
                  failed: ["tests"],
                  succeeded: [],
                }),
              ),
            () =>
              db.transaction((tx) =>
                raw.handleCheckCompletedInTransaction(tx, currentProject, {
                  ...payload,
                  failed: [],
                  succeeded: ["tests"],
                }),
              ),
            () =>
              db.transaction((tx) =>
                raw.handleGithubProgressInTransaction(tx, currentProject, {
                  branchRef: "b1",
                  headSha: head,
                  progress,
                }),
              ),
            () =>
              db.transaction((tx) =>
                raw.handleGitlabProgressInTransaction(tx, currentProject, {
                  pipelineId: 901,
                  job: required(progress.jobs),
                }),
              ),
          ]) {
            const outcome = await core();
            expect(outcome.effectIds).toEqual([]);
            expect((await read()).refData).toEqual(before);
          }
        }
        const branch = required(
          await db
            .select()
            .from(artifacts)
            .where(eq(artifacts.type, "branch-pushed"))
            .then((rows) => rows.filter((row) => row.refData.sha === head && row.title === "b1")),
        );
        expect(branch.refData).not.toHaveProperty("ci_tests");
      }
      inventory = {
        status: "ok",
        items: [
          {
            kind: "workflow_run",
            id: "901",
            attempt: 1,
            name: "CI",
            status: "completed",
            conclusion: mode === "cancelled" ? "cancelled" : "failure",
          },
          ...(mode === "pending"
            ? [
                {
                  kind: "run" as const,
                  id: "902",
                  attempt: 1,
                  name: "still-running",
                  status: "in_progress" as const,
                  conclusion: null,
                },
              ]
            : []),
        ],
        settlements:
          mode === "cancelled"
            ? []
            : [
                {
                  kind: "completed",
                  failed: ["tests"],
                  succeeded: [],
                  cleared: [],
                  failedJobs: [],
                },
              ],
        failedJobs: [],
      };
      if (nextProvider === "github" && mode === "failed")
        await incoming("check_run", {
          repository: { id: 8, html_url: url },
          action: "completed",
          check_run: {
            id: 901,
            name: "tests",
            head_sha: head,
            status: "completed",
            conclusion: "failure",
            check_suite: {
              id: 901,
              head_sha: head,
              head_branch: "b1",
              pull_requests: [{ number: 42 }],
            },
          },
        });
      else if (nextProvider === "github")
        await incoming("workflow_run", {
          repository: { id: 8, html_url: url },
          action: "completed",
          workflow_run: {
            id: 901,
            head_sha: head,
            head_branch: "b1",
            status: "completed",
            conclusion: "failure",
          },
        });
      else
        await incoming("Pipeline Hook", {
          project: {
            id: 8,
            web_url: url,
            path_with_namespace: change === "fork" ? "o/fork" : "o/r",
          },
          object_attributes: { id: 901, sha: head, ref: "b1", status: "failed" },
          merge_request: { iid: 42 },
          builds:
            mode === "failed" ? [{ id: 901, name: "tests", stage: "test", status: "failed" }] : [],
        });
      const b = required(
        await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.forgeRepoId, "8")),
      );
      await db
        .update(forgeCiHeadStates)
        .set({
          dueAt: new Date(0),
          pendingAttempts: pending
            ? [{ taskId: task.taskId, projectId: task.projectId, attemptId: reviewed.attemptId }]
            : [],
        })
        .where(eq(forgeCiHeadStates.id, b.id));
      const job = createForgeCiHeadJob(db);
      const claimed = required(
        (await job.claim(db, { limit: 10 })).filter((row) => row.id === b.id),
      );
      const result = await job.run(claimed);
      await job.complete(claimed, result);
      // Without A's pending attempt, B's head links no task (A's artifacts name the old
      // repository), so it never safety-polls.
      expect(result).toMatchObject(
        mode === "pending" && pending ? { next: expect.any(Date) as Date } : { next: null },
      );
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      expect(await db.select().from(resultReviews)).toHaveLength(0);
      expect((await read()).refData.ci_tests).not.toBe("failure");
      // Missed-hook PR recovery has the same frozen source boundary.
      getPullRequestChecks.mockResolvedValue({
        state: "open",
        headSha: head,
        settlements: [
          { kind: "completed", succeeded: [], failed: ["tests"], cleared: [], failedJobs: [] },
        ],
      });
      await transferArtifactCiDemand(db, id);
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      expect(await db.select().from(resultReviews)).toHaveLength(0);
    },
  );
  it.each([false, true])(
    "binds a normal published Result to its exact publication push (foreign=%s)",
    async (foreign) => {
      await setupForge();
      const reviewed = await submitReviewed();
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).codeTarget,
      ).toBeNull();
      if (foreign) {
        await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, task.projectId));
        await incoming("workflow_run", {
          repository: { id: 8 },
          workflow_run: { id: 901, head_sha: head, status: "completed", conclusion: "cancelled" },
        });
      }
      inventory = {
        status: "ok",
        items: [
          {
            kind: "workflow_run",
            id: "901",
            attempt: 1,
            name: "CI",
            status: "completed",
            conclusion: "failure",
          },
        ],
        settlements: [],
        failedJobs: [],
      };
      const row = required(
        await db
          .select()
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.forgeRepoId, foreign ? "8" : "7")),
      );
      await db
        .update(forgeCiHeadStates)
        .set({ dueAt: new Date(0) })
        .where(eq(forgeCiHeadStates.id, row.id));
      const job = createForgeCiHeadJob(db),
        claimed = required(
          (await job.claim(db, { limit: 10 })).filter((entry) => entry.id === row.id),
        );
      expect(await job.run(claimed)).toMatchObject({ next: null });
      expect(await attemptState(reviewed.attemptId)).toBe(
        foreign ? "submitted" : "changes_requested",
      );
      expect(await db.select().from(resultReviews)).toHaveLength(foreign ? 0 : 1);
    },
  );
  it.each([true, false])(
    "keeps an unpublished frozen A Result submitted for B's candidate scan (pending=%s)",
    async (pending) => {
      await setupForge();
      await db
        .update(tasks)
        .set({
          codeTarget: taskCodeTargetSchema.parse({
            kind: "trigger_pr_head",
            repository: {
              provider,
              repoUrl: authority.repository.url,
              forgeRepoId: authority.repository.id,
            },
            branch: "b1",
            baseBranch: "main",
            initialHeadSha: head,
          }),
        })
        .where(eq(tasks.id, task.taskId));
      const reviewed = await submitReviewed(false);
      await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, task.projectId));
      await incoming("workflow_run", {
        repository: { id: 8 },
        workflow_run: { id: 901, head_sha: head, status: "completed", conclusion: "cancelled" },
      });
      const b = required(
        await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.forgeRepoId, "8")),
      );
      await db
        .update(forgeCiHeadStates)
        .set({
          dueAt: new Date(0),
          pendingAttempts: pending
            ? [{ taskId: task.taskId, projectId: task.projectId, attemptId: reviewed.attemptId }]
            : [],
        })
        .where(eq(forgeCiHeadStates.id, b.id));
      inventory = {
        status: "ok",
        items: [
          {
            kind: "workflow_run",
            id: "901",
            attempt: 1,
            name: "CI",
            status: "completed",
            conclusion: "cancelled",
          },
        ],
        settlements: [],
        failedJobs: [],
      };
      const job = createForgeCiHeadJob(db);
      const claimed = required(
        (await job.claim(db, { limit: 10 })).filter((row) => row.id === b.id),
      );
      expect(await job.run(claimed)).toMatchObject({ next: null });
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      expect(await db.select().from(resultReviews)).toHaveLength(0);
    },
  );
  async function seedSuccessfulPush(ownerEffectId?: string) {
    const runtime = await createTestRuntime(db, { accountId: task.accountId });
    const [push] = await db
      .insert(gitPushRequests)
      .values({
        id: ulid(),
        taskId: task.taskId,
        projectId: task.projectId,
        runtimeId: runtime.runtimeId,
        coordinatorAgentId: task.coordinator.id,
        repoUrl: authority.repository.url,
        forgeRepoId: authority.repository.id,
        gitProvider: provider,
        defaultBranch: "main",
        branch: "b1",
        origin: ownerEffectId ? "publication" : "manual",
        ownerEffectId,
        timeoutSeconds: 60,
        state: "succeeded",
        headSha: head,
        deadlineAt: new Date(),
        completedAt: new Date(),
      })
      .returning();
    if (!push) throw new Error("push fixture missing");
    return push;
  }

  async function recordPushedHead() {
    const project = required(
      await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, task.projectId)),
    );
    return recordBranchPushArtifact(db, {
      taskId: task.taskId,
      agentId: task.coordinator.id,
      project,
      repository: {
        provider,
        forgeRepoId: authority.repository.id,
        repoUrl: authority.repository.url,
      },
      branch: "b1",
      headSha: head,
      repositoryHeadAdvance: false,
    });
  }

  function link(attemptId: string) {
    return { taskId: task.taskId, projectId: task.projectId, attemptId };
  }
  async function removePrEvidence() {
    await db.delete(artifacts).where(eq(artifacts.id, id));
  }
  async function replaceAttempt(attempt: { attemptId: string; resultId: string }) {
    await requestResultChangesAs(
      db,
      {
        attemptId: attempt.attemptId,
        resultId: attempt.resultId,
        taskId: task.taskId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: "Please refine this Result",
        commandId: ulid(),
      },
      { feedback: "none" },
    );
    expect(await attemptState(attempt.attemptId)).toBe("changes_requested");
  }
  async function expireHead() {
    await db
      .update(forgeCiHeadStates)
      .set({ createdAt: sql`date_trunc('milliseconds', now()) - interval '23 hours 30 minutes'` });
    expect(await runTasklessExpiry(db, { tables: ["forge_ci_head_states"] })).toMatchObject({
      deleted: 1,
    });
  }
  async function attemptTargets() {
    return (await outcomes()).map(
      ({ payload }) => forgeCiPayloadSchema.parse(payload).settlement?.attempts,
    );
  }
  const outcomeTarget = (attemptId: string) => ({ taskId: task.taskId, attemptId });

  it("only arms submission from an exact, independently authorized remote artifact", async () => {
    await setupForge();
    const artifact = await read();
    // A PR at this SHA in a different immutable repository proves nothing.
    await db
      .update(artifacts)
      .set({
        refData: { ...artifact.refData, repository: { ...repository, forgeRepoId: "8" } },
      })
      .where(eq(artifacts.id, id));
    const attempt = await submitReviewed(false);
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    // A matching branch push cannot lend its authority to the foreign PR.
    expect(await recordPushedHead()).toBe("recorded");
    await db.transaction((tx) =>
      demandResultCi(tx, { ...link(attempt.attemptId), sha: head, prNumber: 42 }),
    );
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      pendingAttempts: [link(attempt.attemptId)],
      prWitnesses: [],
    });
    await replaceAttempt(attempt);
    await db.delete(forgeCiHeadStates);
    await db.delete(artifacts).where(eq(artifacts.type, "branch-pushed"));
    await db.update(artifacts).set({ refData: artifact.refData }).where(eq(artifacts.id, id));
    const second = await submitReviewed(false);
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      pendingAttempts: [link(second.attemptId)],
    });
  });

  it("arms CI from an ordinary push after submission even if a linked task skips PR creation", async () => {
    await setupForge();
    await removePrEvidence();
    await db
      .update(tasks)
      .set({
        codeTarget: taskCodeTargetSchema.parse({
          kind: "trigger_pr_head",
          repository: {
            provider,
            repoUrl: authority.repository.url,
            forgeRepoId: authority.repository.id,
          },
          branch: "b1",
          baseBranch: "main",
          initialHeadSha: head,
        }),
      })
      .where(eq(tasks.id, task.taskId));
    const attempt = await submitReviewed(false);
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    expect(await applyGitPushOutcome(db, await seedSuccessfulPush())).toBe("succeeded");
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      headSha: head,
      pendingAttempts: [link(attempt.attemptId)],
      prWitnesses: [],
    });
  });

  it("arms from a persisted successful push before artifact recording, without routing twice", async () => {
    await setupForge();
    await removePrEvidence();
    await seedSuccessfulPush();
    const attempt = await submitReviewed(false);
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([
      link(attempt.attemptId),
    ]);
    inventory = passedInventory();
    expect(await settle()).toMatchObject({ next: null });
    expect(await attemptTargets()).toEqual([[outcomeTarget(attempt.attemptId)]]);
    expect(await recordPushedHead()).toBe("recorded");
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([]);
    await settle();
    expect(await attemptTargets()).toEqual([[outcomeTarget(attempt.attemptId)]]);
  });

  it("does not re-add a completed attempt on push replay and arms a new attempt at the same SHA", async () => {
    await setupForge();
    await removePrEvidence();
    const first = await submitReviewed(false);
    expect(await recordPushedHead()).toBe("recorded");
    inventory = passedInventory();
    await settle();
    expect(await recordPushedHead()).toBe("exists");
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([]);
    await settle();
    expect(await attemptTargets()).toEqual([[outcomeTarget(first.attemptId)]]);
    await replaceAttempt(first);
    const second = await submitReviewed(false);
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([
      link(second.attemptId),
    ]);
    await settle();
    expect(await outcomes()).toHaveLength(2);
    expect(await attemptTargets()).toContainEqual([outcomeTarget(second.attemptId)]);
  });

  it("re-reading a verified-empty head after push replay routes no outcome", async () => {
    await setupForge();
    await removePrEvidence();
    const attempt = await submitReviewed(false);
    await recordPushedHead();
    inventory = { status: "ok", items: [], settlements: [], failedJobs: [] };
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      inventoryStatus: "empty",
      pendingAttempts: [],
    });
    expect(await recordPushedHead()).toBe("exists");
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([
      link(attempt.attemptId),
    ]);
    expect(await settle()).toMatchObject({ next: null });
    expect(await outcomes()).toEqual([]);
  });

  it("settles a missing commit without coverage or expiry renewal while its attempt is still live", async () => {
    await setupForge();
    const attempt = await submitReviewed(false);
    const before = required(await db.select().from(forgeCiHeadStates));
    expect(before.pendingAttempts).toEqual([link(attempt.attemptId)]);
    inventory = { status: "missing_commit" };
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      dueAt: null,
      pendingAttempts: [],
      coveredDemandRevision: before.coveredDemandRevision,
      inventoryStatus: before.inventoryStatus,
      terminalDemand: before.terminalDemand,
      settledDemand: before.settledDemand,
      generation: before.generation,
      retryLastError: null,
    });
    expect(await outcomes()).toEqual([]);
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    await expireHead();
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    await recordPushedHead();
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([
      link(attempt.attemptId),
    ]);
  });

  it("expires a replaced attempt instead of recreating an ownerless head", async () => {
    await setupForge();
    const attempt = await submitReviewed(false);
    const stored = required(await db.select().from(forgeCiHeadStates));
    await expireHead();
    const fresh = required(await db.select().from(forgeCiHeadStates));
    expect(fresh.id).not.toBe(stored.id);
    expect(fresh.pendingAttempts).toEqual([link(attempt.attemptId)]);
    await replaceAttempt(attempt);
    expect(required(await db.select().from(forgeCiHeadStates)).pendingAttempts).toEqual([
      link(attempt.attemptId),
    ]);
    await expireHead();
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
  });

  it.each([true, false])(
    "preserves webhook scheduling around a replaced attempt (hook first=%s)",
    async (hookFirst) => {
      await setupForge();
      await removePrEvidence();
      await seedSuccessfulPush();
      const attempt = await submitReviewed(false);
      const before = required(await db.select().from(forgeCiHeadStates));
      if (hookFirst) await completedSuite();
      await replaceAttempt(attempt);
      if (!hookFirst) await completedSuite();
      const current = required(await db.select().from(forgeCiHeadStates));
      expect(current).toMatchObject({
        dueAt: expect.any(Date) as Date,
        settledDemand: true,
        terminalDemand: true,
        pendingAttempts: hookFirst ? [link(attempt.attemptId)] : [],
      });
      expect(current.demandRevision).toBeGreaterThan(before.demandRevision);
      if (!hookFirst) {
        // Legacy rows can still carry the obsolete link after demand was armed.
        await db.update(forgeCiHeadStates).set({ pendingAttempts: [link(attempt.attemptId)] });
      }
      expect(
        (
          await db.execute<{ owned: boolean }>(
            sql`SELECT ${forgeCiHeadHasOwnerSql()} AS owned FROM forge_ci_head_states`,
          )
        ).rows,
      ).toEqual([{ owned: false }]);
      inventory = passedInventory();
      expect(await settle()).toMatchObject({ next: null });
      expect(await attemptTargets()).toEqual([[]]);
    },
  );

  async function submitReviewed(published = true) {
    const { updateTaskPolicy } = await import("../helpers/fixtures");
    const { commitResultSubmission } = await import("@/server/engine/results/submission");
    const { agents } = await import("@/server/db/schema");
    await updateTaskPolicy(db, task.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    await db.update(agents).set({ branchName: "b1" }).where(eq(agents.id, task.coordinator.id));
    const sourceArtifactId = ulid();
    await db.insert(artifacts).values({
      id: sourceArtifactId,
      projectId: task.projectId,
      taskId: task.taskId,
      agentId: task.coordinator.id,
      type: "commit",
      title: "Submitted head",
      refData: { branch: "b1", sha: head, message: "Submitted head" },
    });
    const ownerTask = required(await db.select().from(tasks).where(eq(tasks.id, task.taskId)));
    const attempt = await commitResultSubmission(db, {
      taskId: task.taskId,
      projectId: task.projectId,
      coordinatorAgentId: task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: ulid(), summary: "Review this head", include: [] },
      repository: {
        kind: ownerTask.goalTaskId ? "goal_child_snapshot" : "repository_snapshot",
        branch: "b1",
        headSha: head,
        provider,
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
        sourceArtifactId,
      },
    });
    if (published) {
      const effect = required(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, task.taskId),
              eq(taskEffects.effectKind, "result_publish"),
              eq(taskEffects.target, attempt.attemptId),
            ),
          ),
      );
      const { EFFECT_INTENT_SPECS } = await import("@/server/task-state/effects/intents");
      const intent = EFFECT_INTENT_SPECS.result_publish.payloadSchema.parse(effect.payload);
      await seedSuccessfulPush(effect.id);
      const item = required(
        await db
          .select()
          .from(resultItems)
          .where(
            and(eq(resultItems.attemptId, attempt.attemptId), eq(resultItems.role, "primary")),
          ),
      );
      await db.insert(resultAttemptPublications).values({
        id: ulid(),
        projectId: task.projectId,
        taskId: task.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        primaryItemId: item.id,
        provider,
        providerPullRequestId: "501",
        providerPullRequestNumber: 42,
        providerPullRequestUrl: `https://${authority.repository.host}/o/r/${provider === "github" ? "pull" : "-/merge_requests"}/42`,
        baseBranch: "main",
        headBranch: "b1",
        submittedHeadSha: head,
        publicationCommandId: intent.publicationCommandId,
      });
    }
    return attempt;
  }
  async function attemptState(attemptId: string) {
    return required(await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))
      .state;
  }
  async function noLegacyInputs() {
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, task.taskId),
            sql`(${pendingAgentInputs.notificationId} like 'ci-failure:%' or ${pendingAgentInputs.notificationId} like 'provider-result-feedback:%')`,
          ),
        ),
    ).toEqual([]);
  }
  function pendingInventory(attempt = 2): CommitChecks {
    return {
      status: "ok",
      items: [
        { kind: "run", id: "501", attempt, name: "tests", status: "in_progress", conclusion: null },
      ],
      settlements: [{ kind: "running", running: ["tests"] }],
      failedJobs: [],
    };
  }
  function passedInventory(attempt = 2): CommitChecks {
    return {
      status: "ok",
      items: [
        {
          kind: "run",
          id: "501",
          attempt,
          name: "tests",
          status: "completed",
          conclusion: "success",
        },
      ],
      settlements: [
        { kind: "completed", succeeded: ["tests"], failed: [], cleared: [], failedJobs: [] },
      ],
      failedJobs: [],
    };
  }
  function statusInventory(
    revision: number,
    state: "pending" | "failure" | "success",
    pendingSibling = false,
  ): CommitChecks {
    const name = "status:external";
    const settlement =
      state === "pending"
        ? { kind: "running" as const, running: [name] }
        : {
            kind: "completed" as const,
            succeeded: state === "success" ? [name] : [],
            failed: state === "failure" ? [name] : [],
            cleared: [],
            failedJobs: [],
          };
    const progressStatus = state === "pending" ? ("running" as const) : state;
    return {
      status: "ok",
      items: [
        {
          kind: "status",
          id: name,
          attempt: revision,
          name,
          status: state === "pending" ? "in_progress" : "completed",
          conclusion: state === "pending" ? null : state,
        },
        ...(pendingSibling
          ? [
              {
                kind: "run" as const,
                id: "502",
                attempt: 1,
                name: "pending-sibling",
                status: "in_progress" as const,
                conclusion: null,
              },
            ]
          : []),
      ],
      settlements: [
        {
          ...settlement,
          statusRevision: revision,
          progress: { jobs: [{ key: name, id: revision, name, status: progressStatus }] },
        },
        ...(pendingSibling ? [{ kind: "running" as const, running: ["pending-sibling"] }] : []),
      ],
      failedJobs: [],
    };
  }
  it.each([
    ["github", "check_run", "ordinary"],
    ["github", "check_suite", "ordinary"],
    ["github", "workflow_run", "ordinary"],
    ["github", "workflow_job", "ordinary"],
    ["github", "status", "ordinary"],
    ["gitlab", "Pipeline Hook", "merge-train"],
    ["gitlab", "Pipeline Hook", "merged-results"],
    ["gitlab", "Job Hook", "ordinary"],
    ["gitlab", "Build Hook", "ordinary"],
  ] as const)(
    "%s %s (%s) feeds the exact-head aggregate and a single routed failure",
    async (kind, event, pipelineKind) => {
      await setupForge(kind);
      const reviewed = await submitReviewed();
      let patch: JsonObject;
      if (kind === "github") {
        if (event === "status") {
          inventory = statusInventory(70, "failure");
          patch = {
            id: 70,
            sha: head,
            context: "external",
            state: "failure",
            created_at: "2026-10-20T10:00:00Z",
          };
        } else
          patch = {
            action: "completed",
            [event]: {
              id: 70,
              run_id: 71,
              run_attempt: 1,
              name: "tests",
              head_sha: head,
              status: "completed",
              conclusion: "failure",
              pull_requests: [{ number: 42 }],
            },
          };
      } else if (event === "Pipeline Hook")
        patch = {
          object_attributes: {
            id: 70,
            status: "failed",
            sha: "b".repeat(40),
            source_sha: head,
            ref:
              pipelineKind === "merged-results"
                ? "refs/merge-requests/42/merge"
                : "refs/merge-requests/42/train",
          },
          merge_request: { iid: 42, last_commit: { id: head } },
          builds: [{ id: 501, name: "tests", status: "failed" }],
        };
      else
        patch = {
          source_sha: head,
          sha: "b".repeat(40),
          commit: { id: head },
          build_id: 501,
          build_name: "tests",
          build_status: "failed",
          pipeline_id: 70,
          merge_request: { iid: 42, last_commit: { id: head } },
        };
      await incoming(event, patch);
      expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
        { headSha: head, generation: 0 },
      ]);
      const demand = required(await db.select().from(forgeCiHeadStates));
      expect(demand.dueAt).not.toBeNull();
      expect(demand.demandRevision).toBeGreaterThan(0);
      expect(await recordedStateFacts()).toHaveLength(1);
      expect(
        await db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.eventType, `${kind}.ci.state`)),
      ).toEqual([]);
      expect(await outcomes()).toEqual([]);
      expect(await wakes()).toEqual([]);
      if (kind === "gitlab" && event === "Pipeline Hook")
        expect((await db.select().from(forgeCiHeadStates))[0]?.prWitnesses).toEqual([
          { prNumber: 42, pipelineSha: "b".repeat(40) },
        ]);
      await settle();
      await deliver();
      expect(await attemptState(reviewed.attemptId)).toBe("changes_requested");
      expect((await outcomes())[0]).toMatchObject({
        eventClass: "fresh",
        payload: { headSha: head, outcome: "failed" },
      });
      expect(await outcomes()).toHaveLength(1);
      expect(await wakes()).toHaveLength(1);
      if (kind === "gitlab")
        expect(readChecks).toHaveBeenCalledWith({
          sha: head,
          pullRequestNumber: 42,
        });
      await incoming(event, patch);
      await settle();
      await deliver();
      expect(await recordedStateFacts()).toHaveLength(1);
      expect(await outcomes()).toHaveLength(1);
      expect(await wakes()).toHaveLength(1);
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, reviewed.attemptId)),
      ).toHaveLength(1);
      await noLegacyInputs();
    },
  );
  it.each([true, false])(
    "a cancelled workflow without jobs keeps the reviewed head in review after green (published=%s), once on replay",
    async (published) => {
      await setupForge();
      if (!published)
        await db
          .update(tasks)
          .set({
            codeTarget: taskCodeTargetSchema.parse({
              kind: "trigger_pr_head",
              repository: {
                provider,
                repoUrl: authority.repository.url,
                forgeRepoId: authority.repository.id,
              },
              branch: "b1",
              baseBranch: "main",
              initialHeadSha: head,
            }),
          })
          .where(eq(tasks.id, task.taskId));
      const reviewed = await submitReviewed(published);
      inventory = passedInventory(1);
      await settle();
      await deliver();
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      expect((await db.select().from(forgeCiHeadStates))[0]?.pendingAttempts).toEqual([]);
      inventory = {
        status: "ok",
        items: [
          {
            kind: "suite",
            id: "700",
            attempt: 1,
            name: "CI",
            status: "completed",
            conclusion: "cancelled",
          },
          {
            kind: "workflow_run",
            id: "701",
            attempt: 1,
            name: "CI",
            status: "completed",
            conclusion: "cancelled",
          },
        ],
        settlements: [],
        failedJobs: [],
      };
      await incoming("workflow_run", {
        action: "completed",
        workflow_run: {
          id: 701,
          head_sha: head,
          status: "completed",
          conclusion: "cancelled",
          pull_requests: [{ number: 42 }],
        },
      });
      await settle();
      await deliver();
      expect(await wakes()).toEqual([]);
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, reviewed.attemptId)),
      ).toEqual([]);
      const settled = await outcomes();
      expect(settled.map((row) => forgeCiPayloadSchema.parse(row.payload).outcome).sort()).toEqual([
        "cancelled",
        "passed",
      ]);
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        generation: 2,
        lastOutcome: "cancelled",
        inventoryStatus: "cancelled",
      });
      await observe();
      await settle();
      await deliver();
      expect(await wakes()).toEqual([]);
      expect(await outcomes()).toEqual(settled);
      expect(await attemptState(reviewed.attemptId)).toBe("submitted");
      await noLegacyInputs();
    },
  );
  it("suite-only rerun hooks rearm the same SHA and route each failed execution once", async () => {
    await setupForge();
    for (const execution of [1, 2]) {
      for (const status of ["queued", "completed"] as const) {
        const complete = status === "completed";
        inventory = {
          status: "ok",
          items: [
            {
              kind: "suite",
              id: "700",
              attempt: null,
              name: "CI",
              status,
              conclusion: complete ? "failure" : null,
            },
            {
              kind: "run",
              id: String(500 + execution),
              attempt: null,
              name: "tests",
              status,
              conclusion: complete ? "failure" : null,
            },
          ],
          settlements: [],
          failedJobs: [],
        };
        const patch = {
          action: complete ? "completed" : "rerequested",
          check_suite: {
            id: 700,
            head_sha: head,
            status,
            conclusion: complete ? "failure" : null,
            updated_at: `2026-10-24T00:0${execution * 2 + Number(complete)}:00Z`,
          },
        };
        await incoming("check_suite", patch);
        const dueAt = required(await db.select().from(forgeCiHeadStates)).dueAt;
        expect(dueAt).not.toBeNull();
        const job = createForgeCiHeadJob(db);
        const claim = required(
          await job.claim(db, { limit: 1, now: new Date((dueAt?.getTime() ?? 0) + 1) }),
        );
        const result = await job.run(claim);
        await job.complete(claim, result);
        if (!complete) {
          expect(result).toMatchObject({ next: expect.any(Date) as Date });
          continue;
        }
        await deliver();
        expect(await outcomes()).toHaveLength(execution);
        expect(await wakes()).toHaveLength(execution);
        const settled = required(await db.select().from(forgeCiHeadStates));
        expect(settled.generation).toBe(execution);
        expect(settled.dueAt).toBeNull();
        await incoming("check_suite", structuredClone(patch));
        await deliver();
        expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
          demandRevision: settled.demandRevision,
          observationRevision: settled.observationRevision,
          generation: execution,
          dueAt: null,
        });
        expect(await outcomes()).toHaveLength(execution);
        expect(await wakes()).toHaveLength(execution);
      }
    }
    expect(await recordedStateFacts()).toHaveLength(4);
    await noLegacyInputs();
  });
  it("keeps a failed submitted head in review without an eligible follow-up", async () => {
    await setupForge();
    const attempt = await submitReviewed();
    await db.update(projectLoops).set({ enabled: false });
    await settle();
    await deliver();
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await wakes()).toEqual([]);
    expect(await db.select().from(resultReviews)).toEqual([]);
    expect(
      required(await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId))).phase,
    ).toBe("assess");
  });
  /**
   * Fold every `TaskEntityChanged` frame the task publishes from now on into a
   * client cache, the way an open tab does, and keep each folded entity.
   */
  async function recordEntityFrames() {
    const entityRow = async () => {
      const card = await resolveTaskCard(db, task.taskId);
      if (!card) throw new Error("task card missing");
      return card;
    };
    const cache = new TaskEntityCache();
    cache.retainEntities("open tab", [await entityRow()]);
    getTaskEntityStore().evict(task.taskId);
    const folded: { entity: TaskEntity; lazySlices: readonly string[] }[] = [];
    const socket = {
      readyState: 1,
      send(text: string) {
        const parsed = taskEntityChangeFrameSchema.safeParse(JSON.parse(text));
        if (!parsed.success || parsed.data.taskId !== task.taskId) return;
        expect(cache.applyFrame(parsed.data)).toBe("applied");
        const entity = cache.get(task.taskId);
        if (entity) folded.push({ entity, lazySlices: parsed.data.lazySlices });
      },
    } as unknown as WebSocket;
    registerUiTaskSubscriber(task.taskId, socket, "verbose", {
      membershipId: task.membershipId,
      accountId: task.accountId,
      userId: task.userId,
      projectId: task.projectId,
    });
    return { folded, current: entityRow };
  }
  /** GitLab's failed pipeline completion, carrying its failed job as the provider sends it. */
  function failedPipelineHook(): [string, JsonObject] {
    return [
      "Pipeline Hook",
      {
        object_attributes: { id: 302, sha: head, ref: "b1", status: "failed" },
        merge_request: { iid: 42, target_branch: "main" },
        builds: [{ id: 501, name: "tests", status: "failed" }],
      },
    ];
  }
  /** The task visibly handles the failure: CI activity (handoff included) or the coordinator's input. */
  const handlingFailure = (entity: TaskEntity) =>
    taskActivityFromFacts(entity).includes("ci") || entity.agentInputPending;
  async function parkedFailingReview() {
    await setupForge("gitlab");
    await submitReviewed();
    // The head is green and settled before the failure; no started hook precedes it.
    inventory = passedInventory();
    await observe();
    await settle();
    await deliver();
    await parkReviewDormantFixture(db, task.taskId);
    await db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, task.taskId));
    expect(
      required(await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId))),
    ).toMatchObject({ phase: "assess", assessMode: "dormant" });
    inventory = failedInventory(2);
  }
  it("a dormant parked Result handles a failed pipeline in every frame until the coordinator's input commits", async () => {
    try {
      await parkedFailingReview();
      const frames = await recordEntityFrames();
      expect((await frames.current()).ciOutcomeHandoff).toBeNull();

      await incoming(...failedPipelineHook());
      expect(
        required(await db.select().from(artifacts).where(eq(artifacts.id, id))).refData,
      ).toMatchObject({ ci_tests: "failure" });
      // The webhook's own frame carries the red badge and the handoff together.
      const webhookFrames = frames.folded.splice(0);
      const badged = webhookFrames.filter((frame) => frame.lazySlices.includes("artifacts"));
      expect(badged.length).toBeGreaterThan(0);
      expect(badged[0]?.entity.ciOutcomeHandoff).toEqual({ headSha: head, stage: "preparing" });
      expect(webhookFrames.every((frame) => handlingFailure(frame.entity))).toBe(true);

      // The read admits the outcome and routing hands it to the coordinator.
      await settle();
      await deliver();
      const handedOff = frames.folded.splice(0);
      expect(handedOff.map((frame) => frame.entity.ciOutcomeHandoff?.stage)).toContain("sending");
      expect(handedOff.every((frame) => handlingFailure(frame.entity))).toBe(true);
      const current = await frames.current();
      expect(current).toMatchObject({ ciOutcomeHandoff: null, agentInputPending: true });
      expect(handedOff.at(-1)?.entity).toEqual({ ...current, updatedAt: expect.any(Date) as Date });
      expect(await wakes()).toHaveLength(1);
    } finally {
      resetUiHubForTests();
    }
  });
  it("clears the handoff when nothing takes the failure", async () => {
    try {
      await parkedFailingReview();
      await db.update(projectLoops).set({ enabled: false });
      const frames = await recordEntityFrames();
      await incoming(...failedPipelineHook());
      await settle();
      await deliver();
      expect(await wakes()).toEqual([]);
      const current = await frames.current();
      expect(current).toMatchObject({ ciOutcomeHandoff: null, agentInputPending: false });
      // The no-loop settlement repainted the tab: solid amber with the red PR.
      expect(frames.folded.at(-1)?.entity).toEqual({
        ...current,
        updatedAt: expect.any(Date) as Date,
      });
      expect(taskStateMark(current)).toBe("amber");
    } finally {
      resetUiHubForTests();
    }
  });
  it("clears the preparing handoff when the head stops without settling its demand", async () => {
    try {
      await parkedFailingReview();
      const frames = await recordEntityFrames();
      await incoming(...failedPipelineHook());
      expect((await frames.current()).ciOutcomeHandoff?.stage).toBe("preparing");
      // A refused read parks the head with the failure's demand unread.
      readChecks.mockRejectedValue(new GitProviderError("private response", 403, "forbidden"));
      await settle();
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        dueAt: null,
        retryGaveUpAt: expect.any(Date) as Date,
      });
      const current = await frames.current();
      expect(current.ciOutcomeHandoff).toBeNull();
      expect(frames.folded.at(-1)?.entity).toEqual({
        ...current,
        updatedAt: expect.any(Date) as Date,
      });
    } finally {
      resetUiHubForTests();
    }
  });
  it("a parked head drops the preparing handoff and the wake sweep restores it", async () => {
    try {
      await parkedFailingReview();
      const frames = await recordEntityFrames();
      await incoming(...failedPipelineHook());
      expect((await frames.current()).ciOutcomeHandoff?.stage).toBe("preparing");
      await db.update(runtimes).set({ status: "disconnected", activeConnectionId: null });
      const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
      readChecks.mockRejectedValue(new RuntimeRequiredError());
      await settle();
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        dueAt: null,
        retryGaveUpAt: null,
        runtimeUnplaceableSince: expect.any(Date) as Date,
      });
      expect((await frames.current()).ciOutcomeHandoff).toBeNull();
      expect(frames.folded.at(-1)?.entity.ciOutcomeHandoff).toBeNull();
      frames.folded.splice(0);
      const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
      const { wakeParkedCiHeads } = await import("@/server/integrations/forge/ci-settle");
      await wakeParkedCiHeads(db);
      expect((await frames.current()).ciOutcomeHandoff?.stage).toBe("preparing");
      // The open tab is repainted by the sweep's own publication.
      expect(frames.folded.at(-1)?.entity.ciOutcomeHandoff?.stage).toBe("preparing");
    } finally {
      resetUiHubForTests();
    }
  });
  it("backfills the open delivery of each failed head so a deploy keeps sending", async () => {
    const {
      parkReviewDormantFixture: park,
      seedCiOutcomeDelivery,
      seedVerifiedCi,
    } = await import("../helpers/task-review-state");
    await park(db, task.taskId);
    await db
      .update(artifacts)
      .set({
        refData: await seedVerifiedCi(db, task.taskId, { headSha: head, ci_tests: "failure" }),
      })
      .where(eq(artifacts.id, id));
    const open = await seedCiOutcomeDelivery(db, {
      accountId: task.accountId,
      taskId: task.taskId,
      point: false,
    });
    const handoff = async () =>
      (
        await db.transaction((tx) =>
          recomputeTaskEntityFields(tx, task.taskId, {
            entityFields: ["ciOutcomeHandoff"],
            internalFields: [],
          }),
        )
      )?.entity.ciOutcomeHandoff;
    expect(await handoff()).toBeNull();
    const migration = readFileSync(
      path.join(
        process.cwd(),
        "drizzle/migrations/20261117143239_ci_outcome_delivery_backfill/migration.sql",
      ),
      "utf8",
    );
    await db.execute(sql.raw(migration));
    expect(required(await db.select().from(forgeCiHeadStates)).outcomeDeliveryId).toBe(
      open.deliveryId,
    );
    expect(await handoff()).toEqual({ headSha: head, stage: "sending" });
  });
  it("rolls back request-changes together with its routed input", async () => {
    await setupForge();
    const attempt = await submitReviewed();
    const { rollbackBeforeCommit } = await import("../helpers/rollback-before-commit");
    const { RoutingDeferred } = await import("@/server/integrations/routing/settlement");
    const abortDb = rollbackBeforeCommit(db, async (tx) => {
      if ((await tx.select().from(resultReviews)).length === 0) return false;
      expect(await tx.select().from(pendingAgentInputs)).toHaveLength(1);
      throw new RoutingDeferred("test_commit_interrupted");
    });
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    const job = createForgeCiHeadJob(abortDb);
    const row = required(await job.claim(abortDb, { limit: 1 }));
    await job.run(row).catch(() => undefined);
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await wakes()).toEqual([]);
    expect(await db.select().from(resultReviews)).toEqual([]);
    await db.update(integrationInboxDeliveries).set({ dueAt: new Date(0), retryNotBefore: null });
    await deliver();
    expect(await attemptState(attempt.attemptId)).toBe("changes_requested");
    expect(await wakes()).toHaveLength(1);
    expect(await db.select().from(resultReviews)).toHaveLength(1);
  });
  it.each([false, true])(
    "resumes a deferred failure after an unchanged fresh read (legacy occurrence: %s)",
    async (legacyOccurrence) => {
      await setupForge();
      const attempt = await submitReviewed();
      const routing = await import("@/server/integrations/routing/processor");
      const pause = vi.spyOn(routing, "processIntegrationDelivery").mockResolvedValue(undefined);
      await settle();
      pause.mockRestore();
      const headRow = required(await db.select().from(forgeCiHeadStates));
      const outcome = required(await outcomes());
      expect(outcome.occurrenceId.endsWith(`:${headRow.id}`)).toBe(true);
      if (legacyOccurrence) {
        const oldId = outcome.occurrenceId.slice(0, -headRow.id.length - 1);
        await db
          .update(integrationInbox)
          .set({ occurrenceId: oldId })
          .where(eq(integrationInbox.id, outcome.id));
        await db
          .update(integrationReceipts)
          .set({ occurrenceId: oldId })
          .where(eq(integrationReceipts.occurrenceId, outcome.occurrenceId));
      }

      await observe();
      await deliver();
      expect(await attemptState(attempt.attemptId)).toBe("submitted");
      expect(await wakes()).toEqual([]);
      expect(await db.select().from(integrationInboxDeliveries)).toMatchObject([
        { retryLastError: "deferred:ci_inventory_pending", status: "pending" },
      ]);
      const generation = required(await db.select().from(forgeCiHeadStates)).generation;
      await settle();
      expect(required(await db.select().from(forgeCiHeadStates)).generation).toBe(generation);
      expect(await attemptState(attempt.attemptId)).toBe("changes_requested");
      expect(await wakes()).toHaveLength(1);
      expect(await outcomes()).toHaveLength(1);
    },
  );
  async function holdFailedDelivery() {
    const routing = await import("@/server/integrations/routing/processor");
    const pause = vi.spyOn(routing, "processIntegrationDelivery").mockResolvedValue(undefined);
    try {
      await settle();
    } finally {
      pause.mockRestore();
    }
    return required(
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, required(await outcomes()).id)),
    );
  }

  async function ciDeliveryFailures() {
    return db.select().from(events).where(eq(events.eventType, "IntegrationDeliveryFailed"));
  }

  it("retries a CI review that becomes eligible after read-only preparation", async () => {
    await setupForge();
    const attempt = await submitReviewed();
    const queued = await holdFailedDelivery();
    const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
    const forge = getIntegrationProvider(provider);
    const prepare = forge.prepareOwnerInput?.bind(forge);
    if (!prepare) throw new Error("CI preparation hook missing");
    const prepareSpy = vi
      .spyOn(forge, "prepareOwnerInput")
      .mockImplementationOnce(async (tx, input) => {
        // Model the two observed snapshots inside PGlite's single transaction.
        // A stale-witness rollback restores the actual submitted attempt for retry.
        await tx
          .update(resultAttempts)
          .set({ state: "invalidated" })
          .where(eq(resultAttempts.id, attempt.attemptId));
        const prepared = await prepare(tx, input);
        expect(prepared).toBeNull();
        await tx
          .update(resultAttempts)
          .set({ state: "submitted" })
          .where(eq(resultAttempts.id, attempt.attemptId));
        return prepared;
      });
    const locks = await import("@/server/engine/results/review-locks");
    const prelock = vi.spyOn(locks, "prelockResultReviewTransaction");
    await deliver();
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    expect(prelock).toHaveBeenCalledTimes(1);
    expect(prelock.mock.calls.some(([, , options]) => options?.noWait)).toBe(false);
    expect(await attemptState(attempt.attemptId)).toBe("changes_requested");
    expect(await wakes()).toHaveLength(1);
    expect(
      required(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, queued.id)),
      ),
    ).toMatchObject({
      status: "settled",
      decision: "followup",
    });
  });

  it.each([
    "in-loop",
    "inventory exhausted",
    "owner changed",
    "owner changed, then deferred",
  ] as const)("uses the locked CI recipient, not the handoff fan-out (%s)", async (mode) => {
    await setupForge();
    const hub = await import("@/server/ui/hub");
    const publish = vi.spyOn(hub, "publishUiTaskEvent");
    const ownerChanged = mode === "owner changed" || mode === "owner changed, then deferred";
    const exhaustDeferred =
      mode === "inventory exhausted" || mode === "owner changed, then deferred";
    const attempt = await submitReviewed();
    const queued = await holdFailedDelivery();
    const routing = await import("@/server/integrations/routing/processor");
    const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
    if (mode === "in-loop") {
      const hook = vi
        .spyOn(getIntegrationProvider(provider), "onOwnerInput")
        .mockRejectedValue(Object.assign(new Error("test lock conflict"), { code: "55P03" }));
      await deliver();
      expect(hook).toHaveBeenCalledTimes(3);
    } else {
      await observe();
      await deliver();
      expect(
        required(
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, queued.id)),
        ),
      ).toMatchObject({
        status: "pending",
        retryLastError: "deferred:ci_inventory_pending",
        failureOwnerTaskId: task.taskId,
      });
      if (ownerChanged) {
        const spec = getIntegrationProvider(provider).eventTypes[`${provider}.ci`];
        if (!spec?.resolveFollowUpOwner) throw new Error("CI owner resolver missing");
        const { RoutingDeferred } = await import("@/server/integrations/routing/settlement");
        let invalidations = 0;
        let withdraw = false;
        const prepare = vi
          .spyOn(getIntegrationProvider(provider), "prepareOwnerInput")
          .mockImplementation(() => {
            if (exhaustDeferred && invalidations)
              return Promise.reject(new RoutingDeferred("ci_inventory_pending"));
            // Preparation happens after unlocked owner discovery and before revalidation.
            withdraw = true;
            return Promise.resolve(null);
          });
        vi.spyOn(spec, "resolveFollowUpOwner").mockImplementation(() => {
          if (!withdraw) return Promise.resolve({ taskId: task.taskId });
          withdraw = false;
          invalidations++;
          return Promise.resolve(null);
        });
        await db
          .update(integrationInboxDeliveries)
          .set({ dueAt: new Date(0), retryNotBefore: null })
          .where(eq(integrationInboxDeliveries.id, queued.id));
        await deliver();
        expect(prepare).toHaveBeenCalledTimes(exhaustDeferred ? 2 : 3);
        expect(invalidations).toBe(exhaustDeferred ? 1 : 3);
        if (exhaustDeferred) {
          expect(
            required(
              await db
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.id, queued.id)),
            ),
          ).toMatchObject({
            status: "pending",
            retryLastError: "deferred:ci_inventory_pending",
            failureOwnerTaskId: null,
          });
        }
      }
      if (exhaustDeferred) {
        await db
          .update(integrationInboxDeliveries)
          .set({ retryGaveUpAt: new Date() })
          .where(eq(integrationInboxDeliveries.id, queued.id));
        await routing.settleExhaustedRoutingDeliveries(db);
      }
    }
    expect(
      required(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, queued.id)),
      ),
    ).toMatchObject({
      status: "settled",
      decision: "refused",
      failureOwnerTaskId: null,
      reason: exhaustDeferred ? "deferred_exhausted:ci_inventory_pending" : "dead_letter",
    });
    await routing.settleExhaustedRoutingDeliveries(db);
    await deliver();
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await wakes()).toEqual([]);
    expect(await ciDeliveryFailures()).toMatchObject(
      ownerChanged
        ? []
        : [
            {
              taskId: task.taskId,
              source: "system",
              payload: {
                type: "IntegrationDeliveryFailed",
                provider,
                eventType: `${provider}.ci`,
                deliveryId: queued.id,
                reason: mode === "in-loop" ? "dead_letter" : "deferred_exhausted",
              },
            },
          ],
    );
    expect(
      publish.mock.calls
        .filter(([, event]) => event.eventType === "IntegrationDeliveryFailed")
        .map(([, event]) => event.taskId),
    ).toEqual(ownerChanged ? [] : [task.taskId]);
  });

  it("never records a delivery failure on the non-owner listed in the CI settlement", async () => {
    await setupForge();
    const attempt = await submitReviewed();
    const queued = await holdFailedDelivery();
    const nonOwner = await scaffoldTask(db, {
      accountId: task.accountId,
      userId: task.userId,
      withWorker: false,
    });
    const occurrence = required(await outcomes());
    const payload = forgeCiPayloadSchema.parse(occurrence.payload);
    if (!payload.settlement) throw new Error("CI settlement fixture missing");
    await db
      .update(integrationInbox)
      .set({
        payload: {
          ...payload,
          settlement: {
            ...payload.settlement,
            attempts: [{ taskId: nonOwner.taskId, attemptId: attempt.attemptId }],
          },
        },
      })
      .where(eq(integrationInbox.id, occurrence.id));
    const { getIntegrationProvider } = await import("@/server/integrations/routing/registry");
    const hook = vi
      .spyOn(getIntegrationProvider(provider), "onOwnerInput")
      .mockRejectedValue(Object.assign(new Error("test lock conflict"), { code: "55P03" }));
    await deliver();
    expect(hook).toHaveBeenCalledTimes(3);
    await deliver();
    expect(await ciDeliveryFailures()).toMatchObject([
      { taskId: task.taskId, payload: { deliveryId: queued.id, reason: "dead_letter" } },
    ]);
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
  });

  it.each(["live", "parked"] as const)(
    "rearms verified-empty readiness after the expired-dwell job has disarmed (%s review)",
    async (shape) => {
      await setupForge();
      await submitReviewed();
      const { agents, pendingAgentInputs } = await import("@/server/db/schema");
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, task.taskId));
      if (shape === "parked") {
        const { applyDormancyPark } = await import("@/server/task-state/seams/dormancy");
        const anchor = new Date(Date.now() - 180_000);
        await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, task.taskId));
        expect(
          await applyDormancyPark(db, {
            taskId: task.taskId,
            now: new Date(Date.now() - 170_000),
            anchor,
            agents: await db.select().from(agents).where(eq(agents.taskId, task.taskId)),
          }),
        ).toMatchObject({ parked: true });
        expect(
          required(await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId)))
            .assessMode,
        ).toBe("dormant");
      }
      const { runReviewNotificationJob, maybeNotifyTaskReview } =
        await import("@/server/engine/review-notify");
      const review = await import("@/server/engine/review-notify");
      const { claimDueRows, completeDueRow, dueWorkOutcome } =
        await import("@/server/scheduler/due-work");
      const { reviewNotifyColumns } = await import("@/server/scheduler/due-work-columns");
      const past = new Date(Date.now() - 120_000);
      await db
        .update(taskStates)
        .set({ phaseChangedAt: past })
        .where(eq(taskStates.taskId, task.taskId));
      await db.update(resultAttemptPublications).set({ createdAt: past });
      await db
        .update(tasks)
        .set({ reviewNotifyDueAt: new Date(0) })
        .where(eq(tasks.id, task.taskId));
      const job = required(
        await claimDueRows(db, { ...reviewNotifyColumns, limit: 1, leaseMs: 30_000 }),
      );
      const outcome = await runReviewNotificationJob(db, job);
      expect(outcome).toBeNull();
      await completeDueRow(db, {
        ...reviewNotifyColumns,
        id: job.id,
        token: job.reviewNotifyClaimToken ?? "",
        outcome: dueWorkOutcome(outcome),
      });
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).reviewNotifyDueAt,
      ).toBeNull();
      inventory = { status: "ok", items: [], settlements: [], failedJobs: [] };
      // Simulate interruption of the immediate action; durable demand must suffice.
      const notify = vi.spyOn(review, "maybeNotifyTaskReview").mockResolvedValue(false);
      await settle();
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).reviewNotifyDueAt,
      ).not.toBeNull();
      notify.mockRestore();
      const rearmed = required(
        await claimDueRows(db, { ...reviewNotifyColumns, limit: 1, leaseMs: 30_000 }),
      );
      await runReviewNotificationJob(db, rearmed);
      const notified = required(
        await db.select().from(tasks).where(eq(tasks.id, task.taskId)),
      ).ciGreenNotifiedAt;
      expect(notified).not.toBeNull();
      // The winning claim commits the preview reminder, parked or not.
      const previewNudges = () =>
        db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, task.taskId),
              eq(pendingAgentInputs.kind, "run_dev_server_nudge"),
            ),
          );
      expect(await previewNudges()).toEqual([
        expect.objectContaining({ targetAgentId: task.coordinator.id }),
      ]);
      await settle();
      expect(await maybeNotifyTaskReview(db, task.taskId, new Date())).toBe(false);
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).ciGreenNotifiedAt,
      ).toEqual(notified);
      expect(await previewNudges()).toHaveLength(1);
      expect(await outcomes()).toEqual([]);
    },
  );
  it.each(["empty", "passed"] as const)(
    "%s settlement publishes readiness and preserves the idle coordinator",
    async (status) => {
      await setupForge();
      await submitReviewed();
      await db
        .update(projects)
        .set({ memoryEnabled: false })
        .where(eq(projects.id, task.projectId));
      const { agents } = await import("@/server/db/schema");
      const { createTestRuntime } = await import("../helpers/runtime-fixtures");
      const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: task.accountId,
      });

      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID(), pid: 4242 })
        .where(eq(agents.id, task.coordinator.id));
      const coordinator = required(
        await db.select().from(agents).where(eq(agents.id, task.coordinator.id)),
      );
      if (!coordinator.lastLifecycleEventId) throw new Error("coordinator lifecycle missing");
      await db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.taskId,
          agentId: coordinator.id,
          dedupeKey: ulid(),
          previousLifecycleEventId: coordinator.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleReconciled",
            agentId: coordinator.id,
            runtimeId,
            executionGeneration: coordinator.executionGeneration,
            spawnIncarnationId: coordinator.turnIncarnationId ?? crypto.randomUUID(),
            state: "idle",
            pid: 4242,
            turnEpoch: coordinator.turnEpoch,
            runtimeObservedState: "idle",
            runtimeObservedAt: new Date().toISOString(),
            runtimeObservedTurnEpoch: coordinator.turnEpoch,
          },
        }),
      );
      inventory =
        status === "empty"
          ? { status: "ok", items: [], settlements: [], failedJobs: [] }
          : passedInventory(1);
      if (status === "empty") {
        await settle();
        expect(
          required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))),
        ).toMatchObject({
          ciGreenNotifiedAt: null,
          dormantReleasedAt: null,
        });
        const { runReviewNotificationJob } = await import("@/server/engine/review-notify");
        const { claimDueRows, completeDueRow, dueWorkOutcome } =
          await import("@/server/scheduler/due-work");
        const { reviewNotifyColumns } = await import("@/server/scheduler/due-work-columns");
        const notification = required(await claimDueRows(db, { ...reviewNotifyColumns, limit: 1 }));
        const deadline = await runReviewNotificationJob(db, notification);
        expect(deadline).toBeInstanceOf(Date);
        if (!(deadline instanceof Date)) throw new Error("no-CI dwell deadline missing");
        expect(deadline.getTime()).toBeGreaterThan(Date.now());
        await completeDueRow(db, {
          ...reviewNotifyColumns,
          id: notification.id,
          token: notification.reviewNotifyClaimToken ?? "",
          outcome: dueWorkOutcome(deadline),
        });
        const past = new Date(Date.now() - 120_000);
        await db
          .update(taskStates)
          .set({ phaseChangedAt: past })
          .where(eq(taskStates.taskId, task.taskId));
        await db.update(resultAttemptPublications).set({ createdAt: past });
      }
      await settle();
      const ready = required(await db.select().from(tasks).where(eq(tasks.id, task.taskId)));
      expect(ready.ciGreenNotifiedAt).not.toBeNull();
      expect(ready.dormantReleasedAt).toBeNull();
      expect(
        required(await db.select().from(agents).where(eq(agents.id, task.coordinator.id))),
      ).toMatchObject({ state: "idle", pid: 4242 });
      await settle();
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).dormantReleasedAt,
      ).toEqual(ready.dormantReleasedAt);
      expect(await wakes()).toEqual([]);
    },
  );
  async function initializeInventoryReadiness() {
    const { readFile } = await import("node:fs/promises");
    const migration = await readFile(
      "drizzle/migrations/20261103151543_initialize_ci_inventory/migration.sql",
      "utf8",
    );
    await db.execute(sql.raw(migration));
  }
  it.each(["passed", "empty"] as const)(
    "initializes a pre-deployment settled head and reaches %s readiness",
    async (status) => {
      await setupForge();
      await submitReviewed();
      const past = new Date(Date.now() - 120_000);
      await db
        .update(taskStates)
        .set({ phaseChangedAt: past })
        .where(eq(taskStates.taskId, task.taskId));
      await db.update(resultAttemptPublications).set({ createdAt: past });
      await db
        .update(artifacts)
        .set({ ciNextCheckAt: null, ciReconcileHead: null })
        .where(eq(artifacts.id, id));
      await db.update(forgeCiHeadStates).set({
        generation: 1,
        lastOutcome: "passed",
        pendingAttempts: [],
        dueAt: null,
        inventoryStatus: null,
        coveredDemandRevision: null,
      });
      const { readReviewReadiness } = await import("@/server/engine/review-notify");
      expect(await readReviewReadiness(db, task.taskId, past, new Date())).toBe(false);
      await initializeInventoryReadiness();
      inventory =
        status === "empty"
          ? { status: "ok", items: [], settlements: [], failedJobs: [] }
          : passedInventory(1);
      const job = createForgeCiHeadJob(db);
      const claimed = required(await job.claim(db, { limit: 1 }));
      const outcome = await job.run(claimed);
      await job.complete(claimed, outcome);
      expect(await readReviewReadiness(db, task.taskId, past, new Date())).toBe(true);
      expect(
        required(await db.select().from(tasks).where(eq(tasks.id, task.taskId))).ciGreenNotifiedAt,
      ).not.toBeNull();
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        inventoryStatus: status,
        dueAt: null,
      });
    },
  );
  it("initialization preserves genuine retry floors, gave-up state and initialized rows", async () => {
    await setupForge();
    const floor = new Date("2099-01-01T00:00:00Z");
    for (const sha of [head, "b".repeat(40), "c".repeat(40)])
      await db.transaction((tx) =>
        mergeCiHeadDemand(tx, { authority, sha, projectIds: [task.projectId] }),
      );
    await db.update(forgeCiHeadStates).set({
      dueAt: null,
      retryAttempts: 7,
      retryNotBefore: floor,
      retryLastError: "provider unavailable",
      retryFirstFailedAt: new Date(0),
    });
    await db
      .update(forgeCiHeadStates)
      .set({ retryGaveUpAt: new Date(0) })
      .where(eq(forgeCiHeadStates.headSha, "b".repeat(40)));
    await db
      .update(forgeCiHeadStates)
      .set({ inventoryStatus: "passed", coveredDemandRevision: 1 })
      .where(eq(forgeCiHeadStates.headSha, "c".repeat(40)));
    const before = await db.select().from(forgeCiHeadStates);
    await initializeInventoryReadiness();
    for (const row of await db.select().from(forgeCiHeadStates)) {
      const previous = required(before.filter((old) => old.id === row.id));
      if (row.inventoryStatus === "passed") expect(row).toEqual(previous);
      else {
        expect(row).toMatchObject({
          dueAt: floor,
          retryAttempts: 7,
          retryNotBefore: floor,
          retryLastError: previous.retryLastError,
          retryFirstFailedAt: previous.retryFirstFailedAt,
          retryGaveUpAt: previous.retryGaveUpAt,
          demandRevision: previous.demandRevision + 1,
        });
      }
    }
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 10 })).toEqual([]);
  });
  it("initialization fences an already claimed read without losing the fresh deadline", async () => {
    await setupForge();
    await observe();
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    const job = createForgeCiHeadJob(db);
    const claim = required(await job.claim(db, { limit: 1 }));
    await initializeInventoryReadiness();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const outcome = await job.run(claim);
    expect(outcome).toMatchObject({ next: expect.any(Date) as Date, preserveRetry: true });
    await job.complete(claim, outcome);
    const current = required(await db.select().from(forgeCiHeadStates));
    expect(current).toMatchObject({
      inventoryStatus: null,
      claimToken: null,
      demandRevision: claim.demandRevision + 1,
    });
    expect(current.dueAt).not.toBeNull();
    expect(await job.claim(db, { limit: 1 })).toHaveLength(1);
  });
  it("reopen rearms an already settled artifact head without provider I/O", async () => {
    await setupForge();
    inventory = passedInventory(1);
    await observe();
    await settle();
    const before = required(await db.select().from(forgeCiHeadStates));
    expect(before.dueAt).toBeNull();
    readChecks.mockClear();
    const state = required(
      await db.select().from(taskStates).where(eq(taskStates.taskId, task.taskId)),
    );
    const closed = await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: task.taskId,
        dedupeKey: ulid(),
        source: "user",
        previousLifecycleEventId: state.lastLifecycleEventId,
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      }),
    );
    const reopen = (tx: import("@/server/task-state/tx").Tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: task.taskId,
        dedupeKey: ulid(),
        source: "user",
        previousLifecycleEventId: closed.event.id,
        payload: { type: "TaskReopened", previousCycle: state.cycle, cycle: state.cycle + 1 },
      });
    await expect(
      db.transaction(async (tx) => {
        await reopen(tx);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(required(await db.select().from(forgeCiHeadStates)).demandRevision).toBe(
      before.demandRevision,
    );
    await db.transaction(reopen);
    const after = required(await db.select().from(forgeCiHeadStates));
    expect(after.demandRevision).toBe(before.demandRevision + 1);
    expect(after.coveredDemandRevision).toBe(before.coveredDemandRevision);
    expect(after.dueAt).not.toBeNull();
    expect(readChecks).not.toHaveBeenCalled();
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toHaveLength(1);
  });
  it("running inventories use safety polling without accumulating retry state", async () => {
    await setupForge();
    inventory = pendingInventory();
    await observe();
    for (let i = 0; i < 14; i++) {
      const before = Date.now();
      const result = await settle();
      expect(result).toMatchObject({ next: expect.any(Date) as Date });
      const row = required(await db.select().from(forgeCiHeadStates));
      expect(row).toMatchObject({
        retryAttempts: 0,
        retryNotBefore: null,
        retryLastError: null,
        terminalDemand: false,
        inventoryStatus: "pending",
        coveredDemandRevision: row.demandRevision,
      });
      expect(row.dueAt?.getTime()).toBeGreaterThanOrEqual(before + 120_000);
      expect(row.dueAt?.getTime()).toBeLessThanOrEqual(Date.now() + 120_000);
    }
  });
  it("shares unknown inventory failures across fresh heads", async () => {
    await setupForge();
    inventory = { status: "unknown" };
    await observe();
    expect(await settle()).toMatchObject({
      retryable: "ci_inventory_unknown",
      external: { failure: { disposition: "transient" } },
    });
    const cause = required(
      await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.workKind, "forge_ci_read:readCommitChecks")),
    );
    expect(cause.firstFailedAt).toBeInstanceOf(Date);
    const sha = "b".repeat(40);
    await db.transaction((tx) =>
      mergeCiHeadDemand(tx, { authority, sha, projectIds: [task.projectId] }),
    );
    expect(
      required(await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, sha)))
        .retryFirstFailedAt,
    ).toEqual(cause.firstFailedAt);
  });
  it("provider failures retain backoff floors across fresh terminal demand", async () => {
    await setupForge();
    await observe();
    readChecks.mockRejectedValueOnce(new Error("provider unavailable"));
    const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
    const job = createForgeCiHeadJob(db);
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    const claim = required(await job.claim(db, { limit: 1 }));
    await executeDueWorkItem(job, claim);
    const failed = required(await db.select().from(forgeCiHeadStates));
    expect(failed.retryAttempts).toBe(1);
    expect(failed.retryNotBefore).not.toBeNull();
    const floor = new Date(Date.now() + 300_000);
    await db.update(forgeCiHeadStates).set({ retryNotBefore: floor, dueAt: floor });
    await completedSuite();
    const demanded = required(await db.select().from(forgeCiHeadStates));
    expect(demanded).toMatchObject({
      terminalDemand: true,
      retryAttempts: 1,
      retryNotBefore: floor,
    });
    expect(demanded.dueAt?.getTime()).toBeGreaterThanOrEqual(floor.getTime());
    inventory = pendingInventory();
    await settle();
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      retryAttempts: 0,
      retryNotBefore: null,
      terminalDemand: true,
    });
  });
  it.each([
    { lower: "success", upper: "success", expected: "passed" },
    { lower: "failed", upper: "success", expected: "failed" },
    { lower: "success", upper: "failed", expected: "failed" },
    { lower: "running", upper: "success", expected: "pending" },
  ] as const)(
    "independent GitLab pipelines aggregate $lower/$upper as $expected without regressing presentation",
    async ({ lower, upper, expected }) => {
      await setupForge("gitlab");
      const attempt = await submitReviewed();
      const { gitLabPipelineSettlement } = await import("@/server/git/ci-settlement");
      await db
        .update(artifacts)
        .set({
          refData: {
            ...(await read()).refData,
            ci_tests: "success",
            ciRun: {
              pipelineId: 12,
              jobs: { tests: { id: 120, name: "tests", status: "success" } },
            },
          },
        })
        .where(eq(artifacts.id, id));
      const pipelines = [
        { id: 11, status: lower },
        { id: 12, status: upper },
      ];
      inventory = readCommitChecksValueSchema.parse({
        status: "ok",
        items: pipelines.flatMap((pipeline) =>
          (["pipeline", "job"] as const).map((kind) => ({
            kind,
            id: String(kind === "pipeline" ? pipeline.id : pipeline.id * 10),
            attempt: null,
            name: kind === "pipeline" ? "feature" : "tests",
            status:
              pipeline.status === "running" ? ("in_progress" as const) : ("completed" as const),
            conclusion:
              pipeline.status === "running"
                ? null
                : pipeline.status === "failed"
                  ? ("failure" as const)
                  : ("success" as const),
          })),
        ),
        settlements: pipelines.map((pipeline) => {
          const settlement = gitLabPipelineSettlement(
            pipeline.status,
            [{ id: pipeline.id * 10, name: "tests", status: pipeline.status }],
            pipeline.id,
          );
          if (!settlement) throw new Error("pipeline settlement missing");
          return settlement;
        }),
        failedJobs: [],
      });
      await settle();
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        inventoryStatus: expected,
        retryAttempts: 0,
      });
      expect((await read()).refData).toMatchObject({
        ci_tests: upper === "failed" ? "failure" : "success",
        ciRun: { pipelineId: 12, jobs: { tests: { id: 120 } } },
      });
      expect(await attemptState(attempt.attemptId)).toBe(
        expected === "failed" ? "changes_requested" : "submitted",
      );
      expect(await outcomes()).toHaveLength(expected === "pending" ? 0 : 1);
      const { readReviewReadiness } = await import("@/server/engine/review-notify");
      expect(await readReviewReadiness(db, task.taskId, new Date(0), new Date())).toBe(
        expected === "passed",
      );
    },
  );
  it.each([
    { sibling: "success", expected: "passed" },
    { sibling: "failed", expected: "failed" },
    { sibling: "running", expected: "pending" },
    { sibling: "unknown", expected: "unknown" },
  ] as const)(
    "unions two MR synthetic inventories before cross-witness freshness: $sibling",
    async ({ sibling, expected }) => {
      await setupForge("gitlab");
      const attempt = await submitReviewed();
      const other = await scaffoldTask(db, {
        accountId: task.accountId,
        userId: task.userId,
        withWorker: false,
        taskNumber: 2,
        taskSlug: "other-mr",
      });
      await db.update(tasks).set({ projectId: task.projectId }).where(eq(tasks.id, other.taskId));
      const source = (await read()).refData;
      const firstRef = { ...source, ciRun: { pipelineId: 11, jobs: {} } };
      const secondRef = { ...source, ciRun: { pipelineId: 12, jobs: {} } };
      await db.update(artifacts).set({ refData: firstRef }).where(eq(artifacts.id, id));
      const secondId = ulid();
      await db.insert(artifacts).values({
        id: secondId,
        taskId: other.taskId,
        type: "pr",
        prNumber: 43,
        prUrl: `https://${authority.repository.host}/o/r/-/merge_requests/43`,
        refData: secondRef,
      });
      const target = vi.spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getPullRequestTarget");
      const getTarget = target.getMockImplementation();
      if (!getTarget) throw new Error("target fixture missing");
      target.mockImplementation(async (input) => ({
        ...(await getTarget(input)),
        targetBranch: input.number === 42 ? "main" : "release",
      }));
      const { gitLabPipelineSettlement } = await import("@/server/git/ci-settlement");
      readChecks.mockImplementation(({ pullRequestNumber }) => {
        const pipelineId = pullRequestNumber === 42 ? 11 : 12;
        const status = pullRequestNumber === 42 ? "success" : sibling;
        if (status === "unknown") return Promise.resolve({ status: "unknown" });
        const settlement = gitLabPipelineSettlement(
          status,
          [{ id: pipelineId * 10, name: "tests", status }],
          pipelineId,
        );
        if (!settlement) throw new Error("synthetic pipeline settlement missing");
        // Each runtime read contains only this MR's corroborated synthetic pipeline.
        return Promise.resolve(
          readCommitChecksValueSchema.parse({
            status: "ok",
            items: [
              {
                kind: "pipeline",
                id: String(pipelineId),
                attempt: null,
                name: `mr-${pullRequestNumber}`,
                status: status === "running" ? "in_progress" : "completed",
                conclusion:
                  status === "running" ? null : status === "failed" ? "failure" : "success",
              },
            ],
            settlements: [settlement],
            failedJobs: [],
          }),
        );
      });
      await settle();
      expect(readChecks.mock.calls.map(([input]) => input.pullRequestNumber)).toEqual([42, 43]);
      const aggregate = required(await db.select().from(forgeCiHeadStates));
      expect(aggregate.inventoryStatus).toBe(expected);
      expect(aggregate.coveredDemandRevision).toBe(aggregate.demandRevision);
      expect(aggregate.retryAttempts).toBe(expected === "unknown" ? 1 : 0);
      // Independent task witnesses cannot authorize one task's failure delivery.
      expect(await attemptState(attempt.attemptId)).toBe("submitted");
      if (expected === "failed") {
        const outcome = required(await outcomes());
        expect(
          await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.inboxId, outcome.id)),
        ).toMatchObject([{ status: "settled", decision: "refused", reason: "ambiguous_owner" }]);
      }
      expect(await outcomes()).toHaveLength(expected === "passed" || expected === "failed" ? 1 : 0);
      const { readReviewReadiness } = await import("@/server/engine/review-notify");
      expect(await readReviewReadiness(db, task.taskId, new Date(0), new Date())).toBe(
        expected === "passed",
      );
      const { readAuthoritativeCiReadiness } =
        await import("@/server/integrations/forge/ci-readiness");
      expect(
        await readAuthoritativeCiReadiness(db, other.taskId, secondRef, new Date(0), new Date()),
      ).toBe(expected === "passed");
      if (sibling === "unknown") {
        expect((await read()).refData).toEqual(firstRef);
        expect(
          required(await db.select().from(artifacts).where(eq(artifacts.id, secondId))).refData,
        ).toEqual(secondRef);
      }
    },
  );
  it("retains short polling when every API pipeline predates the observed GitLab pipeline", async () => {
    await setupForge("gitlab");
    await submitReviewed();
    await db
      .update(artifacts)
      .set({ refData: { ...(await read()).refData, ciRun: { pipelineId: 12, jobs: {} } } })
      .where(eq(artifacts.id, id));
    await db.update(forgeCiHeadStates).set({ terminalDemand: true });
    inventory = {
      status: "ok",
      items: [
        {
          kind: "pipeline",
          id: "11",
          attempt: null,
          name: "feature",
          status: "completed",
          conclusion: "success",
        },
      ],
      settlements: [],
      failedJobs: [],
    };
    const before = Date.now();
    await settle();
    const aggregate = required(await db.select().from(forgeCiHeadStates));
    expect(aggregate).toMatchObject({
      inventoryStatus: "unknown",
      terminalDemand: true,
      retryAttempts: 0,
    });
    expect(aggregate.dueAt?.getTime()).toBeGreaterThanOrEqual(before + 30_000);
    expect(aggregate.dueAt?.getTime()).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(await outcomes()).toEqual([]);
  });
  it("terminal webhook demand survives API lag and keeps the debounce cadence", async () => {
    await setupForge();
    inventory = pendingInventory();
    await completedSuite();
    for (let i = 0; i < 2; i++) {
      const before = Date.now();
      await settle();
      const row = required(await db.select().from(forgeCiHeadStates));
      expect(row).toMatchObject({ terminalDemand: true, retryAttempts: 0 });
      expect(row.dueAt?.getTime()).toBeGreaterThanOrEqual(before + 30_000);
      expect(row.dueAt?.getTime()).toBeLessThanOrEqual(Date.now() + 30_000);
    }
    inventory = failedInventory(2);
    await settle();
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      terminalDemand: false,
      inventoryStatus: "failed",
      retryAttempts: 0,
    });
    await deliver();
    expect(await wakes()).toHaveLength(1);
  });
  function pipelineHook(): [string, JsonObject] {
    return provider === "github"
      ? [
          "workflow_run",
          {
            action: "completed",
            workflow_run: {
              id: 901,
              head_sha: head,
              head_branch: "b1",
              status: "completed",
              conclusion: "failure",
            },
          },
        ]
      : [
          "Pipeline Hook",
          { object_attributes: { id: 301, sha: head, ref: "b1", status: "failed" } },
        ];
  }
  function jobHook(jobId = 501): [string, JsonObject] {
    if (provider === "gitlab")
      return [
        "Job Hook",
        { build_id: jobId, sha: head, commit: { id: head }, ref: "b1", build_status: "failed" },
      ];
    const check = githubWebhookPayload("check_run", {
      fullName: "o/r",
      prNumber: 42,
      headSha: head,
      conclusion: "failure",
    }).check_run;
    if (!check || typeof check !== "object" || Array.isArray(check))
      throw new Error("missing check");
    return ["check_run", { check_run: { ...check, id: jobId } }];
  }
  it.each(["github", "gitlab"] as const)(
    "a %s pipeline completion is due now until a current read covers it",
    async (nextProvider) => {
      await setupForge(nextProvider);
      await incoming(...pipelineHook());
      let row = required(await db.select().from(forgeCiHeadStates));
      expect(row.settledDemand).toBe(true);
      expect(row.dueAt?.getTime()).toBeLessThanOrEqual(Date.now());
      await incoming(...jobHook());
      row = required(await db.select().from(forgeCiHeadStates));
      expect(row.settledDemand).toBe(true);
      expect(row.dueAt?.getTime()).toBeLessThanOrEqual(Date.now());
      const job = createForgeCiHeadJob(db);
      const claim = required(await job.claim(db, { limit: 1 }));
      await job.complete(claim, await job.run(claim));
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        settledDemand: false,
        inventoryStatus: "failed",
      });
      await deliver();
      expect(await wakes()).toHaveLength(1);
      const before = Date.now();
      await incoming(...jobHook(502));
      row = required(await db.select().from(forgeCiHeadStates));
      expect(row.settledDemand).toBe(false);
      expect(row.dueAt?.getTime()).toBeGreaterThanOrEqual(before + 30_000);
    },
  );
  it("settled demand keeps a genuine provider retry floor", async () => {
    await setupForge();
    await incoming();
    const floor = new Date(Date.now() + 300_000);
    await db.update(forgeCiHeadStates).set({ retryNotBefore: floor, dueAt: floor });
    await incoming(...pipelineHook());
    const row = required(await db.select().from(forgeCiHeadStates));
    expect(row.settledDemand).toBe(true);
    expect(row.dueAt?.getTime()).toBeGreaterThanOrEqual(floor.getTime());
  });
  it.each(["github", "gitlab"] as const)(
    "a %s job hook during the pipeline-triggered read keeps the replacement read immediate",
    async (nextProvider) => {
      await setupForge(nextProvider);
      await incoming(...pipelineHook());
      let injected = false;
      readChecks.mockImplementation(async () => {
        if (!injected) {
          injected = true;
          await incoming(...jobHook());
        }
        return inventory;
      });
      const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
      const job = createForgeCiHeadJob(db);
      await executeDueWorkItem(job, required(await job.claim(db, { limit: 1 })));
      expect(injected).toBe(true);
      expect(await outcomes()).toEqual([]);
      const row = required(await db.select().from(forgeCiHeadStates));
      expect(row).toMatchObject({ settledDemand: true, claimToken: null, retryAttempts: 0 });
      expect(row.dueAt?.getTime()).toBeLessThanOrEqual(Date.now());
      await executeDueWorkItem(job, required(await job.claim(db, { limit: 1 })));
      expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
        settledDemand: false,
        inventoryStatus: "failed",
      });
      await deliver();
      expect(await outcomes()).toHaveLength(1);
      expect(await wakes()).toHaveLength(1);
    },
  );
  it.each([false, true])(
    "never fetches or attaches cancelled job logs (all cancelled=%s)",
    async (allCancelled) => {
      await setupForge();
      const cancelledRuns = [
        { id: "502", name: "test-app 2/4" },
        { id: "503", name: "test-runtime" },
      ];
      const fresh = failedInventory();
      if (fresh.status !== "ok") throw new Error("missing inventory");
      inventory = {
        ...fresh,
        items: [
          ...(allCancelled ? [] : fresh.items),
          ...cancelledRuns.map((run) => ({
            kind: "run" as const,
            id: run.id,
            attempt: 1,
            name: run.name,
            status: "completed" as const,
            conclusion: "cancelled" as const,
          })),
        ],
        failedJobs: [
          ...(allCancelled ? [] : fresh.failedJobs),
          ...cancelledRuns.map((run) => ({ checkName: run.name, jobId: run.id, name: run.name })),
        ],
      };
      const details = vi
        .spyOn(runtimeProvider.RuntimeGitProvider.prototype, "getCheckRunDetails")
        .mockResolvedValue({ annotations: [], logText: fullLog });
      await incoming();
      await settle();
      await deliver();
      expect(details.mock.calls.map(([jobId]) => jobId)).toEqual(allCancelled ? [] : ["501"]);
      expect(await db.select().from(uploads)).toHaveLength(allCancelled ? 0 : 1);
      const settled = await outcomes();
      expect(settled).toHaveLength(1);
      const payload = forgeCiPayloadSchema.parse(required(settled).payload);
      const inputs = await wakes();
      if (allCancelled) {
        // Cancellations alone are not a failure: the default failed-outcome loop delivers nothing.
        expect(payload).toMatchObject({ outcome: "cancelled", failedJobs: [] });
        expect(payload.failureSummary).toBe(
          `CI cancelled on ${head}: ${cancelledRuns.map((run) => run.name).join(", ")}`,
        );
        expect(inputs).toEqual([]);
        return;
      }
      expect(payload.outcome).toBe("failed");
      expect(inputs).toHaveLength(1);
      expect(required(inputs).payload).toContain(
        `Cancelled: ${cancelledRuns.map((run) => run.name).join(", ")}`,
      );
    },
  );
  it.each([
    {
      provider: "github" as const,
      job: ["check_run", {}] as const,
      pipeline: [
        "check_suite",
        { check_suite: { id: 700, head_sha: head, status: "completed", conclusion: "failure" } },
      ] as const,
    },
    {
      provider: "gitlab" as const,
      job: [
        "Job Hook",
        { build_status: "success", sha: head, commit: { id: head }, ref: "b1" },
      ] as const,
      pipeline: [
        "Pipeline Hook",
        {
          object_attributes: { id: 301, status: "failed", sha: head, source_sha: head, ref: "b1" },
        },
      ] as const,
    },
  ])(
    "$provider job completions keep safety polling; only pipeline completion is terminal",
    async ({ provider: nextProvider, job, pipeline }) => {
      await setupForge(nextProvider);
      inventory = pendingInventory();
      await incoming(job[0], structuredClone(job[1]));
      const demanded = required(await db.select().from(forgeCiHeadStates));
      expect(demanded.terminalDemand).toBe(false);
      expect(demanded.dueAt).not.toBeNull();
      const before = Date.now();
      await settle();
      const pending = required(await db.select().from(forgeCiHeadStates));
      expect(pending).toMatchObject({ terminalDemand: false, inventoryStatus: "pending" });
      expect(pending.dueAt?.getTime()).toBeGreaterThanOrEqual(before + 120_000);
      await incoming(pipeline[0], structuredClone(pipeline[1]));
      expect(required(await db.select().from(forgeCiHeadStates)).terminalDemand).toBe(true);
    },
  );
  it("resets a gave-up episode and emits one more wake for a failed rerun", async () => {
    await setupForge();
    await incoming();
    await settle();
    await deliver();
    await db.update(forgeCiHeadStates).set({
      retryGaveUpAt: new Date(),
      retryAttempts: 99,
      retryNotBefore: new Date("2099-01-01"),
      retryLastError: "provider unavailable",
      dueAt: null,
    });
    inventory = pendingInventory();
    await observe();
    expect(await db.select().from(forgeCiHeadStates)).toMatchObject([
      { retryGaveUpAt: null, retryAttempts: 0, retryNotBefore: null },
    ]);
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    inventory = failedInventory(2);
    await observe();
    await settle();
    await deliver();
    expect(await outcomes()).toHaveLength(2);
    expect(await wakes()).toHaveLength(2);
    await incoming();
    await settle();
    await deliver();
    expect(await outcomes()).toHaveLength(2);
    expect(await db.select().from(uploads)).toHaveLength(2);
  });
  it("missed-hook reconcile arms the forge lane and settles without legacy failure input", async () => {
    await setupForge();
    getPullRequestChecks.mockResolvedValue({
      state: "open",
      headSha: head,
      settlements: [
        { kind: "completed", succeeded: [], failed: ["tests"], cleared: [], failedJobs: [] },
      ],
    });
    await transferArtifactCiDemand(db, id);
    expect(await db.select().from(forgeCiHeadStates)).toHaveLength(1);
    await settle();
    await deliver();
    expect(await outcomes()).toHaveLength(1);
    await noLegacyInputs();
  });
  it.each([true, false])(
    "same-head Result B requests changes once with an attempt-scoped wake and no new hook (published=%s)",
    async (published) => {
      await setupForge();
      const a = await submitReviewed(published);
      await settle();
      await deliver();
      expect(await attemptState(a.attemptId)).toBe("changes_requested");
      const b = await submitReviewed(published);
      expect(await attemptState(b.attemptId)).toBe("submitted");
      await settle();
      await deliver();
      expect(await attemptState(b.attemptId)).toBe("changes_requested");
      await observe();
      await settle();
      await deliver();
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.decision, "changes_requested")),
      ).toHaveLength(2);
      expect(await outcomes()).toHaveLength(2);
      expect(await wakes()).toHaveLength(2);
      expect(await db.select().from(uploads)).toHaveLength(2);
      await noLegacyInputs();
    },
  );
  it.each(["failure", "success"] as const)(
    "Result B during rerun waits for %s inventory",
    async (outcome) => {
      await setupForge();
      const a = await submitReviewed();
      await settle();
      await deliver();
      expect(await attemptState(a.attemptId)).toBe("changes_requested");
      inventory = pendingInventory();
      const b = await submitReviewed();
      await settle();
      expect(await attemptState(b.attemptId)).toBe("submitted");
      expect(await outcomes()).toHaveLength(1);
      inventory = outcome === "failure" ? failedInventory(2) : passedInventory();
      await observe();
      await settle();
      await deliver();
      expect(await attemptState(b.attemptId)).toBe(
        outcome === "failure" ? "changes_requested" : "submitted",
      );
      expect(await wakes()).toHaveLength(outcome === "failure" ? 2 : 1);
      await noLegacyInputs();
    },
  );
  it("pending-only commit status holds the gate; failed plus pending stays in review until one settled wake", async () => {
    await setupForge();
    await db
      .update(artifacts)
      .set({ refData: { repository, headSha: head, headBranch: "b1" } })
      .where(eq(artifacts.id, id));
    const attempt = await submitReviewed();
    inventory = statusInventory(70, "pending");
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    expect((await read()).refData).toHaveProperty("ci_status_external", "running");
    const { readReviewReadiness } = await import("@/server/engine/review-notify");
    expect(await readReviewReadiness(db, task.taskId, new Date(0), new Date("2099-01-01"))).toBe(
      false,
    );
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await outcomes()).toEqual([]);
    inventory = statusInventory(71, "failure", true);
    await observe();
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    expect((await read()).refData).toHaveProperty("ci_status_external", "failure");
    expect((await read()).refData).toHaveProperty("ci_pending_sibling", "running");
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await outcomes()).toEqual([]);
    const settled = statusInventory(71, "failure");
    if (settled.status !== "ok") throw new Error("Settled inventory missing");
    settled.items.push({
      kind: "run",
      id: "502",
      attempt: 1,
      name: "pending-sibling",
      status: "completed",
      conclusion: "success",
    });
    settled.settlements.push({
      kind: "completed",
      succeeded: ["pending-sibling"],
      failed: [],
      cleared: [],
      failedJobs: [],
    });
    inventory = settled;
    await observe();
    await settle();
    await deliver();
    expect(await outcomes()).toHaveLength(1);
    expect(await wakes()).toHaveLength(1);
    await noLegacyInputs();
  });
  it.each(["expired", "replaced", "new-fact"] as const)(
    "voids a %s reader in recoverChecks before gate, upload or generation mutation, without an error",
    async (change) => {
      const { executeDueWorkItem } = await import("@/server/scheduler/due-work");
      await setupForge();
      await observe();
      await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
      const job = createForgeCiHeadJob(db),
        row = required(await job.claim(db, { limit: 1 }));
      const started = Promise.withResolvers<undefined>(),
        result = Promise.withResolvers<CommitChecks>();
      readChecks.mockImplementationOnce(() => {
        started.resolve(undefined);
        return result.promise;
      });
      const errorLog = vi.spyOn(console, "error");
      const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const onFailure = vi.fn();
      // The production path: execute, then token-fenced completion with the returned outcome.
      const operation = executeDueWorkItem(job, row, onFailure);
      await started.promise;
      if (change === "new-fact") await observe();
      else
        await db
          .update(forgeCiHeadStates)
          .set(change === "expired" ? { claimUntil: new Date(0) } : { claimToken: ulid() });
      result.resolve(inventory);
      const outcome = await operation;
      expect(outcome).toMatchObject({ next: expect.any(Date) as Date, preserveRetry: true });
      expect(onFailure).not.toHaveBeenCalled();
      expect(errorLog).not.toHaveBeenCalled();
      expect(warnLog).toHaveBeenCalledWith(`[forge-ci] head ${row.id}: stale read, re-armed`);
      expect((await read()).refData.ci_tests).toBe("running");
      expect(await db.select().from(uploads)).toEqual([]);
      expect(await outcomes()).toEqual([]);
      const current = required(await db.select().from(forgeCiHeadStates));
      expect(current.generation).toBe(0);
      expect(current.retryAttempts).toBe(0);
      if (change === "replaced") {
        // Another claim owns the row; this completion wrote nothing.
        expect(current.claimToken).not.toBe(row.claimToken);
        expect(current.claimToken).not.toBeNull();
        return;
      }
      expect(current.claimToken).toBeNull();
      expect(current.dueAt).toBeInstanceOf(Date);
      await settle();
      expect(await outcomes()).toHaveLength(1);
    },
  );
  it.each(["owner-changed", "access-revoked", "transaction-aborted"] as const)(
    "abandons staged logs after %s without publishing uploads or consuming generation",
    async (change) => {
      await setupForge();
      await observe();
      const blobsModule = await import("@/server/storage/blobs");
      const abandon = vi.spyOn(blobsModule, "abandonBlob");
      const put = storage.put.bind(storage);
      vi.spyOn(storage, "put").mockImplementation(async (...args) => {
        const result = await put(...args);
        if (change === "owner-changed") {
          await db.delete(codeOwnershipRecords);
          await db.delete(artifacts).where(eq(artifacts.id, id));
        }
        if (change === "access-revoked")
          await deleteSecrets(db, "project", task.projectId, [SECRET_NAMES.gitToken]);
        return result;
      });
      const { rollbackBeforeCommit } = await import("../helpers/rollback-before-commit");
      const finalDb =
        change === "transaction-aborted"
          ? rollbackBeforeCommit(db, async (tx) => (await tx.select().from(uploads)).length > 0)
          : db;
      await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
      const job = createForgeCiHeadJob(finalDb),
        row = required(await job.claim(db, { limit: 1 }));
      await expect(job.run(row)).rejects.toThrow();
      expect(storage.objects.size).toBe(1);
      expect(abandon).toHaveBeenCalled();
      expect(await db.select().from(uploads)).toEqual([]);
      expect(await outcomes()).toEqual([]);
      expect(await db.select().from(fileBlobs)).toMatchObject([{ state: "deleting" }]);
      expect((await db.select().from(forgeCiHeadStates))[0]?.generation).toBe(0);
    },
  );
  it.each(["goal-child", "notified-preview-off"] as const)(
    "same-head decisions are independent of %s notification gates",
    async (kind) => {
      await setupForge();
      const { updateTaskPolicy } = await import("../helpers/fixtures");
      if (kind === "goal-child") {
        const { createTaskWithLifecycle } = await import("@/server/task-state/create");
        const { withTaskExecutionPolicy } = await import("@/lib/task-policy");
        const goalId = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: goalId,
            projectId: task.projectId,
            number: 99,
            workflowId: task.workflowId,
            slug: "ci-goal",
            title: "CI goal",
            content: "Goal",
            deliveryCode: "required",
            resultRequirement: "required",
            kind: "goal",
            createdBy: task.userId,
          }),
          commandId: ulid(),
          ingress: "browser",
          receipt: { scope: "project", scopeId: task.projectId },
        });
        await updateTaskPolicy(db, task.taskId, { goalTaskId: goalId, relatedTaskId: goalId });
      } else {
        await updateTaskPolicy(db, task.taskId, { runDevServer: false });
        await db
          .update(tasks)
          .set({ ciGreenNotifiedAt: new Date() })
          .where(eq(tasks.id, task.taskId));
      }
      const a = await submitReviewed(false);
      await settle();
      await deliver();
      expect(await attemptState(a.attemptId)).toBe("changes_requested");
      const b = await submitReviewed(false);
      await settle();
      await deliver();
      expect(await attemptState(b.attemptId)).toBe("changes_requested");
      expect(await outcomes()).toHaveLength(2);
      expect(await wakes()).toHaveLength(2);
      await noLegacyInputs();
    },
  );
  it("green per-check state before aggregate refresh never rejects same-head Result B", async () => {
    await setupForge();
    const a = await submitReviewed();
    await settle();
    await deliver();
    expect(await attemptState(a.attemptId)).toBe("changes_requested");
    await incoming("check_run", {
      check_run: {
        id: 502,
        name: "tests",
        status: "completed",
        conclusion: "success",
        head_sha: head,
        check_suite: { head_sha: head, pull_requests: [{ number: 42 }] },
      },
    });
    expect((await read()).refData.ci_tests).toBe("success");
    const b = await submitReviewed();
    inventory = passedInventory();
    await settle();
    await deliver();
    expect(await attemptState(b.attemptId)).toBe("submitted");
    expect(await wakes()).toHaveLength(1);
    await noLegacyInputs();
  });
  it("commit-status retries preserve running gates, reject late older statuses and route each failed generation once", async () => {
    await setupForge();
    const a = await submitReviewed();
    let b: Awaited<ReturnType<typeof submitReviewed>> | undefined;
    for (const [revision, state] of [
      [70, "pending"],
      [71, "failure"],
      [72, "pending"],
      [73, "failure"],
    ] as const) {
      await incoming("status", {
        id: revision,
        sha: head,
        context: "external",
        state,
        created_at: `2026-10-20T10:00:${revision - 70}0Z`,
      });
      inventory = statusInventory(revision, state);
      await settle();
      await deliver();
      expect((await read()).refData.ci_status_external).toBe(
        state === "pending" ? "running" : "failure",
      );
      if (revision === 71) {
        expect(await attemptState(a.attemptId)).toBe("changes_requested");
        b = await submitReviewed();
      }
      if (revision === 72 && b) expect(await attemptState(b.attemptId)).toBe("submitted");
      if (revision === 73 && b) expect(await attemptState(b.attemptId)).toBe("changes_requested");
    }
    expect(await outcomes()).toHaveLength(2);
    expect(await wakes()).toHaveLength(2);
    await incoming("status", {
      id: 69,
      sha: head,
      context: "external",
      state: "pending",
      created_at: "2026-10-20T09:59:00Z",
    });
    expect((await read()).refData.ci_status_external).toBe("failure");
    await settle();
    await deliver();
    expect(await outcomes()).toHaveLength(2);
    expect(await wakes()).toHaveLength(2);
  });
  it("one repository shared by two PAT projects selects the resolved owner's delivery authority", async () => {
    await setupForge();
    const other = await scaffoldTask(db, {
      accountId: task.accountId,
      userId: task.userId,
      withWorker: false,
    });
    await db
      .update(projects)
      .set({ gitProvider: "github", repoUrl: authority.repository.url, forgeRepoId: "7" })
      .where(eq(projects.id, other.projectId));
    const ingress = await freezeForgeConnection(db, {
      accountId: task.accountId,
      projectId: other.projectId,
      provider: "github",
      repository: authority.repository,
    });
    if (!ingress) throw new Error("Second connection missing");
    await observe();
    await db.transaction((tx) =>
      mergeCiHeadDemand(tx, { authority: ingress, sha: head, projectIds: [other.projectId] }),
    );
    expect((await db.select().from(forgeCiHeadStates))[0]?.authority.config).toEqual({
      via: "pat",
      projectId: other.projectId,
    });
    expect(await db.select().from(forgeCiHeadStates)).toHaveLength(1);
    await settle();
    await deliver();
    const [event] = await outcomes();
    expect(event?.accessTarget).toMatchObject({
      frozen: { config: { via: "pat", projectId: task.projectId } },
    });
    expect(await wakes()).toHaveLength(1);
    expect((await db.select().from(forgeCiHeadStates))[0]?.generation).toBe(1);
  });
  async function closeOwner(taskId = task.taskId) {
    const state = required(await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)));
    return db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId,
        dedupeKey: ulid(),
        source: "user",
        previousLifecycleEventId: state.lastLifecycleEventId,
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      }),
    );
  }
  /** Every runtime serving the account sleeps; the returned one serves its repository work. */
  async function asleepRuntime() {
    const serving = await db.select().from(runtimes).where(eq(runtimes.accountId, task.accountId));
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.accountId, task.accountId));
    const runtimeId = serving.map((runtime) => runtime.id).sort()[0];
    if (!runtimeId) throw new Error("serving runtime missing");
    const wake = async () => {
      for (const runtime of serving)
        await db
          .update(runtimes)
          .set({ status: runtime.status })
          .where(eq(runtimes.id, runtime.id));
    };
    return { runtimeId, wake };
  }
  async function demanded(runtimeId: string) {
    return (
      await db.execute<{ due: boolean }>(
        sql`SELECT ${runtimeRepositoryDemandSql(runtimeId)} AS due`,
      )
    ).rows[0]?.due;
  }
  /** A held head: proven eligible, due, and waiting for the sleeping runtime. */
  async function holdForRuntime() {
    await db.update(forgeCiHeadStates).set({
      dueAt: new Date(0),
      retryNotBefore: null,
      eligibleCheckedAt: sql`date_trunc('milliseconds', now())`,
    });
  }
  it("closed owner ends pending polling: no wake demand, retired at claim without a read", async () => {
    await setupForge();
    inventory = pendingInventory();
    await observe();
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    const { runtimeId } = await asleepRuntime();
    await holdForRuntime();
    expect(await demanded(runtimeId)).toBe(true);
    readChecks.mockClear();
    await closeOwner();
    expect(await demanded(runtimeId)).toBe(false);
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toEqual([]);
    expect(readChecks).not.toHaveBeenCalled();
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      dueAt: null,
      claimToken: null,
      claimUntil: null,
    });
    expect(await outcomes()).toEqual([]);
    expect(await wakes()).toEqual([]);
  });
  it("a shared head keeps polling while another owner task is open", async () => {
    await setupForge();
    inventory = pendingInventory();
    await observe();
    const other = await scaffoldTask(db, { withWorker: false });
    await db.update(forgeCiHeadStates).set({
      pendingAttempts: [{ attemptId: ulid(), taskId: other.taskId, projectId: task.projectId }],
    });
    await closeOwner();
    const { runtimeId, wake } = await asleepRuntime();
    await holdForRuntime();
    expect(await demanded(runtimeId)).toBe(true);
    await wake();
    readChecks.mockClear();
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    expect(readChecks).toHaveBeenCalled();
    await closeOwner(other.taskId);
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toEqual([]);
  });
  it("a head the PR advanced past stays owned by the PR's task and retires when it closes", async () => {
    await setupForge();
    inventory = pendingInventory();
    await observe();
    const advanced = "c".repeat(40);
    const pr = await read();
    await db
      .update(artifacts)
      .set({ refData: { ...pr.refData, headSha: advanced } })
      .where(eq(artifacts.id, id));
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      headSha: head,
      pendingAttempts: [],
    });
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toHaveLength(1);
    await db.update(forgeCiHeadStates).set({ claimToken: null, claimUntil: null });
    const { runtimeId } = await asleepRuntime();
    await holdForRuntime();
    expect(await demanded(runtimeId)).toBe(true);
    await closeOwner();
    expect(await demanded(runtimeId)).toBe(false);
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toEqual([]);
    expect(required(await db.select().from(forgeCiHeadStates)).dueAt).toBeNull();
  });
  async function ownerlessHead() {
    const ownerless = "d".repeat(40);
    await db.transaction((tx) =>
      mergeCiHeadDemand(tx, { authority, sha: ownerless, projectIds: [task.projectId] }),
    );
    return ownerless;
  }
  it("an ownerless head stays claimable after an unrelated task closes, but never safety-polls", async () => {
    await setupForge();
    const ownerless = await ownerlessHead();
    await closeOwner();
    await db.update(forgeCiHeadStates).set({ dueAt: new Date(0) });
    expect(await createForgeCiHeadJob(db).claim(db, { limit: 5 })).toMatchObject([
      { headSha: ownerless },
    ]);
    await db.update(forgeCiHeadStates).set({ claimToken: null, claimUntil: null });
    inventory = pendingInventory();
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      inventoryStatus: "pending",
      dueAt: null,
    });
    await db.update(forgeCiHeadStates).set({ terminalDemand: true });
    inventory = { status: "ok", items: [], settlements: [], failedJobs: [] };
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      inventoryStatus: "unknown",
      terminalDemand: true,
      dueAt: null,
    });
  });
  /** Moves the head's stall clock back so the next read sees `elapsedMs` of unchanged inventory. */
  async function pendingFor(elapsedMs: number) {
    await db
      .update(forgeCiHeadStates)
      .set({ pendingSince: sql`clock_timestamp() - make_interval(secs => ${elapsedMs / 1000})` });
  }
  async function scheduledDelay() {
    const row = required(await db.select().from(forgeCiHeadStates));
    return { row, delay: (row.dueAt?.getTime() ?? NaN) - Date.now() };
  }
  it("an unchanged created GitLab pipeline with no jobs backs off and stops 24h after it last changed", async () => {
    await setupForge("gitlab");
    await submitReviewed();
    inventory = {
      status: "ok",
      items: [
        {
          kind: "pipeline",
          id: "5702",
          attempt: null,
          name: "b1",
          status: "queued",
          conclusion: null,
        },
      ],
      settlements: [],
      failedJobs: [],
    };
    const DAY = CI_PENDING_STALL_MS / 1000;
    let elapsed = 0;
    const reads: number[] = [];
    while (elapsed < DAY) {
      if (elapsed > 0) await pendingFor(elapsed * 1000);
      const result = await settle();
      expect(result).toMatchObject({ next: expect.any(Date) as Date });
      const { row, delay } = await scheduledDelay();
      expect(row).toMatchObject({ inventoryStatus: "pending", retryAttempts: 0 });
      const expected = Math.min(Math.max(120, elapsed), DAY - elapsed);
      expect(Math.abs(delay / 1000 - expected)).toBeLessThan(5);
      reads.push(elapsed);
      elapsed += expected;
    }
    expect(reads).toEqual([0, 120, 240, 480, 960, 1920, 3840, 7680, 15360, 30720, 61440]);
    expect(elapsed).toBe(DAY);
    await pendingFor(DAY * 1000);
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      inventoryStatus: "pending",
      dueAt: null,
    });
    // New demand gets exactly one read; unchanged inventory stops again.
    readChecks.mockClear();
    expect(await settle()).toMatchObject({ next: null });
    expect(readChecks).toHaveBeenCalled();
    // Changed inventory restarts the clock.
    inventory = pendingInventory();
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    expect(Math.abs((await scheduledDelay()).delay / 1000 - 120)).toBeLessThan(5);
  });
  it("empty reads under terminal demand back off on the same clock and stop after 24h", async () => {
    await setupForge();
    inventory = pendingInventory();
    await observe();
    await db.update(forgeCiHeadStates).set({ terminalDemand: true });
    inventory = { status: "ok", items: [], settlements: [], failedJobs: [] };
    expect(await settle()).toMatchObject({ next: expect.any(Date) as Date });
    const first = await scheduledDelay();
    expect(first.row).toMatchObject({
      inventoryStatus: "unknown",
      terminalDemand: true,
      pendingFingerprint: "empty_terminal",
    });
    expect(Math.abs(first.delay / 1000 - 30)).toBeLessThan(5);
    await pendingFor(3_600_000);
    await settle();
    expect(Math.abs((await scheduledDelay()).delay / 1000 - 3600)).toBeLessThan(5);
    await pendingFor(CI_PENDING_STALL_MS);
    expect(await settle()).toMatchObject({ next: null });
    expect(required(await db.select().from(forgeCiHeadStates))).toMatchObject({
      inventoryStatus: "unknown",
      terminalDemand: true,
      dueAt: null,
    });
  });
  it("successful inventory preserves review readiness and never emits a failure wake", async () => {
    await setupForge();
    const attempt = await submitReviewed();
    const { readReviewReadiness } = await import("@/server/engine/review-notify");
    expect(await readReviewReadiness(db, task.taskId, new Date(0), new Date())).toBe(false);
    inventory = passedInventory(1);
    await settle();
    await deliver();
    expect(await attemptState(attempt.attemptId)).toBe("submitted");
    expect(await readReviewReadiness(db, task.taskId, new Date(0), new Date())).toBe(true);
    expect((await read()).refData.ci_tests).toBe("success");
    expect(await outcomes()).toMatchObject([{ payload: { outcome: "passed" } }]);
    expect(await wakes()).toEqual([]);
    expect(await db.select().from(uploads)).toEqual([]);
    await noLegacyInputs();
  });
  describe("head eligibility before a runtime is held or woken", () => {
    const statusesLess = {
      pull_requests: "read",
      checks: "read",
      actions: "read",
      metadata: "read",
    };
    async function demandHead(extra: { terminal?: boolean; settled?: boolean } = {}) {
      await db.transaction((tx) =>
        mergeCiHeadDemand(tx, { authority, sha: head, projectIds: [task.projectId], ...extra }),
      );
    }
    async function runHead() {
      await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
      const job = createForgeCiHeadJob(db);
      const row = required(await job.claim(db, { limit: 1 }));
      const result = await job.run(row);
      await job.complete(row, result);
      return { result, state: required(await db.select().from(forgeCiHeadStates)) };
    }
    // Past the runtime wait's short deadline.
    const later = () => new Date(Date.now() + 60_000);
    async function claimable() {
      return (await createForgeCiHeadJob(db).claim(db, { limit: 1, now: later() })).length > 0;
    }
    async function setCapabilities(checkedAt: Date, permissions = statusesLess) {
      const { accountIntegrations } = await import("@/server/db/schema");
      const [installation] = await db.select().from(accountIntegrations);
      if (!installation?.config || !("targetLogin" in installation.config))
        throw new Error("installation missing");
      const capabilities = {
        events: null,
        permissions,
        appPermissions: null,
        checkedAt: checkedAt.toISOString(),
      };
      await db
        .update(accountIntegrations)
        .set({ config: { ...installation.config, capabilities } })
        .where(eq(accountIntegrations.id, installation.id));
    }
    async function asleepRuntime() {
      const { createTestRuntime } = await import("../helpers/runtime-fixtures");
      const { runtimes } = await import("@/server/db/schema");
      await db.update(runtimes).set({ status: "disconnected", activeConnectionId: null });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
      return runtimeId;
    }
    async function wakeDemand(runtimeId: string) {
      const { runtimeRepositoryDemandSql } = await import("@/server/runtime/repository-reach");
      const result = await db.execute<{ due: boolean }>(
        sql`SELECT ${runtimeRepositoryDemandSql(runtimeId, later())} AS due`,
      );
      return result.rows[0]?.due === true;
    }
    async function mintSpy() {
      const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
      return vi.spyOn(getForgeTokenMinter(), "mintInstallationToken");
    }
    /** The installation stops covering the repository and the project is repointed. */
    async function revokeCoverage() {
      const { accountIntegrations } = await import("@/server/db/schema");
      await db.update(accountIntegrations).set({
        coverage: [],
        accessRevision: sql`${accountIntegrations.accessRevision} + 1`,
      });
      await db
        .update(projects)
        .set({ repoUrl: "https://github.com/o/other", forgeRepoId: "99" })
        .where(eq(projects.id, task.projectId));
    }
    async function runtimeAbsent() {
      const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
      readChecks.mockRejectedValue(new RuntimeRequiredError());
    }

    it("re-freezes an authority outdated by an installation revision bump", async () => {
      await setupCoverageForge();
      await demandHead();
      const { accountIntegrations } = await import("@/server/db/schema");
      await db
        .update(accountIntegrations)
        .set({ accessRevision: sql`${accountIntegrations.accessRevision} + 1` });
      inventory = passedInventory(1);
      const { state } = await runHead();
      expect(readChecks).toHaveBeenCalledTimes(1);
      expect(state.authority.accessRevision).toBe((authority.accessRevision ?? 0) + 1);
      expect(state.candidateAuthorities).toEqual([]);
      expect(await outcomes()).toMatchObject([{ payload: { outcome: "passed" } }]);
    });

    it("settles a head no connection is eligible for, without provider I/O", async () => {
      await setupCoverageForge();
      await demandHead();
      await revokeCoverage();
      const { result } = await runHead();
      expect(result).toMatchObject({ next: null });
      expect(readChecks).not.toHaveBeenCalled();
      expect(await claimable()).toBe(false);
    });

    it("settles on a fresh snapshot lacking statuses without minting or reading", async () => {
      await setupCoverageForge();
      await setCapabilities(new Date());
      await demandHead();
      const mint = await mintSpy();
      const { result } = await runHead();
      expect(result).toMatchObject({
        retryable: "external_failure",
        external: { failure: { disposition: "access" } },
      });
      expect(mint).not.toHaveBeenCalled();
      expect(readChecks).not.toHaveBeenCalled();
    });

    it("settles a head whose installation token mint is refused", async () => {
      await setupCoverageForge();
      await demandHead();
      const { GithubAppTokenRefusedError } = await import("@/server/git/errors");
      readChecks.mockRejectedValue(new GithubAppTokenRefusedError());
      const { result, state } = await runHead();
      expect(result).toMatchObject({
        retryable: "external_failure",
        external: { failure: { disposition: "access" } },
      });
      expect(state.eligibleCheckedAt).toBeNull();
      expect(await claimable()).toBe(false);
    });

    it.each(["absent", "expired"] as const)(
      "an asleep runtime is neither held nor woken when the app-side probe is refused (%s snapshot)",
      async (snapshot) => {
        await setupCoverageForge();
        if (snapshot === "expired") await setCapabilities(new Date(Date.now() - 25 * 3600_000));
        await demandHead();
        const runtimeId = await asleepRuntime();
        await runtimeAbsent();
        const { GithubAppApiError } = await import("@/server/git/github-app/client");
        const mint = (await mintSpy()).mockRejectedValue(
          new GithubAppApiError("installation token", 422),
        );
        const { result, state } = await runHead();
        expect(result).toMatchObject({
          retryable: "external_failure",
          external: { failure: { disposition: "access" } },
        });
        expect(mint).toHaveBeenCalledWith(4242, {
          repositoryIds: [17],
          permissions: {
            pull_requests: "read",
            checks: "read",
            actions: "read",
            statuses: "read",
            metadata: "read",
          },
          fresh: undefined,
        });
        expect(state.eligibleCheckedAt).toBeNull();
        expect(await wakeDemand(runtimeId)).toBe(false);
      },
    );

    it("a proven head holds and wakes an asleep runtime only while its stamp is recent", async () => {
      await setupCoverageForge();
      await demandHead();
      const runtimeId = await asleepRuntime();
      await runtimeAbsent();
      const mint = (await mintSpy()).mockResolvedValue({
        token: "ghs_probe",
        expiresAt: new Date(Date.now() + 3600_000),
        permissions: { statuses: "read" },
        repositorySelection: "selected",
        repositoryIds: [17],
      });
      const { result, state } = await runHead();
      expect(result).toMatchObject({ preserveRetry: true });
      expect(mint).toHaveBeenCalledTimes(1);
      expect(state.eligibleCheckedAt).not.toBeNull();
      expect(await wakeDemand(runtimeId)).toBe(true);
      expect(await claimable()).toBe(false);
      // An expired stamp releases the runtime and lets the app re-check the head.
      await db
        .update(forgeCiHeadStates)
        .set({ eligibleCheckedAt: new Date(Date.now() - 6 * 60_000) });
      expect(await wakeDemand(runtimeId)).toBe(false);
      // A connection change while held is re-checked in the app: nothing is eligible, nothing wakes.
      await revokeCoverage();
      const settled = await runHead();
      expect(settled.result).toMatchObject({ next: null });
      expect(settled.state.eligibleCheckedAt).toBeNull();
      expect(await wakeDemand(runtimeId)).toBe(false);
    });

    it("new demand clears the stamp, and demand during the wait keeps it unset", async () => {
      await setupForge();
      await demandHead();
      const runtimeId = await asleepRuntime();
      await runtimeAbsent();
      const mint = await mintSpy();
      const { state } = await runHead();
      expect(mint).not.toHaveBeenCalled();
      expect(state.eligibleCheckedAt).not.toBeNull();
      await demandHead();
      expect(required(await db.select().from(forgeCiHeadStates)).eligibleCheckedAt).toBeNull();
      expect(await wakeDemand(runtimeId)).toBe(false);
      const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
      readChecks.mockImplementation(async () => {
        await demandHead();
        throw new RuntimeRequiredError();
      });
      const raced = await runHead();
      expect(raced.state.eligibleCheckedAt).toBeNull();
      expect(await wakeDemand(runtimeId)).toBe(false);
    });

    describe("parked while no runtime can be placed", () => {
      /** Pre-check, park write, completion and its handoff publication. */
      const FAST_PARK_STATEMENTS = 21;
      /** Identity, candidate-only authority, dispatch and the fixture's runtime disconnect. */
      const LATE_PARK_STATEMENTS = 32;
      async function noRuntimes() {
        await db.update(runtimes).set({ status: "disconnected", activeConnectionId: null });
      }
      async function runOnce(job = createForgeCiHeadJob(db)) {
        const row = required(await job.claim(db, { limit: 1 }));
        const result = await job.run(row);
        await job.complete(row, result);
        await job.wakeSweep();
        return { result, state: required(await db.select().from(forgeCiHeadStates)) };
      }
      async function parkHead() {
        await setupForge();
        await demandHead();
        await noRuntimes();
        await runtimeAbsent();
        // A preserved retry floor in the past must not become the parked deadline.
        await db.update(forgeCiHeadStates).set({
          dueAt: new Date(0),
          retryAttempts: 2,
          retryNotBefore: new Date(Date.now() - 60_000),
          retryLastError: "earlier failure",
          retryFirstFailedAt: new Date(Date.now() - 600_000),
        });
        const before = required(await db.select().from(forgeCiHeadStates));
        return { before, ...(await runOnce()) };
      }
      const retryTuple = (row: typeof forgeCiHeadStates.$inferSelect) => ({
        retryAttempts: row.retryAttempts,
        retryNotBefore: row.retryNotBefore,
        retryLastError: row.retryLastError,
        retryFirstFailedAt: row.retryFirstFailedAt,
        retryGaveUpAt: row.retryGaveUpAt,
      });
      async function claimsAt(offsetMs: number) {
        const job = createForgeCiHeadJob(db);
        const rows = await job.claim(db, { limit: 5, now: new Date(Date.now() + offsetMs) });
        await job.wakeSweep();
        return rows.length;
      }
      async function sweep() {
        const { wakeParkedCiHeads } = await import("@/server/integrations/forge/ci-settle");
        await wakeParkedCiHeads(db);
        return required(await db.select().from(forgeCiHeadStates));
      }

      it("parks with no deadline past its retry floor and is never claimed again", async () => {
        const { before, result, state } = await parkHead();
        expect(result).toMatchObject({ next: null, preserveRetry: true });
        expect(state).toMatchObject({ dueAt: null, claimToken: null, eligibleCheckedAt: null });
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(retryTuple(state)).toEqual(retryTuple(before));
        for (const offset of [60_000, 3600_000, 7 * 86_400_000])
          expect(await claimsAt(offset)).toBe(0);
        expect(readChecks).not.toHaveBeenCalled();
      });

      /** Statements of one claimed run plus its completion: the production execute boundary. */
      async function meteredRun() {
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
        const job = createForgeCiHeadJob(db);
        const row = required(await job.claim(db, { limit: 1 }));
        // The claim's detached wake sweep is not part of the run.
        await job.wakeSweep();
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(pglite, counter);
        try {
          await job.complete(row, await job.run(row));
        } finally {
          restore();
        }
        if (process.env.DUMP_PARK_SQL)
          console.log(
            `PARKSQL ${expect.getState().currentTestName}\n` +
              counter.queries.map((query) => query.sql.replace(/\s+/g, " ").trim()).join("\n") +
              "\nPARKSQL_END",
          );
        return {
          statements: counter.queries.map((query) => query.sql),
          state: required(await db.select().from(forgeCiHeadStates)),
        };
      }

      it("a fast park reads no connection, credential or provider", async () => {
        await setupForge();
        await demandHead();
        await noRuntimes();
        const { statements, state } = await meteredRun();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(state.dueAt).toBeNull();
        expect(readChecks).not.toHaveBeenCalled();
        expect(
          statements.filter((text) => /project_branch_rules|tg\.idx|secrets/.test(text)),
        ).toEqual([]);
        expect(statements).toHaveLength(FAST_PARK_STATEMENTS);
      });

      it("a late park resolves authority from candidates only", async () => {
        await setupForge();
        await demandHead();
        const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
        readChecks.mockImplementation(async () => {
          await noRuntimes();
          throw new RuntimeRequiredError();
        });
        const { statements, state } = await meteredRun();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(readChecks).toHaveBeenCalledOnce();
        expect(statements.some((text) => text.includes("tg.idx"))).toBe(true);
        expect(statements.filter((text) => text.includes("project_branch_rules"))).toEqual([]);
        expect(statements).toHaveLength(LATE_PARK_STATEMENTS);
      });

      it("an App-covered late park issues its frozen credential from candidates only", async () => {
        await setupCoverageForge();
        await demandHead();
        // The real provider resolves the frozen credential, then finds no runtime to dispatch to.
        readChecks.mockRestore();
        const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
        const mint = vi
          .spyOn(getForgeTokenMinter(), "mintInstallationToken")
          .mockImplementation(async () => {
            await noRuntimes();
            return {
              token: "ghs_late_park",
              expiresAt: new Date(Date.now() + 3600_000),
              permissions: { checks: "read", statuses: "read" },
              repositorySelection: "selected",
              repositoryIds: [17],
            };
          });
        const { statements, state } = await meteredRun();
        expect(mint).toHaveBeenCalledOnce();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(state.dueAt).toBeNull();
        expect(statements.filter((text) => text.includes("tg.idx")).length).toBeGreaterThan(0);
        expect(statements.filter((text) => text.includes("project_branch_rules"))).toEqual([]);
      });

      it("parks a head whose repository repair loses its runtime, without reading checks", async () => {
        await setupForge();
        await demandHead();
        await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, task.projectId));
        const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
        const probe = vi
          .spyOn(runtimeProvider.RuntimeGitProvider.prototype, "probe")
          .mockImplementation(async () => {
            await noRuntimes();
            throw new RuntimeRequiredError();
          });
        const { statements, state } = await meteredRun();
        expect(probe).toHaveBeenCalled();
        expect(readChecks).not.toHaveBeenCalled();
        expect(state.dueAt).toBeNull();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(statements.filter((text) => text.includes("project_branch_rules"))).toEqual([]);
      });

      it("demand on a parked head of an unplaceable account merges without a wake", async () => {
        const { state: parked } = await parkHead();
        await demandHead({ terminal: true, settled: true });
        const demanded = required(await db.select().from(forgeCiHeadStates));
        expect(demanded).toMatchObject({
          demandRevision: parked.demandRevision + 1,
          terminalDemand: true,
          settledDemand: true,
          dueAt: null,
        });
        expect(demanded.runtimeUnplaceableSince).toEqual(parked.runtimeUnplaceableSince);
        for (const offset of [60_000, 3600_000]) expect(await claimsAt(offset)).toBe(0);
        expect(readChecks).not.toHaveBeenCalled();
        const { connectTestRuntime } = await import("../helpers/runtime-fixtures");
        const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
        await connectTestRuntime(db, runtimeId);
        const woken = await sweep();
        expect(woken).toMatchObject({ terminalDemand: true, settledDemand: true });
        expect(woken.dueAt).toBeInstanceOf(Date);
        readChecks.mockImplementation(() => Promise.resolve(inventory));
        await runOnce();
        expect(readChecks).toHaveBeenCalledOnce();
      });

      it("demand on a parked head of a placeable account clears the park and owns the deadline", async () => {
        await parkHead();
        await asleepRuntime();
        await demandHead();
        const demanded = required(await db.select().from(forgeCiHeadStates));
        expect(demanded.runtimeUnplaceableSince).toBeNull();
        expect(demanded.dueAt).toBeInstanceOf(Date);
      });

      it("demand after the park write keeps the head parked through completion", async () => {
        await setupForge();
        await demandHead();
        await noRuntimes();
        await runtimeAbsent();
        await db.update(forgeCiHeadStates).set({
          dueAt: new Date(0),
          retryAttempts: 2,
          retryNotBefore: new Date(Date.now() - 60_000),
          retryFirstFailedAt: new Date(Date.now() - 600_000),
        });
        const job = createForgeCiHeadJob(db);
        const row = required(await job.claim(db, { limit: 1 }));
        const result = await job.run(row);
        await demandHead();
        await job.complete(row, result);
        const state = required(await db.select().from(forgeCiHeadStates));
        expect(state.dueAt).toBeNull();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(state.demandRevision).toBe(row.demandRevision + 1);
        for (const offset of [60_000, 3600_000]) expect(await claimsAt(offset)).toBe(0);
        expect(readChecks).not.toHaveBeenCalled();
      });

      it("demand arriving mid-run keeps the producer deadline", async () => {
        await setupForge();
        await demandHead();
        const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
        readChecks.mockImplementation(async () => {
          await noRuntimes();
          await demandHead();
          throw new RuntimeRequiredError();
        });
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
        const { state } = await runOnce();
        expect(state.dueAt).toBeInstanceOf(Date);
        expect(state.runtimeUnplaceableSince).toBeNull();
      });

      it("the claim's sweep wakes a parked head once a runtime connects, and the run settles it", async () => {
        await parkHead();
        expect((await sweep()).dueAt).toBeNull();
        const { connectTestRuntime } = await import("../helpers/runtime-fixtures");
        const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
        await connectTestRuntime(db, runtimeId);
        const woken = await sweep();
        expect(woken.dueAt).toBeInstanceOf(Date);
        expect(woken.runtimeUnplaceableSince).toBeInstanceOf(Date);
        readChecks.mockImplementation(() => Promise.resolve(inventory));
        const { state } = await runOnce();
        expect(state.runtimeUnplaceableSince).toBeNull();
        expect(readChecks).toHaveBeenCalledOnce();
      });

      it("an asleep runtime is placeable: the sweep wakes the head", async () => {
        await parkHead();
        await asleepRuntime();
        expect((await sweep()).dueAt).toBeInstanceOf(Date);
      });

      it("the sweep skips given-up and claimed heads", async () => {
        await parkHead();
        await asleepRuntime();
        await db.update(forgeCiHeadStates).set({ retryGaveUpAt: new Date() });
        expect((await sweep()).dueAt).toBeNull();
        await db.update(forgeCiHeadStates).set({ retryGaveUpAt: null, claimToken: "held" });
        expect((await sweep()).dueAt).toBeNull();
      });

      it("one sweep runs at a time, at most once per interval", async () => {
        await parkHead();
        const { CI_PARKED_WAKE_INTERVAL_MS } = await import("@/server/runtime/repository-reach");
        const start = Date.now();
        const clock = vi.spyOn(Date, "now").mockReturnValue(start);
        // Keep the empty parked-head probe in flight across the next tick.
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const entered = Promise.withResolvers<undefined>();
        let sweeps = 0;
        const query = pglite.query.bind(pglite);
        vi.spyOn(pglite, "query").mockImplementation(async (...args) => {
          const result = await query(...args);
          if (args[0].includes("SELECT 1 FROM woken LIMIT 1")) {
            sweeps++;
            entered.resolve(undefined);
            await held;
          }
          return result;
        });
        const job = createForgeCiHeadJob(db);
        await job.claim(db, { limit: 1 });
        await entered.promise;
        const first = job.wakeSweep();
        expect(first).not.toBeNull();
        // The interval has passed, but the held sweep is still in flight.
        clock.mockReturnValue(start + CI_PARKED_WAKE_INTERVAL_MS);
        await job.claim(db, { limit: 1 });
        expect(job.wakeSweep()).toBe(first);
        expect(sweeps).toBe(1);
        release();
        await first;
        expect(job.wakeSweep()).toBeNull();
        await job.claim(db, { limit: 1 });
        await job.wakeSweep();
        expect(sweeps).toBe(2);
        // Within the interval of the second sweep, no third one starts.
        await job.claim(db, { limit: 1 });
        expect(job.wakeSweep()).toBeNull();
        expect(sweeps).toBe(2);
        clock.mockReturnValue(start + 2 * CI_PARKED_WAKE_INTERVAL_MS);
        await job.claim(db, { limit: 1 });
        await job.wakeSweep();
        expect(sweeps).toBe(3);
      });

      it("a GitLab head parks after a successful target read and clears that read's cause", async () => {
        await setupForge("gitlab");
        await demandHead();
        const target = vi.spyOn(
          runtimeProvider.RuntimeGitProvider.prototype,
          "getPullRequestTarget",
        );
        target.mockRejectedValueOnce(new GitProviderError("unavailable", 503));
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
        expect((await runOnce()).result).toMatchObject({ retryable: expect.any(String) as string });
        const targetCause = () =>
          db
            .select()
            .from(externalFailureCauses)
            .where(eq(externalFailureCauses.workKind, "forge_ci_read:getPullRequestTarget"));
        expect(required(await targetCause())).toMatchObject({
          failureCount: 1,
          firstFailedAt: expect.any(Date) as Date,
        });
        const { RuntimeRequiredError } = await import("@/server/git/runtime-required");
        readChecks.mockImplementation(async () => {
          await noRuntimes();
          throw new RuntimeRequiredError();
        });
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(0), retryNotBefore: null });
        const { state } = await runOnce();
        expect(readChecks).toHaveBeenCalledOnce();
        expect(state.dueAt).toBeNull();
        expect(state.runtimeUnplaceableSince).toBeInstanceOf(Date);
        expect(required(await targetCause())).toMatchObject({
          failureCount: 0,
          firstFailedAt: null,
          resetAt: expect.any(Date) as Date,
        });
      });

      it("a woken head blocked by a shared cause leaves the wake sweep's reach", async () => {
        await parkHead();
        await asleepRuntime();
        const woken = await sweep();
        expect(woken.dueAt).toBeInstanceOf(Date);
        expect(woken.runtimeUnplaceableSince).toBeInstanceOf(Date);
        // Hold the woken head back so a sibling head's access failure blocks the shared read.
        await db.update(forgeCiHeadStates).set({ dueAt: new Date(Date.now() + 3600_000) });
        const sibling = "b".repeat(40);
        await db.transaction((tx) =>
          mergeCiHeadDemand(tx, { authority, sha: sibling, projectIds: [task.projectId] }),
        );
        await db
          .update(forgeCiHeadStates)
          .set({ dueAt: new Date(0), retryNotBefore: null })
          .where(eq(forgeCiHeadStates.headSha, sibling));
        readChecks.mockRejectedValue(new GitProviderError("private response", 403, "forbidden"));
        const job = createForgeCiHeadJob(db);
        const row = required(await job.claim(db, { limit: 1 }));
        expect(row.headSha).toBe(sibling);
        await job.complete(row, await job.run(row));
        expect(
          required(
            await db
              .select()
              .from(externalFailureCauses)
              .where(eq(externalFailureCauses.workKind, "forge_ci_read:readCommitChecks")),
          ).blockedAt,
        ).toBeInstanceOf(Date);
        const headState = async () =>
          required(
            await db.select().from(forgeCiHeadStates).where(eq(forgeCiHeadStates.headSha, head)),
          );
        const blocked = await headState();
        expect(blocked.runtimeUnplaceableSince).toBeNull();
        const { connectTestRuntime } = await import("../helpers/runtime-fixtures");
        const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
        await connectTestRuntime(db, runtimeId);
        await sweep();
        expect(await headState()).toEqual(blocked);
      });

      it("the rollback statement re-arms every parked head", async () => {
        await parkHead();
        await db.execute(sql`UPDATE forge_ci_head_states
          SET due_at = greatest(date_trunc('milliseconds', now()), coalesce(retry_not_before, date_trunc('milliseconds', now()))),
            runtime_unplaceable_since = NULL
          WHERE runtime_unplaceable_since IS NOT NULL AND due_at IS NULL
            AND claim_token IS NULL AND retry_gave_up_at IS NULL`);
        const restored = required(await db.select().from(forgeCiHeadStates));
        expect(restored.dueAt).toBeInstanceOf(Date);
        expect(restored.runtimeUnplaceableSince).toBeNull();
        expect(await claimsAt(60_000)).toBe(1);
      });
    });
  });
});

async function createPreparedLoop(
  ...args: Parameters<typeof import("@/server/integrations/routing/loop-publication").createLoop>
) {
  const { prepareLoopCreation } = await import("@/server/integrations/routing/metadata-authority");
  const { createLoop } = await import("@/server/integrations/routing/loop-publication");
  await prepareLoopCreation(args[0], args[1]);
  return createLoop(...args);
}

describe("CI artifact upload endpoint", () => {
  let storage: MemoryFileStorage;
  beforeEach(() => {
    storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    vi.stubEnv("RUNTIME_UPLOAD_ORIGIN", "http://runtime-upload.test");
    resetServerEnvCache();
  });
  afterEach(() => {
    setFileStorageForTests("local", null);
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  const zip = Buffer.from("PK\x05\x06" + "\0".repeat(18), "binary");
  async function post(
    attemptId: string,
    options: { url?: string; body?: Buffer; length?: string | null; maxBytes?: number } = {},
  ) {
    const url =
      options.url ??
      (await ciArtifactUploadUrl(attemptId, { maxBytes: options.maxBytes ?? 1024, budgetMs: 1 }));
    const body = options.body ?? zip;
    const headers: Record<string, string> = { "x-unc-filename": "ci-artifacts-run-13.zip" };
    if (options.length !== null) headers["content-length"] = options.length ?? String(body.length);
    const response = await postCiArtifactUpload(
      new Request(url, { method: "POST", body, headers, duplex: "half" } as RequestInit),
      { params: Promise.resolve({ attemptId }) },
    );
    return { status: response.status, body: (await response.json()) as object };
  }
  const blobs = () => db.select().from(fileBlobs);

  it("records one admitted write and refuses every other request before storage I/O", async () => {
    const attemptId = randomUUID();
    const url = await ciArtifactUploadUrl(attemptId, { maxBytes: 1024, budgetMs: 1 });
    expect(new URL(url).origin).toBe("http://runtime-upload.test");
    const put = vi.spyOn(storage, "put");

    expect((await post(attemptId, { url: url.replace(/token=[^&]+/, "token=bad") })).status).toBe(
      401,
    );
    expect((await post(randomUUID(), { url })).status).toBe(401);
    expect((await post(attemptId, { maxBytes: zip.length - 1 })).status).toBe(413);
    expect((await post(attemptId, { length: null })).status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(await blobs()).toEqual([]);

    expect(await post(attemptId, { url })).toEqual({
      status: 200,
      body: { sizeBytes: zip.length },
    });
    const blob = await findCiArtifactBlob(db, attemptId);
    expect(blob).toMatchObject({ kind: "upload", state: "pending", sizeBytes: zip.length });
    expect(storage.objects.get(blob?.objectKey ?? "")?.bytes).toEqual(zip);
    expect(storage.objects.get(blob?.objectKey ?? "")?.headers?.contentDisposition).toContain(
      "attachment",
    );

    expect((await post(attemptId, { url })).status).toBe(409);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await blobs()).toHaveLength(1);

    await abandonCiArtifactBlob(db, attemptId);
    expect(await findCiArtifactBlob(db, attemptId)).toBeNull();
    expect(required(await blobs())).toMatchObject({ id: blob?.id, state: "deleting" });
  });

  it("deletes its own object and abandons its blob when storage fails", async () => {
    const attemptId = randomUUID();
    vi.spyOn(storage, "put").mockImplementation((key, body) => {
      storage.objects.set(key, { bytes: zip });
      if (!Buffer.isBuffer(body)) body.destroy();
      return Promise.reject(new Error("storage down"));
    });
    expect((await post(attemptId)).status).toBe(500);
    const blob = required(await blobs());
    expect(blob).toMatchObject({ state: "deleting", dedupeKey: null });
    expect(storage.deletes).toEqual([blob.objectKey]);
    expect(storage.objects.size).toBe(0);
    expect(await findCiArtifactBlob(db, attemptId)).toBeNull();
  });
});
