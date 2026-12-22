import { markRuntimeReady } from "@/server/runtime/connection";
/**
 * `maybeFireCiFailureUnfixedNudge`: the reminder an idle coordinator gets when
 * its Result attempt is under review and the PR's settled CI is still red.
 *
 * Driven through the helper export, like `unsubmitted-result-nudge.test.ts`.
 * GitLab reminders require current MR-scoped settlement proof.
 */
import { resetServerEnvCache } from "@/env/server";
import {
  accountIntegrations,
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  forgeCiHeadStates,
  projectGitRemotes,
  resultAttemptPublications,
  tasks,
  projectSubscriptions,
  projectLoops,
  resultAttempts,
  resultItems,
  runtimes,
  taskResults,
} from "@/server/db/schema";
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
import { ensureDeliverableReviewFixture, seedVerifiedCi } from "../helpers/task-review-state";

const sent = vi.hoisted(() => ({ commands: [] as RuntimeCommandBody[], reject: false }));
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

import { maybeFireCiFailureUnfixedNudge } from "@/server/engine/ci-failure-unfixed-nudge";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { planningNudgeDispatchFence } from "@/server/engine/planning-nudges";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { seedProjectGitToken } from "../helpers/secrets";

import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import type { ArtifactRefData } from "@/server/db/json-types";

const HEAD = "f00dfacecafe".padEnd(40, "0");
const REPAIRED_HEAD = "beefcafe".padEnd(40, "0");
const ID = "7";
type Provider = "github" | "gitlab";
const prUrl = (p: Provider) =>
  `https://${p}.com/o/r${p === "github" ? "/pull/" : "/-/merge_requests/"}7`;
const stamp = (p: Provider) => ({ provider: p, host: `${p}.com`, forgeRepoId: ID });
let uploadsRoot = "";

beforeEach(async () => {
  process.env.VITEST = "true";
  sent.commands.length = 0;
  sent.reject = false;
  uploadsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "unc-ci-unfixed-"));
  process.env.UPLOADS_DIR = uploadsRoot;
  resetServerEnvCache();
});

