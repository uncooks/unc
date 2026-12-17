import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import { markRuntimeReady } from "@/server/runtime/connection";
/**
 * `maybeFireCiFailureUnfixedNudge`: the reminder an idle coordinator gets when
 * its Result attempt is under review and the PR's settled CI is still red.
 *
 * Driven through the helper export, like `unsubmitted-result-nudge.test.ts`.
 * The GitLab case exercises the normalized transaction-only webhook cores.
 */
import { resetServerEnvCache } from "@/env/server";
import { setTestDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  projects,
  projectSubscriptions,
  projectLoops,
  resultAttempts,
  resultItems,
  runtimes,
  taskResults,
} from "@/server/db/schema";
import type { CheckRunDetails } from "@/server/git/provider-types";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { and, eq } from "drizzle-orm";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { TEST_CONNECTION_ID, TEST_EXECUTION_IDENTITY } from "../helpers/runtime-signal";
import { ensureDeliverableReviewFixture } from "../helpers/task-review-state";

const sent = vi.hoisted(() => ({ commands: [] as RuntimeCommandBody[], reject: false }));
const checkDetails = vi.hoisted(() => ({ byId: {} as Record<string, CheckRunDetails> }));

vi.mock("@/server/git/provider", async () => ({
  ...(await vi.importActual<typeof import("@/server/git/provider")>("@/server/git/provider")),
  createGitProviderForProject: vi.fn(() => ({
    getCheckRunDetails: vi.fn((id: string) =>
      Promise.resolve(checkDetails.byId[id] ?? { annotations: [] }),
    ),
  })),
}));

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  const authority = await vi.importActual<typeof import("@/server/runtime/session-authority")>(
    "@/server/runtime/session-authority",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.spyOn(actual, "isRuntimeConnected").mockReturnValue(true),
    runtimeHasCapability: vi.spyOn(actual, "runtimeHasCapability").mockReturnValue(true),
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation((runtimeId: string) =>
        authority.sessionAuthority(runtimeId, TEST_CONNECTION_ID, 1),
      ),
  };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock, checkedSpyOn } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(
    checkedRuntimeCommandMock(async (...args) => {
      const command = args[1];
      if (sent.reject && command.type === "SendInput") throw new Error("runtime gone");
      await runSendBoundary(args, () => {
        sent.commands.push(command);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? ulid(),
        accepted: true,
        ...(command.type === "AttachUploads"
          ? {
              result: {
                files: command.files.map((file) => ({
                  uploadId: file.uploadId,
                  path: `/agents/${command.agentId}/upload/${file.uploadId}/${file.filename}`,
                })),
              },
            }
          : {}),
      };
    }),
  );
  return {
    ...actual,
    sendRuntimeCommand: actual.sendRuntimeCommand,
  };
});

import type { JsonObject } from "@/lib/json-value";
import { maybeFireCiFailureUnfixedNudge } from "@/server/engine/ci-failure-unfixed-nudge";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { planningNudgeDispatchFence } from "@/server/engine/planning-nudges";
import { projectRepoSelection } from "@/server/engine/repo";
import { normalizeProjectWebhook } from "@/server/git/project-webhook-dispatch";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import * as ciState from "@/server/integrations/forge/artifact-state";
import { connectForgeAutomation } from "@/server/integrations/forge/automation";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { seedProjectGitToken } from "../helpers/secrets";

const HEAD = "f00dfacecafe";
let uploadsRoot = "";

beforeEach(async () => {
  process.env.VITEST = "true";
  sent.commands.length = 0;
  sent.reject = false;
  checkDetails.byId = {};
  uploadsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "unc-ci-unfixed-"));
  process.env.UPLOADS_DIR = uploadsRoot;
  resetServerEnvCache();
});

afterEach(async () => {
  setTestDb(null);
  delete process.env.UPLOADS_DIR;
  resetServerEnvCache();
  await fs.rm(uploadsRoot, { recursive: true, force: true });
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

/** An idle coordinator on a connected runtime, with the runtime saying so. */
async function idleCoordinator(db: TestDb, s: Scaffold) {
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  markRuntimeReady(runtimeId, TEST_CONNECTION_ID, 1);
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "idle",
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(eq(agents.id, s.coordinator.id));
  await db.insert(events).values({
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    eventType: "AgentStateChanged",
    source: "runtime",
    payload: {
      type: "AgentStateChanged",
      agentId: String(s.coordinator.id),
      state: { newState: "idle" },
    },
  });
  const [coord] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!coord) throw new Error("coordinator missing");
  return coord;
}

/** The coordinator read everything it was sent and went idle again. */
async function settle(db: TestDb, s: Scaffold) {
  await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
  await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.coordinator.id));
  await db.insert(events).values({
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    eventType: "AgentStateChanged",
    source: "runtime",
    payload: {
      type: "AgentStateChanged",
      agentId: String(s.coordinator.id),
      state: { newState: "idle" },
    },
  });
  const [coord] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
  if (!coord) throw new Error("coordinator missing");
  return coord;
}

async function seedAttempt(
  db: TestDb,
  s: Scaffold,
  state: "submitted" | "changes_requested",
): Promise<void> {
  const resultId = ulid();
  const attemptId = ulid();
  await db.insert(taskResults).values({
    id: resultId,
    projectId: s.projectId,
    taskId: s.taskId,
    cycle: 1,
    number: 1,
    state: "open",
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: s.projectId,
    taskId: s.taskId,
    resultId,
    cycle: 1,
    attemptNumber: 1,
    coordinatorAgentId: s.coordinator.id,
    commandId: ulid(),
    summary: "done",
    requestHash: "0".repeat(64),
    validationRequired: false,
    state,
  });
  await db.insert(resultItems).values({
    id: ulid(),
    projectId: s.projectId,
    attemptId,
    position: 0,
    registeredType: "repository_snapshot",
    role: "primary",
    title: "Submitted repository head",
    displayMetadata: {},
    snapshotSourceTaskId: s.taskId,
    snapshotBranch: "feature",
    snapshotHeadSha: HEAD,
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
}

async function seedPr(db: TestDb, s: Scaffold, refData: Record<string, string>): Promise<string> {
  const id = ulid();
  await db.insert(artifacts).values({
    id,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR 7",
    refData,
    prNumber: 7,
    prUrl: "https://example.test/pr/7",
  });
  return id;
}

async function seedCheckEvent(db: TestDb, s: Scaffold, failed: string[], headSha = HEAD) {
  await db.insert(events).values({
    id: ulid(),
    taskId: s.taskId,
    agentId: s.coordinator.id,
    eventType: "WebhookCheckCompleted",
    source: "system",
    payload: { type: "WebhookCheckCompleted", prNumber: 7, succeeded: [], failed, headSha },
  });
}

async function seedCiPolicy(db: TestDb, s: Scaffold, provider: "github" | "gitlab" = "github") {
  await db
    .update(projects)
    .set({ forgeRepoId: "7", gitProvider: provider, repoUrl: `https://${provider}.com/o/r` })
    .where(eq(projects.id, s.projectId));
  await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId, plaintext: "t" });
  const choices = await forgeAutomationChoices(db, s);
  await connectForgeAutomation(
    db,
    {
      projectId: s.projectId,
      connectionKey: `pat:${s.projectId}`,
      host: `${provider}.com`,
      repositoryId: "7",
      ...choices,
    },
    s.userId,
  );
}

/** A task in review with a submitted attempt and settled red CI on `HEAD`. */
async function reviewWithRedCi(db: TestDb, provider: "github" | "gitlab" = "github") {
  const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
  const coord = await idleCoordinator(db, s);
  await seedCiPolicy(db, s, provider);
  await ensureDeliverableReviewFixture(db, s.taskId);
  await seedAttempt(db, s, "submitted");
  const prId = await seedPr(db, s, {
    headSha: HEAD,
    ci_test_app: "failure",
    ci_test_app_err: "Tests failed",
    ci_lint: "success",
  });
  await seedCheckEvent(db, s, ["test-app"]);
  return { s, coord, prId };
}

async function reminders(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "SystemInput")));
  return rows.filter(
    (row) => (row.payload as { kind?: string }).kind === "ci_failure_unfixed_nudge",
  );
}

function textOf(row: typeof events.$inferSelect | undefined): string {
  return (row?.payload as { text?: string } | undefined)?.text ?? "";
}