afterEach(async () => {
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
  {
    provider = "github",
    head = HEAD,
    resultId: existing,
  }: {
    provider?: Provider;
    head?: string;
    resultId?: string;
  } = {},
): Promise<string> {
  const resultId = existing ?? ulid();
  const attemptId = ulid();
  const primaryItemId = ulid();
  if (!existing)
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
    attemptNumber: existing ? 2 : 1,
    coordinatorAgentId: s.coordinator.id,
    commandId: ulid(),
    summary: "done",
    requestHash: "0".repeat(64),
    validationRequired: false,
    state: "submitted",
  });
  await db.insert(resultItems).values({
    id: primaryItemId,
    projectId: s.projectId,
    attemptId,
    position: 0,
    registeredType: "repository_snapshot",
    role: "primary",
    title: "Submitted repository head",
    displayMetadata: {},
    snapshotSourceTaskId: s.taskId,
    snapshotBranch: "feature",
    snapshotHeadSha: head,
    snapshotProvider: provider,
  });
  await db.insert(resultAttemptPublications).values({
    id: ulid(),
    resultId,
    attemptId,
    primaryItemId,
    projectId: s.projectId,
    taskId: s.taskId,
    provider,
    providerPullRequestId: ID,
    providerPullRequestNumber: 7,
    providerPullRequestUrl: prUrl(provider),
    baseBranch: "main",
    headBranch: "feature",
    submittedHeadSha: head,
    publicationCommandId: ulid(),
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  return resultId;
}

async function seedPr(db: TestDb, s: Scaffold, provider: Provider): Promise<string> {
  const id = ulid();
  await db.insert(artifacts).values({
    seq: 1,
    id,
    projectId: s.projectId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "PR 7",
    refData: {},
    prNumber: 7,
    prUrl: prUrl(provider),
  });
  return id;
}

async function setPrCi(
  db: TestDb,
  s: Scaffold,
  prId: string,
  provider: Provider,
  data: ArtifactRefData,
  gitlabStatus?: "pending" | "failed" | "passed",
) {
  const withIdentity: ArtifactRefData = {
    providerId: ID,
    headBranch: "feature",
    repository: stamp(provider),
    ...data,
  };
  const settled = await seedVerifiedCi(db, s.taskId, withIdentity);
  if (typeof settled.headSha !== "string") throw new Error("Missing authoritative CI fixture head");
  const [inventory] = await db
    .select()
    .from(forgeCiHeadStates)
    .where(
      and(
        eq(forgeCiHeadStates.accountId, s.accountId),
        eq(forgeCiHeadStates.headSha, settled.headSha),
      ),
    );
  if (!inventory) throw new Error("Missing authoritative CI fixture");
  const settledState = { ...settled };
  Reflect.deleteProperty(settledState, "headSha");
  await db
    .update(artifacts)
    .set({
      refData: {
        ...settledState,
        // Preserve missing or stale display heads when testing attribution.
        ...(withIdentity.headSha !== undefined && { headSha: withIdentity.headSha }),
        ...(gitlabStatus && {
          gitlabCiProof: {
            head: inventory.id,
            mr: 7,
            requestId: ID,
            revision: inventory.demandRevision,
            status: gitlabStatus,
          },
        }),
      },
    })
    .where(eq(artifacts.id, prId));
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

async function seedCiPolicy(db: TestDb, s: Scaffold) {
  const [task] = await db
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(eq(tasks.id, s.taskId));
  if (!task?.remoteId) throw new Error("Missing pinned repository");
  const remoteRef = { projectId: s.projectId, accountId: s.accountId, remoteId: task.remoteId };
  const { status } = await getRemoteForgeAutomationStatus(db, remoteRef, s.userId);
  if (!status.authorityVersion) throw new Error("Missing selected automation credential");
  await connectRemoteForgeAutomation(
    db,
    {
      ...remoteRef,
      expectedEpoch: status.epoch,
      expectedAuthorityVersion: status.authorityVersion,
      ...(await forgeAutomationChoices(db, s)),
    },
    s.userId,
  );
  return remoteRef;
}

async function fixtureTask(db: TestDb, provider: Provider = "github", viaApp = false) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    coordinatorState: "idle",
    repository: { repoUrl: `https://${provider}.com/o/r`, forgeRepoId: ID, defaultBranch: "main" },
  });
  if (!viaApp) {
    await seedProjectGitToken(db, s);
  } else {
    await db.insert(accountIntegrations).values({
      id: ulid(),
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
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: {
            metadata: "read",
            contents: "write",
            workflows: "write",
            checks: "read",
            statuses: "read",
            pull_requests: "read",
            actions: "read",
          },
          checkedAt: new Date(Date.now() - 1000).toISOString(),
        },
      },
      coverage: [{ repoId: ID, fullName: "o/r", key: "o/r" }],
    });
  }
  return s;
}

/** A task in review with a submitted attempt and settled red CI on `HEAD`. */
async function reviewWithRedCi(db: TestDb, provider: Provider = "github", viaApp = false) {
  const s = await fixtureTask(db, provider, viaApp);
  const coord = await idleCoordinator(db, s);
  const ref = await seedCiPolicy(db, s);
  await ensureDeliverableReviewFixture(db, s.taskId);
  const resultId = await seedAttempt(db, s, { provider });
  const prId = await seedPr(db, s, provider);
  await setPrCi(
    db,
    s,
    prId,
    provider,
    {
      headSha: HEAD,
      ci_test_app: "failure",
      ci_test_app_err: "Tests failed",
      ci_lint: "success",
    },
    provider === "gitlab" ? "failed" : undefined,
  );
  await seedCheckEvent(db, s, ["test-app"]);
  return { s, coord, prId, resultId, ref };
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
      const data = { headSha: HEAD, ci_test_app: "failure", ci_test_app_err: "obsolete" };
      await setPrCi(
        db,
        s,
        prId,
        "gitlab",
        {
          ...data,
          gitlabCiScope: { status: "success", failures: [] },
        },
        "passed",
      );
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
      await setPrCi(
        db,
        s,
        prId,
        "gitlab",
        {
          ...data,
          gitlabCiScope: {
            status: "failure",
            failures: [{ name: "current build", error: "current error" }],
          },
        },
        "failed",
      );
      // One MR's proof remains current even while sibling scopes need reads.
      await db
        .update(forgeCiHeadStates)
        .set({ coveredDemandRevision: 0 })
        .where(eq(forgeCiHeadStates.accountId, s.accountId));
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      const text = textOf((await reminders(db, s.taskId))[0]);
      expect(text).toContain("current build");
      expect(text).toContain("current error");
      expect(text).not.toMatch(/obsolete|test-app/);
      expect(sent.commands).toContainEqual(expect.objectContaining({ type: "SendInput", text }));
      const idle = await settle(db, s);
      await setPrCi(
        db,
        s,
        prId,
        "gitlab",
        {
          ...data,
          gitlabCiScope: {
            status: "failure",
            failures: [
              { name: "current build", error: "current error" },
              { name: "invalid-config", error: "invalid-config" },
            ],
          },
        },
        "failed",
      );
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
      const { s, coord } = await reviewWithRedCi(db, "github", true);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      expect(await reminders(db, s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips old-head CI while a repaired submitted head awaits publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId, resultId } = await reviewWithRedCi(db);
      await seedAttempt(db, s, { resultId, head: REPAIRED_HEAD });

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
      expect(sent.commands.filter((command) => command.type === "SendInput")).toHaveLength(0);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);

      await setPrCi(db, s, prId, "github", { headSha: REPAIRED_HEAD, ci_test_app: "failure" });
      await seedCheckEvent(db, s, ["test-app"], REPAIRED_HEAD);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      expect(textOf((await reminders(db, s.taskId))[0])).toContain("on `beefcafe`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms on a changed failing set and on a new head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId, resultId } = await reviewWithRedCi(db);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);

      await setPrCi(db, s, prId, "github", {
        headSha: HEAD,
        ci_test_app: "failure",
        ci_lint: "failure",
      });
      await seedCheckEvent(db, s, ["lint"]);
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, await settle(db, s))).toBe(true);
      expect(textOf((await reminders(db, s.taskId))[1])).toContain(": lint, test-app.");

      await setPrCi(db, s, prId, "github", {
        headSha: REPAIRED_HEAD,
        ci_test_app: "failure",
        ci_lint: "failure",
      });
      await seedAttempt(db, s, { resultId, head: REPAIRED_HEAD });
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
    ["the attached repository is removed", "repository_changed"],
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
      const { s, coord, prId, ref } = await reviewWithRedCi(db);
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
        await db.delete(accountIntegrations).where(eq(accountIntegrations.accountId, s.accountId));
      } else if (variant === "repository_changed") {
        await db
          .update(projectGitRemotes)
          .set({ state: "retiring", isDefault: false })
          .where(eq(projectGitRemotes.id, ref.remoteId));
      } else if (variant === "pin_changed" || variant === "wrong_connection") {
        const [subscription] = await db
          .select()
          .from(projectSubscriptions)
          .where(eq(projectSubscriptions.projectId, s.projectId));
        if (!subscription?.authorityConfig) throw new Error("Missing CI subscription");
        await db
          .update(projectSubscriptions)
          .set({
            authorityConfig: {
              ...subscription.authorityConfig,
              ...(variant === "wrong_connection"
                ? { via: "account_pat", integrationId: "another-integration" }
                : { repository: { host: "github.com", id: "8" } }),
            },
          })
          .where(eq(projectSubscriptions.projectId, s.projectId));
      } else if (variant === "running") {
        await setPrCi(db, s, prId, "github", {
          headSha: HEAD,
          ci_test_app: "failure",
          ci_deploy: "running",
        });
      } else if (variant === "green") {
        await setPrCi(db, s, prId, "github", { headSha: HEAD, ci_test_app: "success" });
      } else if (variant === "no_head") {
        await setPrCi(db, s, prId, "github", { ci_test_app: "failure" });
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
      const s = await fixtureTask(db);
      const coord = await idleCoordinator(db, s);
      await seedCiPolicy(db, s);
      await seedAttempt(db, s);
      await setPrCi(db, s, await seedPr(db, s, "github"), "github", {
        headSha: HEAD,
        ci_test_app: "failure",
      });

      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      expect(await reminders(db, s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("waits for the exact GitLab MR to settle, not for skipped downstream jobs", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, coord, prId } = await reviewWithRedCi(db, "gitlab");
      await setPrCi(
        db,
        s,
        prId,
        "gitlab",
        {
          headSha: HEAD,
          gitlabCiScope: { status: "running", failures: [] },
        },
        "pending",
      );
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(false);
      await setPrCi(
        db,
        s,
        prId,
        "gitlab",
        {
          headSha: HEAD,
          gitlabCiScope: {
            status: "failure",
            failures: [{ name: "test-app", error: "error: boom" }],
          },
        },
        "failed",
      );
      expect(await maybeFireCiFailureUnfixedNudge(db, s.taskId, coord)).toBe(true);
      const text = textOf((await reminders(db, s.taskId))[0]);
      expect(text).toContain(": test-app.");
      expect(text).not.toContain("deploy");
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