describe("maybeFireCiFailureUnfixedNudge", () => {
  it("reminds once per failing set on the head, naming the checks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await reviewWithRedCi(db);

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      const fired = await reminders(db, s.taskId);
      expect(fired).toHaveLength(1);
      const text = textOf(fired[0]);
      expect(text).toContain(
        "CI is still failing on `f00dface` while your Result is under review: test-app.",
      );
      expect(text).toContain("First failing check: Tests failed");
      expect(text).toContain("`submit_result`");
      const sentInput = sent.commands.find((c) => c.type === "SendInput");
      expect(sentInput?.type === "SendInput" ? sentInput.text : "").toBe(text);

      // Read and idle again: only the dedupe key holds it off.
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ignores stale scalar failures and delivers only current scoped GitLab names", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId } = await reviewWithRedCi(db, "gitlab");
      const data = {
        headSha: HEAD,
        repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
        ci_test_app: "failure",
        ci_test_app_err: "obsolete",
      };
      await db
        .update(artifacts)
        .set({ refData: { ...data, gitlabCiScope: { status: "success", failures: [] } } })
        .where(eq(artifacts.id, prId));
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
      await db
        .update(artifacts)
        .set({
          refData: {
            ...data,
            gitlabCiScope: {
              status: "failure",
              failures: [{ name: "current build", error: "current error" }],
            },
          },
        })
        .where(eq(artifacts.id, prId));
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      const text = textOf((await reminders(db, s.taskId))[0]);
      expect(text).toContain("current build");
      expect(text).toContain("current error");
      expect(text).not.toMatch(/obsolete|test-app/);
      expect(sent.commands).toContainEqual(expect.objectContaining({ type: "SendInput", text }));
      const idle = await settle(db, s);
      await db
        .update(artifacts)
        .set({
          refData: {
            ...data,
            gitlabCiScope: {
              status: "failure",
              failures: [
                { name: "current build", error: "current error" },
                { name: "invalid-config", error: "invalid-config" },
              ],
            },
          },
        })
        .where(eq(artifacts.id, prId));
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, idle)).toBe(true);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(false);
      const mixed = await reminders(db, s.taskId);
      expect(mixed).toHaveLength(2);
      expect(
        mixed
          .map(textOf)
          .filter((t) => t.includes("invalid-config") && t.includes("current build")),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("reminds under a selected App coverage repository identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord } = await reviewWithRedCi(db);
      const integrationId = ulid();
      await db.insert(accountIntegrations).values({
        id: integrationId,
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
        coverage: [{ repoId: "17", fullName: "o/r", key: "o/r" }],
      });
      await db.update(projects).set({ forgeRepoId: "17" }).where(eq(projects.id, s.projectId));
      const choices = await forgeAutomationChoices(db, s);
      await connectForgeAutomation(
        db,
        {
          projectId: s.projectId,
          connectionKey: `github_app:${integrationId}`,
          host: "github.com",
          repositoryId: "17",
          ...choices,
        },
        s.userId,
      );
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      expect(await reminders(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips old-head CI while a repaired submitted head awaits publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId } = await reviewWithRedCi(db);
      const repairedHead = "beefcafe";
      await db
        .update(resultItems)
        .set({ snapshotHeadSha: repairedHead })
        .where(eq(resultItems.snapshotSourceTaskId, s.taskId));

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
      expect(sent.commands.filter((command) => command.type === "SendInput")).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);

      await db
        .update(artifacts)
        .set({ refData: { headSha: repairedHead, ci_test_app: "failure" } })
        .where(eq(artifacts.id, prId));
      await seedCheckEvent(db, s, ["test-app"], repairedHead);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      expect(textOf((await reminders(db, s.taskId))[0])).toContain("on `beefcafe`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms on a changed failing set and on a new head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId } = await reviewWithRedCi(db);
      await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord);

      await db
        .update(artifacts)
        .set({
          refData: { headSha: HEAD, ci_test_app: "failure", ci_lint: "failure" },
        })
        .where(eq(artifacts.id, prId));
      await seedCheckEvent(db, s, ["lint"]);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(true);
      expect(textOf((await reminders(db, s.taskId))[1])).toContain(": lint, test-app.");

      await db
        .update(artifacts)
        .set({ refData: { headSha: "beef", ci_test_app: "failure", ci_lint: "failure" } })
        .where(eq(artifacts.id, prId));
      await db
        .update(resultItems)
        .set({ snapshotHeadSha: "beef" })
        .where(eq(resultItems.snapshotSourceTaskId, s.taskId));
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(true);
      expect(await reminders(db, s.taskId)).toHaveLength(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["the CI follow-up loop is disabled", "nudge_off"],
    ["the CI subscription is disabled", "subscription_off"],
    ["the CI connection is no longer eligible", "connection_off"],
    ["the CI repository pin differs", "pin_changed"],
    ["the project repository changes", "repository_changed"],
    ["the CI connection differs", "wrong_connection"],
    ["a check is still running", "running"],
    ["CI is green", "green"],
    ["the PR has no attributed head", "no_head"],
    ["the submitted primary is a goal-child snapshot", "goal_child"],
    ["input is queued for the coordinator", "queued"],
    ["the newest attempt had changes requested", "changes_requested"],
  ] as const)("stays quiet when %s", async (_label, variant) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId } = await reviewWithRedCi(db);
      if (variant === "nudge_off") {
        await db
          .update(projectLoops)
          .set({ enabled: false })
          .where(eq(projectLoops.projectId, s.projectId));
      } else if (variant === "subscription_off") {
        await db
          .update(projectSubscriptions)
          .set({ enabled: false })
          .where(eq(projectSubscriptions.projectId, s.projectId));
      } else if (variant === "connection_off") {
        await db.transaction((tx) =>
          deleteSecrets(tx, "project", s.projectId, [SECRET_NAMES.gitToken]),
        );
      } else if (variant === "repository_changed") {
        await db.update(projects).set({ forgeRepoId: "8" }).where(eq(projects.id, s.projectId));
      } else if (variant === "pin_changed" || variant === "wrong_connection") {
        await db
          .update(projectSubscriptions)
          .set({
            authorityConfig: {
              via: "pat",
              projectId: variant === "wrong_connection" ? "another-project" : s.projectId,
              repository: { host: "github.com", id: variant === "pin_changed" ? "8" : "7" },
            },
          })
          .where(eq(projectSubscriptions.projectId, s.projectId));
      } else if (variant === "running") {
        await db
          .update(artifacts)
          .set({ refData: { headSha: HEAD, ci_test_app: "failure", ci_deploy: "running" } })
          .where(eq(artifacts.id, prId));
      } else if (variant === "green") {
        await db
          .update(artifacts)
          .set({ refData: { headSha: HEAD, ci_test_app: "success" } })
          .where(eq(artifacts.id, prId));
      } else if (variant === "no_head") {
        await db
          .update(artifacts)
          .set({ refData: { ci_test_app: "failure" } })
          .where(eq(artifacts.id, prId));
      } else if (variant === "goal_child") {
        await db
          .update(resultItems)
          .set({ registeredType: "goal_child_snapshot" })
          .where(eq(resultItems.snapshotSourceTaskId, s.taskId));
      } else if (variant === "queued") {
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: coord.id,
          payload: "CI check failed",
          kind: "review_notice",
        });
      } else {
        await db
          .update(resultAttempts)
          .set({ state: "changes_requested" })
          .where(eq(resultAttempts.taskId, s.taskId));
      }

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves execute to the unsubmitted-Result reminder", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const coord = await idleCoordinator(db, s);
      await seedAttempt(db, s, "submitted");
      await seedPr(db, s, { headSha: HEAD, ci_test_app: "failure" });

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fires after a GitLab pipeline whose downstream job was skipped behind a failure", async () => {
    const { db, pglite } = await createTestDatabase();
    setTestDb(db);
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await idleCoordinator(db, s);
      await ensureDeliverableReviewFixture(db, s.taskId);
      await seedAttempt(db, s, "submitted");
      await seedCiPolicy(db, s, "gitlab");
      const prId = await seedPr(db, s, { headSha: HEAD });
      await db
        .update(artifacts)
        .set({
          refData: {
            headSha: HEAD,
            repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
          },
        })
        .where(eq(artifacts.id, prId));
      checkDetails.byId = { "21": { annotations: [], logText: "error: boom" } };

      const hook = async (status: string, builds: JsonObject[]) => {
        const [project] = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId));
        if (!project?.repoUrl) throw new Error("project missing");
        const normalized = normalizeProjectWebhook({
          provider: "gitlab",
          event: "Pipeline Hook",
          payload: {
            object_kind: "pipeline",
            object_attributes: { id: 500, status, ref: "feature", sha: HEAD },
            merge_request: { iid: 7 },
            builds,
          },
        });
        for (const core of normalized.cores) {
          const result = await db.transaction((tx) =>
            core.kind === "ci_completed"
              ? ciState.handleCheckCompletedInTransaction(tx, project, core.payload)
              : core.kind === "check_started"
                ? ciState.handleCheckStartedInTransaction(tx, project, core.payload)
                : core.kind === "check_cleared"
                  ? ciState.handleCheckClearedInTransaction(tx, project, core.payload)
                  : Promise.resolve(emptyWebhookCoreResult()),
          );
          await publishProjectWebhookResult(db, result);
        }
      };
      await hook("running", [
        { id: 21, name: "test-app", status: "running" },
        { id: 22, name: "deploy", status: "created" },
      ]);
      await hook("failed", [
        { id: 21, name: "test-app", status: "failed" },
        { id: 22, name: "deploy", status: "skipped" },
      ]);
      const [pr] = await db.select().from(artifacts).where(eq(artifacts.id, prId));
      expect(pr?.refData).toMatchObject({ ci_test_app: "failure" });
      expect(pr?.refData).not.toHaveProperty("ci_deploy");

      expect(sent.commands.some((c) => c.type === "SendInput")).toBe(false);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(true);
      expect(textOf((await reminders(db, s.taskId))[0])).toContain(": test-app.");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("queued execution reminders after the task returned to planning", () => {
  it.each(["ci_failure_unfixed_nudge", "unsubmitted_result_nudge"] as const)(
    "drops a queued %s and still delivers the input behind it",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: false,
          coordinatorState: "idle",
          taskStatus: "planning",
        });
        const coord = await idleCoordinator(db, s);
        const reminderEventId = ulid();
        const reminderRowId = ulid();
        const laterRowId = ulid();
        await db.transaction(async (tx) => {
          await tx.insert(events).values({
            id: reminderEventId,
            taskId: s.taskId,
            agentId: coord.id,
            eventType: "SystemInput",
            source: "system",
            payload: { type: "SystemInput", kind, text: "stale reminder" },
          });
          await insertPendingAgentInput(
            tx,
            {
              id: reminderRowId,
              taskId: s.taskId,
              targetAgentId: coord.id,
              payload: "stale reminder",
              kind: "review_notice",
              triggeringEventId: reminderEventId,
              notificationId: reminderEventId,
              createdAt: new Date(Date.now() - 60_000),
            },
            { coveredByEventId: reminderEventId },
          );
        });
        await db.insert(pendingAgentInputs).values({
          id: laterRowId,
          taskId: s.taskId,
          targetAgentId: coord.id,
          payload: "replan with these notes",
          kind: "review_notice",
        });

        // The producer's own delivery call, as both reminders make it after
        // their receipt committed in `assess`.
        const outcome = await deliverOrQueueToAgent(db, {
          taskId: s.taskId,
          targetAgentId: coord.id,
          payload: "stale reminder",
          interruptAfterInput: false,
          kind,
          recordSystemInput: false,
          triggeringEventId: reminderEventId,
          pendingInputId: reminderRowId,
          reservedNotificationId: reminderEventId,
          assessmentOwnershipPrepared: true,
          expectedExecutionGeneration: coord.executionGeneration,
          dispatchFence: planningNudgeDispatchFence(db, s.taskId, kind),
        });

        expect(outcome).toEqual({ outcome: "sent" });
        const texts = sent.commands.flatMap((c) => (c.type === "SendInput" ? [c.text] : []));
        expect(texts).toEqual(["replan with these notes"]);
        const rows = await db
          .select({ id: pendingAgentInputs.id, claimedAt: pendingAgentInputs.dispatchClaimedAt })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, coord.id));
        expect(rows.find((row) => row.id === reminderRowId)).toBeUndefined();
        // The later input left the outbox as sent; nothing sits claimed and unsent.
        expect(rows.filter((row) => row.claimedAt !== null && row.id !== laterRowId)).toEqual([]);
        expect(await dispatchPendingInputsForAgent(db, coord.id)).toBe("empty");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
