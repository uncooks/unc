import { sendAgentDataRemovals } from "@/server/engine/agent-data-removal-dispatch";
import { removalPending } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { claimDueWakeups } from "@/server/scheduler/wakeups";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { fixtureCodePin } from "../helpers/fixtures";
import { pinConvertedTask } from "../helpers/converted-task";
import { must } from "../helpers/assert";
import * as retentionComponents from "@/server/db/task-retention-components";
import {
  discoverTaskRetentionComponent,
  proveTaskRetentionComponent,
  sweepExpiredTaskRetentionWitnesses,
} from "@/server/db/task-retention-components";
import { collectHeartbeat } from "@/server/telemetry/collect";
import { ensureTelemetrySettings } from "@/server/telemetry/settings";
import { scaffoldLinkedCollabChild } from "../helpers/dev-task";
import {
  expectCollabCitedGrantSurvives,
  seedCollabCitedChildGrant,
} from "../helpers/document-grant-fixtures";
import {
  appendAndProjectTaskLifecycle,
  LOCKED_TASK_LIFECYCLE_HEAD,
} from "@/server/lifecycle/projector";
import { lockProviderSystemBindingContext } from "@/server/integrations/access";
import {
  registerRetentionAggregateEvidence,
  bindingAuthorityColumns,
} from "@/server/engine/retention/aggregate-authority";
import { readInstallationAuthority } from "@/server/integrations/slack/deletion-authority";
import { HardDeletePreparationChanged, prepareHardDelete } from "@/server/engine/hard-delete";
import {
  accounts,
  accountIntegrations,
  accountIntegrationProjects,
  projectIntegrations,
  projectLinks,
  slackInstallationSecrets,
} from "@/server/db/schema";
import { observeTestDatabase } from "../helpers/db";
import { browserPublications, installBrowserPublications } from "@/server/replica/browser";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { writeDocumentSyncDemand } from "@/server/integrations/slack/due-work/document-sync-collection";
import * as handoffDeletion from "@/server/engine/handoff-return";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedAcceptedResult, seedSubmittedResult } from "../helpers/result-fixtures";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resetServerEnvCache } from "@/env/server";
import { reclaimStoredFiles, readUploadText } from "../helpers/upload-storage";
import { writeUpload } from "@/server/storage/uploads";
import { SLACK_DUE_WORK_LANES } from "@/server/integrations/slack/due-work";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { raiseTestNotification, notificationRow } from "../helpers/notifications";
import * as cardNotifications from "@/server/notifications/notifications";
import * as publishUserHub from "@/server/ui/user-hub";
/**
 * Integration tests drain real retention jobs against PGlite. They cover row
 * eligibility, bounded claims, reclaim-before-delete ordering, and registration gates.
 * Runtime sends are stubbed; cleanupTaskWorktrees and database mutations run for real.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import {
  agents,
  analyticsArchivedDocuments,
  artifacts,
  integrationDeliveryAttachments,
  documentBindings,
  documentBindingWork,
  documentChangelog,
  documentProposals,
  documentRevisions,
  documents,
  events,
  integrationEntities,
  memories,
  memoryKinds,
  pendingAgentInputs,
  plans,
  providerEventReceipts,
  projects,
  uploads,
  fileBlobs,
  taskEffects,
  taskDormantEpisodeOwners,
  resultAttempts,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  taskResults,
  roles,
  taskStates,
  taskAttachments,
  taskRetentionBlockedWitnesses,
  tasks,
  taskRetentionClaims,
  taskCardChanges,
  userNotifications,
  validationFindings,
  validationRounds,
  validations,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask as baseScaffoldTask } from "../helpers/fixtures";
import type { ScaffoldOpts, ScaffoldResult } from "../helpers/fixtures";
import { FIXTURE_GIT_ROUTE } from "../helpers/verified-git-execution";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { TestDb } from "../helpers/db";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import {
  seedSlackTaskChannel,
  seedSlackIntegration,
  seedCoreProviderUpload,
} from "../helpers/slack";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import * as coreLifecycle from "@/server/integrations/outbound/lifecycle";
import {
  externalFailureBlockedWork,
  externalFailureCauses,
  integrationOutbox,
} from "@/server/db/schema";

// The retention path reaches `cleanupTaskWorktrees`, which imports BOTH
// `getConnectedRuntimeIds` and `isRuntimeConnected` from this module. `vi.mock`
// replaces the whole module, so the factory MUST export both (worktree-sweep's
// factory omits `isRuntimeConnected` — do not copy it verbatim).
vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  getConnectedRuntimeIds: vi.fn((): string[] => []),
  isRuntimeConnected: vi.fn((): boolean => true),
}));

// Passthrough spy: `cleanupTaskWorktrees` runs for real everywhere (the reap and
// purge assertions depend on that), and ONE test overrides it with
// `mockRejectedValueOnce` to exercise the reap's rollback path. A runtime send
// failure cannot stand in for it — the cleanup swallows those per agent by
// design — so the throw has to come from the call itself.
vi.mock("@/server/engine/worktree-cleanup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/worktree-cleanup")>();
  return { ...actual, cleanupTaskWorktrees: vi.fn(actual.cleanupTaskWorktrees) };
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

vi.mock("@/server/db/wave1-deletion", { spy: true });

// Runs `beforeNext` once, ahead of the next scheduler transaction: a sweep's
// per-document transaction follows its candidate read, so a write here lands
// between them without a second connection.
const jitHook = vi.hoisted(() => ({ beforeNext: null as null | (() => Promise<void>), skip: 0 }));
vi.mock("@/server/db/jit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/db/jit")>();
  return {
    ...actual,
    withoutJit: async (...args: Parameters<typeof actual.withoutJit>) => {
      const hook = jitHook.beforeNext;
      if (hook !== null) {
        if (jitHook.skip > 0) jitHook.skip -= 1;
        else {
          jitHook.beforeNext = null;
          await hook();
        }
      }
      return actual.withoutJit(...args);
    },
  };
});

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { cleanupTaskWorktrees, deleteAllTaskUploads } from "@/server/engine/worktree-cleanup";
import { prepareTaskDocumentsForRetention } from "@/server/db/wave1-deletion";
import { readTaskStatus, readTaskFinishedAt } from "../helpers/task-lifecycle";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  deleteDocumentAsHuman,
  mcpPatchDocument,
  sweepReleasedDocuments,
} from "@/server/engine/documents";
import { createWireframe } from "@/server/engine/wireframes";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { flushBackgroundWork } from "@/server/engine/background";
import { resolveTaskState } from "@/server/task-state/resolve";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { drainDueJob, drainRetentionJobs } from "../helpers/drain-due-job";
import {
  armLifecycleEffects,
  lifecycleEffectOriginKey,
  preallocateEffectIntents,
} from "@/server/task-state/effects/arm";
import { armProviderMergeRepair } from "@/server/scheduler/due-work-producers";
import { PROVIDER_RECEIPT_RECONCILE_REVIVED } from "@/server/engine/results/provider-merge-binding-repair";
import {
  createProviderMergeBindingRepairJob,
  dueWorkTime,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import { registeredDueWorkJobs } from "@/server/scheduler/due-work";
import {
  insertDocumentFixtures,
  insertTaskDocumentAttachmentFixture,
} from "../helpers/document-fixtures";

const DAY_MS = 24 * 60 * 60 * 1000;

// Most retention cases exercise database data only. Their agents never
// allocated a workspace; runtime reclaim cases seed exact execution separately.
async function clearUnlaunchedWorkspace(db: TestDb, taskId: string): Promise<void> {
  await db
    .update(agents)
    .set({ worktreePath: "" })
    .where(
      and(
        eq(agents.taskId, taskId),
        inArray(agents.worktreePath, ["/w1", "/w2"]),
        isNull(agents.runtimeId),
        isNull(agents.turnIncarnationId),
        isNull(agents.sessionId),
        isNull(agents.pid),
      ),
    );
}

async function scaffoldTask(db: TestDb, opts?: ScaffoldOpts): Promise<ScaffoldResult> {
  const task = await baseScaffoldTask(db, opts);
  await clearUnlaunchedWorkspace(db, task.taskId);
  return task;
}

async function seedRetentionExecution(db: TestDb, s: ScaffoldResult, kind: "git" | "scratch") {
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await connectTestRuntime(db, runtimeId);
  const route = FIXTURE_GIT_ROUTE;
  const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.taskId, s.taskId));
  const executions = [];
  for (const { id } of rows) {
    const executionGeneration = 2;
    const turnIncarnationId = crypto.randomUUID();
    const worktreePath = `/repos/agents/${String(id)}/${kind === "git" ? "worktree" : "scratch"}`;
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        runtimeId,
        executionGeneration,
        turnIncarnationId,
        worktreePath,
        sessionId: `session-${String(id)}`,
        executionProjectId: s.projectId,
        executionRepo:
          kind === "git"
            ? {
                kind,
                projectId: s.projectId,
                ...route,
                effectiveRepoUrl: route.repoUrl,
                gitProvider: route.verifiedOwner.provider,
                defaultBranch: "main",
                readOnly: false,
              }
            : { kind, projectId: s.projectId, readOnly: false },
      })
      .where(eq(agents.id, id));
    executions.push({ id, executionGeneration, turnIncarnationId, worktreePath });
  }
  return { runtimeId, executions };
}

function revisionContentHash(title: string, body: string): string {
  return `sha256:${createHash("sha256").update(`${title}\n${body}`).digest("hex")}`;
}

async function citeUploadInHistoricalRevision(db: TestDb, s: ScaffoldResult, uploadId: string) {
  const id = ulid();
  const title = "Upload citation";
  await insertDocumentFixtures(db, {
    id,
    projectId: s.projectId,
    seq: 901,
    placement: "library",
    title,
    body: "Current revision has no upload.",
    version: 2,
    currentRevisionId: `${id}-2`,
  });
  for (const [version, body] of [
    [1, `[upload](upload://${uploadId})`],
    [2, "Current revision has no upload."],
  ] as const) {
    await db.insert(documentRevisions).values({
      id: `${id}-${version}`,
      projectId: s.projectId,
      documentId: id,
      version,
      canonicalMarkdown: body,
      contentHash: revisionContentHash(title, body),
      title,
      rationale: "Retention fixture",
      sourceKind: "backfill",
    });
  }
  return id;
}

async function seedTaskUpload(db: TestDb, s: ScaffoldResult) {
  return writeUpload(db, {
    projectId: s.projectId,
    taskId: s.taskId,
    uploadedBy: s.userId,
    filename: "upload.txt",
    mimeType: "text/plain",
    body: Buffer.from("upload bytes"),
  });
}

function purgeSessionCalls(): { runtimeId: string; command: RuntimeCommandBody }[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === "PurgeAgentSession")
    .map(([runtimeId, command]) => ({ runtimeId, command }));
}

function expectExactSessionPurges(
  taskId: string,
  { runtimeId, executions }: Awaited<ReturnType<typeof seedRetentionExecution>>,
  kind: "git" | "scratch",
): void {
  const purges = purgeSessionCalls();
  expect(purges).not.toHaveLength(0);
  expect(purges).toHaveLength(executions.length);
  expect(purges).toEqual(
    expect.arrayContaining(
      executions.map((owner) => ({
        runtimeId,
        command: {
          type: "PurgeAgentSession",
          taskId,
          agentId: String(owner.id),
          expectedExecutionGeneration: owner.executionGeneration,
          expectedSpawnIncarnationId: owner.turnIncarnationId,
          worktreePath: owner.worktreePath,
          ...(kind === "git" ? FIXTURE_GIT_ROUTE : {}),
        },
      })),
    ),
  );
}

async function taskExists(db: TestDb, taskId: string): Promise<boolean> {
  const rows = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
  return rows.length > 0;
}

/** Stamp a task's archival timestamp `days` days into the past. */
async function ageTask(db: TestDb, taskId: string, days: number): Promise<void> {
  const finishedAt = new Date(Date.now() - days * DAY_MS);
  await db.update(taskStates).set({ finishedAt }).where(eq(taskStates.taskId, taskId));
  await db.update(tasks).set({ taskDataRetentionDueAt: new Date() }).where(eq(tasks.id, taskId));
}

function commandCalls(type: string): { runtimeId: string; command: RuntimeCommandBody }[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === type)
    .map(([runtimeId, command]) => ({ runtimeId, command }));
}

async function taskRow(db: TestDb, taskId: string): Promise<typeof tasks.$inferSelect | undefined> {
  return (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
}

async function addSharedMemory(db: TestDb, s: ScaffoldResult): Promise<string> {
  const kindId = ulid(),
    id = ulid();
  await db
    .insert(memoryKinds)
    .values({ id: kindId, projectId: s.projectId, name: `kind-${kindId}`, description: "test" });
  await db.insert(memories).values({
    id,
    projectId: s.projectId,
    seq: 901,
    kindId,
    description: "working",
    content: "working",
  });
  return id;
}

function neutralWireframe(title: string) {
  const elements = createNeutralElements();
  const root = elements[0];
  if (!root) throw new Error("wireframe fixture has no root");
  root.name = title;
  return wireframeCopy(elements);
}

async function createTaskWireframe(db: TestDb, s: ScaffoldResult, sourceTaskId: string) {
  return createWireframe({
    db,
    actor: { kind: "human", projectId: s.projectId, userId: s.userId },
    document: neutralWireframe(`Retention ${crypto.randomUUID()}`),
    command: { id: crypto.randomUUID(), requestHash: "a".repeat(64) },
    rationale: "Retention fixture",
    sourceTaskId,
  });
}

/**
 * Put a scaffolded task into the exact shape the dormancy sweep's park leaves
 * behind: a conversation at `status='review'` with `dormantReleasedAt` stamped
 * `parkedDaysAgo` days ago, `finishedAt` NULL (`finishedAtFor('review')` returns
 * null — the reason the archived pass can never see it), its anchor cleared (the
 * park nulls `dormancyStartedAt`, which is why it cannot be the retention
 * anchor), and every agent stopped `unknown` on a connected runtime.
 */
async function parkConversation(db: TestDb, s: ScaffoldResult, parkedDaysAgo: number) {
  const execution = await seedRetentionExecution(db, s, "scratch");
  const parkedAt = new Date(Date.now() - parkedDaysAgo * DAY_MS);
  const anchor = new Date(parkedAt.getTime() - 1);
  await updateTaskPolicy(db, s.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
    dormantReleasedAt: null,
    dormancyStartedAt: anchor,
  });
  const agentRows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
  const parked = await applyDormancyPark(db, {
    taskId: s.taskId,
    now: parkedAt,
    anchor,
    agents: agentRows,
  });
  expect(parked).toMatchObject({ parked: true });
  const [episode] = await db
    .select()
    .from(taskDormantEpisodeOwners)
    .where(eq(taskDormantEpisodeOwners.taskId, s.taskId));
  expect(episode?.dormantEventId).toBe(parked.lifecycleEventId);
  return { ...execution, parkedAt };
}

async function createProjectTask(
  db: TestDb,
  s: ScaffoldResult,
  input: { number: number; status: "running" | "completed" },
): Promise<string> {
  const id = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: s.projectId,
      workflowId: s.workflowId,
      number: input.number,
      slug: `project-task-${String(input.number)}`,
      title: `Project task ${String(input.number)}`,
      content: "Retention fixture",
      createdBy: s.userId,
      deliveryCode: "required",
      resultRequirement: "required",
      requirePlanApproval: false,
    }),
    commandId: ulid(),
    ingress: "browser",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  await installLegacyTaskStatusPreset(db, id, input.status);
  return id;
}

describe("drainRetentionJobs", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    const created = await createTestDatabase();
    db = created.db;
    pglite = created.pglite;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it("classifies cross-project SCCs without letting a one-way citation extend the deletion group", async () => {
    const a = await scaffoldTask(db, { withWorker: false });
    const b = await scaffoldTask(db, {
      accountId: a.accountId,
      userId: a.userId,
      withWorker: false,
    });
    const c = await scaffoldTask(db, {
      accountId: a.accountId,
      userId: a.userId,
      withWorker: false,
    });
    const cite = (id: string, holder: ScaffoldResult, source: ScaffoldResult) => ({
      id,
      accountId: a.accountId,
      taskProjectId: holder.projectId,
      taskId: holder.taskId,
      sourceProjectId: source.projectId,
      retentionSourceTaskId: source.taskId,
      kind: "task" as const,
      independent: true,
    });
    await db
      .insert(taskAttachments)
      .values([
        cite("a cites b", a, b),
        cite("b cites a", b, a),
        cite("b cites c", b, c),
        { ...cite("revoked external pin", c, b), revokedAt: new Date() },
      ]);
    const componentIds = [a.taskId, b.taskId].sort();
    await expect(discoverTaskRetentionComponent(db, b)).resolves.toMatchObject({
      kind: "candidate",
      taskIds: componentIds,
      retainedByAttachments: true,
    });
    await expect(discoverTaskRetentionComponent(db, c)).resolves.toMatchObject({ kind: "blocked" });
    await expect(
      db.transaction((tx) =>
        proveTaskRetentionComponent(tx, { accountId: a.accountId, taskIds: componentIds }),
      ),
    ).resolves.toBe("complete");
    await expect(
      db.transaction((tx) =>
        proveTaskRetentionComponent(tx, { accountId: a.accountId, taskIds: [c.taskId] }),
      ),
    ).resolves.toBe("pinned");
    await expect(
      db.transaction((tx) =>
        proveTaskRetentionComponent(tx, {
          accountId: a.accountId,
          taskIds: [...componentIds, c.taskId],
        }),
      ),
    ).resolves.toBe("changed");
  });

  it.each(["oldest-first", "newest-first"] as const)(
    "reuses every oversized chain witness during a %s discovery pass",
    async (direction) => {
      const oldest = await scaffoldTask(db, { withWorker: false, taskNumber: 1 });
      const ids = [oldest.taskId];
      for (let number = 2; number <= 9; number++)
        ids.push(await createProjectTask(db, oldest, { number, status: "completed" }));
      await db.insert(taskAttachments).values(
        ids.slice(1).map((id, index) => {
          const source = ids[index];
          if (source === undefined) throw new Error("Missing chain predecessor");
          return {
            id: `chain-${String(index)}`,
            accountId: oldest.accountId,
            taskProjectId: oldest.projectId,
            taskId: id,
            sourceProjectId: oldest.projectId,
            retentionSourceTaskId: source,
            kind: "task" as const,
            independent: true,
          };
        }),
      );

      const observed = observeTestDatabase(pglite);
      const now = new Date();
      const last = ids.at(-1);
      const order = direction === "oldest-first" ? ids : [...ids].reverse();
      for (const taskId of order)
        await expect(
          discoverTaskRetentionComponent(observed.db, {
            projectId: oldest.projectId,
            taskId,
            now,
            memoryBudget: { nodes: 2, edges: 2 },
          }),
        ).resolves.toMatchObject({ kind: taskId === last ? "candidate" : "blocked" });

      expect(
        observed.queries.filter(({ sql }) => sql.includes("CREATE TEMP TABLE retention_edges")),
      ).toHaveLength(1);
      expect(
        observed.queries.filter(({ sql }) => sql.includes("CREATE TEMP TABLE retention_dfs")),
      ).toHaveLength(1);
      expect(await db.select().from(taskRetentionBlockedWitnesses)).toHaveLength(ids.length - 1);

      await db.delete(taskAttachments).where(eq(taskAttachments.id, "chain-0"));
      await expect(discoverTaskRetentionComponent(db, { ...oldest, now })).resolves.toMatchObject({
        kind: "candidate",
        taskIds: [oldest.taskId],
      });
      await sweepExpiredTaskRetentionWitnesses(db, new Date(now.getTime() + 16 * 60_000));
      expect(await db.select().from(taskRetentionBlockedWitnesses)).toEqual([]);
    },
  );

  it("expires a cross-project cycle from its only scheduled member after every policy matures", async () => {
    const a = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const b = await scaffoldTask(db, {
      accountId: a.accountId,
      userId: a.userId,
      taskStatus: "completed",
      withWorker: false,
    });
    const owners = [a, b].sort((x, y) => x.taskId.localeCompare(y.taskId));
    const first = must(owners[0], "first cycle member");
    const initiating = must(owners[1], "second cycle member");
    await db.insert(taskAttachments).values(
      (
        [
          [a, b],
          [b, a],
        ] as const
      ).map(([holder, source]) => ({
        id: holder.taskId,
        accountId: a.accountId,
        taskId: holder.taskId,
        taskProjectId: holder.projectId,
        retentionSourceTaskId: source.taskId,
        sourceProjectId: source.projectId,
        kind: "task" as const,
        independent: true,
      })),
    );
    const now = new Date();
    for (const [member, days] of [
      [first, 30],
      [initiating, 10],
    ] as const) {
      await db
        .update(projects)
        .set({ taskDataRetentionDays: days })
        .where(eq(projects.id, member.projectId));
      await db
        .update(taskStates)
        .set({ finishedAt: new Date(now.getTime() - 20 * DAY_MS) })
        .where(eq(taskStates.taskId, member.taskId));
      await db
        .update(tasks)
        .set({ taskDataRetentionDueAt: member === initiating ? now : null })
        .where(eq(tasks.id, member.taskId));
    }
    const maturity = new Date(now.getTime() + 10 * DAY_MS);
    await expect(drainDueJob(db, "task-data-retention", now)).resolves.toMatchObject({
      claimed: 1,
      failed: 0,
    });
    expect((await taskRow(db, initiating.taskId))?.taskDataRetentionDueAt).toEqual(maturity);
    expect((await taskRow(db, first.taskId))?.taskDataRetentionDueAt).toBeNull();
    vi.mocked(cleanupTaskWorktrees).mockClear();
    await expect(drainDueJob(db, "task-data-retention", maturity)).resolves.toMatchObject({
      claimed: 1,
      failed: 0,
    });
    expect(await db.select().from(tasks)).toEqual([]);
    expect(await db.select().from(taskAttachments)).toEqual([]);
    expect(
      vi.mocked(cleanupTaskWorktrees).mock.calls.map(([, id, repoUrl]) => [id, repoUrl]),
    ).toEqual(owners.map((member) => [member.taskId, null]));
  });

  it.each(["oldest-first", "newest-first"] as const)(
    "drains an oversized %s scheduler chain with one cold graph and rearms a released source",
    async (direction) => {
      const oldest = await scaffoldTask(db, {
        taskStatus: "completed",
        withWorker: false,
        taskNumber: 1,
      });
      const ids = [oldest.taskId];
      for (let number = 2; number <= 9; number++)
        ids.push(await createProjectTask(db, oldest, { number, status: "completed" }));
      const latest = must(ids.at(-1), "chain tip");
      await db.insert(taskAttachments).values(
        ids.slice(1).map((id, index) => ({
          id: `scheduled-chain-${String(index)}`,
          accountId: oldest.accountId,
          taskId: id,
          taskProjectId: oldest.projectId,
          retentionSourceTaskId: must(ids[index], "chain predecessor"),
          sourceProjectId: oldest.projectId,
          kind: "task" as const,
          independent: true,
        })),
      );
      const order = direction === "oldest-first" ? ids : [...ids].reverse();
      const now = new Date();
      await db
        .update(projects)
        .set({ taskDataRetentionDays: 30 })
        .where(eq(projects.id, oldest.projectId));
      for (const [index, id] of order.entries()) {
        // Keep the unpinned tip in place until the first due-work drain ends.
        await db
          .update(taskStates)
          .set({ finishedAt: new Date(now.getTime() - (id === latest ? 29 : 40) * DAY_MS) })
          .where(eq(taskStates.taskId, id));
        await db
          .update(tasks)
          .set({ taskDataRetentionDueAt: new Date(now.getTime() - (ids.length - index) * 1000) })
          .where(eq(tasks.id, id));
      }
      const original = retentionComponents.discoverTaskRetentionComponent;
      const discovery = vi
        .spyOn(retentionComponents, "discoverTaskRetentionComponent")
        .mockImplementation((connection, input) =>
          original(connection, { ...input, memoryBudget: { nodes: 2, edges: 2 } }),
        );
      const observed = observeTestDatabase(pglite);
      try {
        await expect(
          drainDueJob(observed.db, "task-data-retention", now, { limit: 1 }),
        ).resolves.toMatchObject({ claimed: ids.length, failed: 0 });
        expect(discovery.mock.calls.map(([, input]) => input.taskId)).toEqual(order);
        expect(
          observed.queries.filter(({ sql }) => sql.includes("CREATE TEMP TABLE retention_edges")),
        ).toHaveLength(1);
        expect(
          observed.queries.filter(({ sql }) => sql.includes("CREATE TEMP TABLE retention_dfs")),
        ).toHaveLength(1);
        expect(await db.select().from(taskRetentionBlockedWitnesses)).toHaveLength(ids.length - 1);
        // Wake the tip with its deadline now met and confirm one-way release
        // wakes its surviving source before any memo expiry is needed.
        await db
          .update(taskStates)
          .set({ finishedAt: new Date(now.getTime() - 40 * DAY_MS) })
          .where(eq(taskStates.taskId, latest));
        await db.update(tasks).set({ taskDataRetentionDueAt: now }).where(eq(tasks.id, latest));
        await expect(
          drainDueJob(observed.db, "task-data-retention", now, { limit: 1, maxBatches: 1 }),
        ).resolves.toMatchObject({ claimed: 1, failed: 0 });
        expect(await taskExists(db, latest)).toBe(false);
        expect(
          (await taskRow(db, must(ids.at(-2), "released source")))?.taskDataRetentionDueAt,
        ).toEqual(now);
        await expect(
          drainDueJob(observed.db, "task-data-retention", now, { limit: 1 }),
        ).resolves.toMatchObject({ claimed: ids.length - 1, failed: 0 });
        expect(await db.select().from(tasks)).toEqual([]);
      } finally {
        discovery.mockRestore();
      }
    },
  );

  it("finalizes document drains and recovery before aggregate authority and the sole card statement", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const observed = observeTestDatabase(pglite);
    const original = browserPublications();
    installBrowserPublications({ ...original, enabled: true });
    vi.mocked(prepareTaskDocumentsForRetention).mockImplementationOnce(async (tx) => {
      await writeDocumentSyncDemand(tx, ["retention-tail-order"]);
      collectPostcommitPublication(tx, "retention-tail-order", () => Promise.resolve());
    });
    try {
      await expect(drainRetentionJobs(observed.db)).resolves.toMatchObject({ tasksDeleted: 1 });
      const statements = observed.queries.map((query) => query.sql);
      const deletion = statements.findIndex((query) => query.startsWith('delete from "tasks"'));
      const card = statements.findIndex(
        (query, index) => index > deletion && query.includes("card_input"),
      );
      const marker = statements.findIndex(
        (query, index) =>
          index > deletion && query.startsWith('insert into "replica_publication_recoveries"'),
      );
      const drain = statements.findIndex(
        (query, index) => index > deletion && query.includes("INSERT INTO document_sync_drains"),
      );
      const final = statements.findIndex(
        (query, index) => index > marker && query.includes("'lock_timeout', '2000'"),
      );
      expect(deletion).toBeGreaterThan(-1);
      expect(drain).toBeGreaterThan(deletion);
      expect(marker).toBeGreaterThan(drain);
      expect(final).toBeGreaterThan(marker);
      expect(card).toBeGreaterThan(final);
      // Drizzle's logger omits the driver's COMMIT. The next observed statement
      // belongs to postcommit recovery cleanup, not the root transaction.
      expect(statements[card + 1]).toMatch(/^delete from "replica_publication_recoveries"/);
      expect(
        statements
          .slice(
            statements.findIndex((query) => query.includes("'statement_timeout', '300000'")),
            card,
          )
          .filter((query) => query.includes("project_task_card_counters")),
      ).toEqual([]);
      expect(statements.some((query) => query.includes("'statement_timeout', '300000'"))).toBe(
        true,
      );
    } finally {
      installBrowserPublications(original);
    }
  });

  it("commits deferred settlement without registering card deletes", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const settlement = vi
      .spyOn(handoffDeletion, "settleTaskHandoffDeletion")
      .mockResolvedValueOnce({ status: "deferred", reason: "cleanup_unavailable" });
    const observed = observeTestDatabase(pglite);
    try {
      await expect(drainRetentionJobs(observed.db)).rejects.toThrow();
      expect(settlement).toHaveBeenCalled();
      expect(await taskExists(db, s.taskId)).toBe(true);
      expect(
        await db
          .select()
          .from(taskCardChanges)
          .where(
            and(
              eq(taskCardChanges.projectId, s.projectId),
              eq(taskCardChanges.taskId, s.taskId),
              eq(taskCardChanges.kind, "delete"),
            ),
          ),
      ).toEqual([]);
    } finally {
      settlement.mockRestore();
    }
  });

  it("notification removal: retention publishes an empty snapshot after deletion and preserves retained cards", async () => {
    const expired = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const retained = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, expired.taskId, 40);
    const deletedCard = await raiseTestNotification(db, expired);
    const retainedCard = await raiseTestNotification(db, retained);
    const publish = vi
      .spyOn(publishUserHub, "publishUserSignalToUser")
      .mockImplementation(async (connection, accountId, userId, signal) => {
        if (signal.type !== "notificationsChanged") return;
        expect(accountId).toBe(expired.accountId);
        expect(userId).toBe(expired.userId);
        expect(signal.cards).toEqual([]);
        expect(await connection.select().from(tasks).where(eq(tasks.id, expired.taskId))).toEqual(
          [],
        );
      });
    try {
      expect((await drainRetentionJobs(db)).tasksDeleted).toBe(1);
      expect(
        await db.select().from(userNotifications).where(eq(userNotifications.id, deletedCard.id)),
      ).toEqual([]);
      expect((await notificationRow(db, retainedCard.id)).state).toBe("pending");
      expect(
        publish.mock.calls.filter(([, , , signal]) => signal.type === "notificationsChanged"),
      ).toHaveLength(1);
    } finally {
      publish.mockRestore();
    }
  });

  it("notification removal: failed cleanup preserves the card and publishes no removal snapshot", async () => {
    const expired = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, expired.taskId, 40);
    const card = await raiseTestNotification(db, expired);
    const publish = vi
      .spyOn(cardNotifications, "publishNotificationSnapshots")
      .mockResolvedValue(undefined);
    vi.mocked(cleanupTaskWorktrees).mockRejectedValueOnce(new Error("test cleanup failure"));
    try {
      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect(await taskExists(db, expired.taskId)).toBe(true);
      expect((await notificationRow(db, card.id)).state).toBe("pending");
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it("deletes an archived task past its project's retention window and reclaims runtime data first", async () => {
    // Default project retention is 30 days (DB default); archived 40 days ago.
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    const execution = await seedRetentionExecution(db, s, "git");
    await pinConvertedTask(db, s, FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId);
    await ageTask(db, s.taskId, 40);

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    // Reclaim ran before the delete: a PurgeAgentSession was emitted for the
    // agents' owning connected runtime.
    expectExactSessionPurges(s.taskId, execution, "git");
  });

  it("keeps an archived task with an unproven workspace and sends no cleanup", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await pinConvertedTask(db, s, FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId);
    await db
      .update(agents)
      .set({ executionRepo: null, executionProjectId: null })
      .where(eq(agents.taskId, s.taskId));
    const worktreePath = "/retention-unproven-workspace";
    await db.update(agents).set({ worktreePath }).where(eq(agents.id, s.coordinator.id));
    await ageTask(db, s.taskId, 40);

    await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
    expect(await taskExists(db, s.taskId)).toBe(true);
    expect(await db.select().from(agents).where(eq(agents.id, s.coordinator.id))).toMatchObject([
      { runtimeId: null, worktreePath, turnIncarnationId: null },
    ]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("bulk purge preserves provider units but reclaims document-cited uploads", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const citedId = await seedTaskUpload(db, s);
    const ordinaryId = await seedTaskUpload(db, s);
    const provider = await seedCoreProviderUpload(db, s);
    await citeUploadInHistoricalRevision(db, s, citedId);
    const foreign = await scaffoldTask(db, { withWorker: false });
    await citeUploadInHistoricalRevision(db, foreign, ordinaryId);

    await deleteAllTaskUploads(db, s.taskId);
    await deleteAllTaskUploads(db, s.taskId);
    await reclaimStoredFiles(db);

    expect(await db.select().from(uploads).where(eq(uploads.id, ordinaryId))).toEqual([]);
    expect(await db.select().from(uploads).where(eq(uploads.id, citedId))).toEqual([]);
    expect(await db.select().from(uploads).where(eq(uploads.id, provider.upload.id))).toHaveLength(
      1,
    );
    expect(
      await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(integrationDeliveryAttachments)
        .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
    ).toHaveLength(1);
    expect(await readUploadText(db, provider.upload)).toBe("provider bytes");
    expect(await db.select().from(fileBlobs)).toHaveLength(1);
  });

  it("historical document citations do not pin task retention", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const uploadId = await seedTaskUpload(db, s);
    await citeUploadInHistoricalRevision(db, s, uploadId);
    await ageTask(db, s.taskId, 40);
    expect((await drainRetentionJobs(db, new Date())).tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(await db.select().from(uploads).where(eq(uploads.id, uploadId))).toEqual([]);
  });

  it("ignores citations committed during cleanup before the final task cascade", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const provider = await seedCoreProviderUpload(db, s);
    await ageTask(db, s.taskId, 40);
    const actual = await vi.importActual<typeof import("@/server/engine/worktree-cleanup")>(
      "@/server/engine/worktree-cleanup",
    );
    vi.mocked(cleanupTaskWorktrees).mockImplementationOnce(async (...args) => {
      await actual.cleanupTaskWorktrees(...args);
      await citeUploadInHistoricalRevision(db, s, provider.upload.id);
    });
    expect((await drainRetentionJobs(db, new Date())).tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(await db.select().from(uploads).where(eq(uploads.id, provider.upload.id))).toEqual([]);
  });

  it("deletes a task whose findings chain through RESTRICT lineage, supersession and re-verification keys", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    const planId = ulid();
    await db.transaction(async (tx) => {
      await ensureTaskPlanCycleClaimTx(tx, s.taskId, 1, new Date());
      await tx.insert(plans).values({
        id: planId,
        taskId: s.taskId,
        content: "Plan.",
        approvalStatus: "approved",
        cycle: 1,
        revision: 1,
        isCurrent: true,
      });
    });
    const pass = {
      kind: "plan",
      status: "completed",
      requestedRoleId: s.coordinatorRoleId,
      requestedRoleSlug: "validator",
      isReverification: false,
      purpose: "fresh",
      requesterKind: "system",
    } as const;
    const target = { targetKind: "plan", planId } as const;
    // The re-verification pass precedes the root's validation in delete order, as on the
    // deployed row that failed: its RESTRICT check runs while the root finding still exists.
    const reverify = await seedValidationRound(db, s, {
      target,
      status: "settled",
      passes: [{ ...pass, purpose: "reverify", isReverification: true }],
    });
    const original = await seedValidationRound(db, s, {
      target,
      status: "settled",
      passes: [pass],
    });
    const originalPass = original.passes[0]?.id;
    const reverifyPass = reverify.passes[0]?.id;
    if (!originalPass || !reverifyPass) throw new Error("missing validation passes");
    const root = await seedValidationFinding(db, s, {
      validationId: originalPass,
      reverifyValidationId: reverifyPass,
    });
    await seedValidationFinding(db, s, {
      validationId: reverifyPass,
      supersedesFindingId: root.findingId,
      lineageRootFindingId: root.findingId,
    });
    const { rows: scanOrder } = await db.execute<{ id: string }>(
      sql`SELECT id FROM validations WHERE task_id = ${s.taskId} ORDER BY ctid`,
    );
    expect(scanOrder.map((row) => row.id)).toEqual([reverifyPass, originalPass]);
    await ageTask(db, s.taskId, 40);

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(
      await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.projectId, s.projectId)),
    ).toEqual([]);
    expect(await db.select().from(validations).where(eq(validations.taskId, s.taskId))).toEqual([]);
    expect(
      await db.select().from(validationRounds).where(eq(validationRounds.taskId, s.taskId)),
    ).toEqual([]);
  });

  async function insertWireframeParticipation(
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    owner: ScaffoldResult,
    taskId: string,
    wireframeId: string,
  ) {
    await tx.insert(taskAttachments).values({
      id: ulid(),
      accountId: owner.accountId,
      taskProjectId: owner.projectId,
      sourceProjectId: owner.projectId,
      taskId,
      kind: "wireframe",
      wireframeId,
      wireframeRole: "participation",
      independent: true,
    });
  }

  it("deletes wireframes whose last source and association belong to the expired task", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const wireframe = await createTaskWireframe(db, s, s.taskId);
    await db.transaction((tx) =>
      insertWireframeParticipation(tx, s, s.taskId, wireframe.wireframeId),
    );

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });

    await expect(
      db.select().from(wireframes).where(eq(wireframes.id, wireframe.wireframeId)),
    ).resolves.toHaveLength(0);
    await expect(
      db
        .select()
        .from(wireframeRevisions)
        .where(eq(wireframeRevisions.wireframeId, wireframe.wireframeId)),
    ).resolves.toHaveLength(0);
  });

  it("preserves wireframes with a different live source or an exact revision citation from another project", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const otherTaskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: otherTaskId,
        projectId: s.projectId,
        workflowId: s.workflowId,
        number: 909,
        slug: "wireframe-retention-survivor",
        title: "Wireframe retention survivor",
        content: "Keep shared wireframes",
        requirePlanApproval: false,
        createdBy: s.userId,
      }),
      commandId: `test:wireframe-retention-survivor:${otherTaskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: s.projectId },
    });

    const associationSurvivor = await createTaskWireframe(db, s, s.taskId);
    const foreign = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskSlug: "foreign-wireframe-citation",
    });
    const [identity] = await db
      .select({ currentRevisionId: wireframes.currentRevisionId })
      .from(wireframes)
      .where(eq(wireframes.id, associationSurvivor.wireframeId));
    if (!identity) throw new Error("Missing wireframe identity");
    await db.transaction((tx) =>
      insertWireframeParticipation(tx, s, s.taskId, associationSurvivor.wireframeId),
    );
    await db.insert(taskAttachments).values({
      id: ulid(),
      accountId: s.accountId,
      taskProjectId: foreign.projectId,
      taskId: foreign.taskId,
      sourceProjectId: s.projectId,
      kind: "wireframeRevision",
      wireframeId: associationSurvivor.wireframeId,
      wireframeRevisionId: identity.currentRevisionId,
      wireframeRole: "citation",
      independent: true,
    });
    const sourceSurvivor = await createTaskWireframe(db, s, otherTaskId);
    await db.transaction((tx) =>
      insertWireframeParticipation(tx, s, s.taskId, sourceSurvivor.wireframeId),
    );

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });

    const survivors = await db.select().from(wireframes);
    expect(survivors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: associationSurvivor.wireframeId,
          sourceTaskId: null,
        }),
        expect.objectContaining({
          id: sourceSurvivor.wireframeId,
          sourceTaskId: otherTaskId,
        }),
      ]),
    );
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, associationSurvivor.wireframeId)),
    ).toMatchObject([{ taskId: foreign.taskId, wireframeRevisionId: identity.currentRevisionId }]);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, sourceSurvivor.wireframeId)),
    ).toHaveLength(0);
  });

  it("deletes a Result group and shared wireframes despite a member's upload citation", async () => {
    const a = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const otherTaskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: otherTaskId,
        projectId: a.projectId,
        workflowId: a.workflowId,
        number: 999,
        slug: "group-member",
        title: "Group member",
        content: "Retention group",
        createdBy: a.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: false,
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: a.projectId },
    });
    await installLegacyTaskStatusPreset(db, otherTaskId, "completed");
    const result = await seedAcceptedResult(db, a.taskId, "Shared retention");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: a.projectId,
      attemptId: result.attemptId,
      position: 0,
      registeredType: "task",
      role: "supporting",
      title: "Member",
      displayMetadata: {},
      directTaskId: otherTaskId,
    });
    const wireframe = await createTaskWireframe(db, a, otherTaskId);
    await db.transaction(async (tx) => {
      for (const taskId of [a.taskId, otherTaskId])
        await insertWireframeParticipation(tx, a, taskId, wireframe.wireframeId);
    });
    await ageTask(db, a.taskId, 40);
    await ageTask(db, otherTaskId, 40);
    const uploadId = await seedTaskUpload(db, { ...a, taskId: otherTaskId });
    await citeUploadInHistoricalRevision(db, a, uploadId);
    await drainRetentionJobs(db, new Date());
    expect(await taskExists(db, a.taskId)).toBe(false);
    expect(await taskExists(db, otherTaskId)).toBe(false);
    expect(await db.select().from(wireframes)).toEqual([]);
    expect(await db.select().from(wireframeRevisions)).toEqual([]);
    expect(await db.select().from(taskAttachments)).toEqual([]);
  });

  it("releases its retention claim when final database preparation fails", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const provider = await seedCoreProviderUpload(db, s);
    await ageTask(db, s.taskId, 40);
    vi.mocked(prepareTaskDocumentsForRetention).mockRejectedValueOnce(
      new Error("document retention failed"),
    );

    await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
    expect(await taskExists(db, s.taskId)).toBe(true);
    expect(await db.select().from(uploads).where(eq(uploads.id, provider.upload.id))).toHaveLength(
      1,
    );
    expect(
      await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(integrationDeliveryAttachments)
        .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
    ).toHaveLength(1);
    await reclaimStoredFiles(db);
    expect(await readUploadText(db, provider.upload)).toBe("provider bytes");
    await expect(
      db.select().from(taskRetentionClaims).where(eq(taskRetentionClaims.taskId, s.taskId)),
    ).resolves.toHaveLength(0);
    const [failedTask] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
    const retryAt = failedTask?.taskDataRetentionRetryNotBefore;
    if (!retryAt) throw new Error("task retention retry gate missing");
    expect(failedTask.taskDataRetentionRetryAttempts).toBe(1);
    await expect(drainRetentionJobs(db, retryAt)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await db.select().from(uploads).where(eq(uploads.id, provider.upload.id))).toEqual([]);
    expect(await db.select().from(artifacts).where(eq(artifacts.id, provider.artifact.id))).toEqual(
      [],
    );
    expect(
      await db
        .select()
        .from(integrationDeliveryAttachments)
        .where(eq(integrationDeliveryAttachments.id, provider.checkpoint.id)),
    ).toEqual([]);
    await reclaimStoredFiles(db);
    expect(await db.select().from(fileBlobs)).toEqual([]);
  });

  it("deletes a backfilled Result with its expired task", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    await db.insert(taskResults).values({
      id: "retention-result",
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      number: 1,
      state: "accepted",
      acceptanceCause: "historical_success",
      acceptedAt: new Date(),
    });
    await db.insert(resultAttempts).values({
      id: "retention-attempt",
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      resultId: "retention-result",
      attemptNumber: 1,
      commandId: "historical-backfill:1",
      summary: "Durable historical Result",
      requestHash: "a".repeat(64),
      validationRequired: false,
      state: "accepted",
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: "retention-attempt" })
      .where(eq(taskResults.id, "retention-result"));
    vi.mocked(cleanupTaskWorktrees).mockClear();

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(cleanupTaskWorktrees).toHaveBeenCalled();
    expect(await db.select().from(taskResults)).toEqual([]);
    expect(await db.select().from(resultAttempts)).toEqual([]);
  });

  describe("settled provider mutation journals", () => {
    async function seedProviderJournal(
      s: ScaffoldResult,
      input: {
        effectState: "succeeded" | "leased" | null;
        merge: {
          state: "committed" | "reconciling";
          mutation: "dispatched";
          lastErrorCode?: string;
          liveEffect?: boolean;
        } | null;
      },
    ) {
      await db.insert(taskResults).values({
        id: "journal-result",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        number: 1,
        state: "accepted",
        acceptanceCause: "historical_success",
        acceptedAt: new Date(),
      });
      await db.insert(resultAttempts).values({
        id: "journal-attempt",
        projectId: s.projectId,
        taskId: s.taskId,
        cycle: 1,
        resultId: "journal-result",
        attemptNumber: 1,
        commandId: "historical-backfill:1",
        summary: "Published Result",
        requestHash: "a".repeat(64),
        validationRequired: false,
        state: "accepted",
      });
      if (input.effectState) {
        await db.insert(taskEffects).values({
          id: ulid(),
          taskId: s.taskId,
          effectKind: "result_publish",
          target: "github",
          state: input.effectState,
          originCycle: 1,
          resultPublishStage: "finalize",
          resultPublishCallAttempts: 1,
          ...(input.effectState === "leased"
            ? { leaseToken: "journal-lease", leaseExpiresAt: new Date(Date.now() - DAY_MS) }
            : {}),
        });
      }
      if (input.merge) {
        const committed = input.merge.state === "committed";
        if (committed) {
          await db.insert(resultReviews).values({
            id: "journal-review",
            projectId: s.projectId,
            taskId: s.taskId,
            resultId: "journal-result",
            attemptId: "journal-attempt",
            decision: "member_completion",
            actorUserId: s.userId,
            ingress: "browser",
            commandId: "journal-merge",
            requestHash: "9".repeat(64),
            actionRevision: 1,
          });
        }
        const commandRowId = ulid();
        await db.insert(resultMemberMergeCommands).values({
          id: commandRowId,
          projectId: s.projectId,
          taskId: s.taskId,
          resultId: "journal-result",
          attemptId: "journal-attempt",
          resultPublicationId: null,
          cycle: 1,
          actorUserId: s.userId,
          commandId: "journal-merge",
          requestHash: "9".repeat(64),
          provider: "github",
          prNumber: 77,
          branch: "unc/journal",
          submittedHeadSha: "c".repeat(40),
          state: input.merge.state,
          providerMutationState: input.merge.mutation,
          providerMutationDispatchedAt: new Date(Date.now() - 40 * DAY_MS),
          ...(committed
            ? {
                reviewId: "journal-review",
                committedAt: new Date(Date.now() - 40 * DAY_MS),
                acceptedHeadSha: "c".repeat(40),
                mergeSha: "d".repeat(40),
              }
            : {}),
          ...(input.merge.lastErrorCode ? { lastErrorCode: input.merge.lastErrorCode } : {}),
        });
        if (input.merge.liveEffect) {
          await db.insert(taskEffects).values({
            id: ulid(),
            taskId: s.taskId,
            effectKind: "result_member_merge",
            target: commandRowId,
            state: "pending",
            originCycle: 1,
            payload: { commandRowId },
          });
        }
        return commandRowId;
      }
      return null;
    }

    it("deletes a task whose result_publish succeeded after provider calls", async () => {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40);
      await seedProviderJournal(s, { effectState: "succeeded", merge: null });

      await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });

    it("deletes a task whose dispatched merge command committed", async () => {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40);
      await seedProviderJournal(s, {
        effectState: null,
        merge: { state: "committed", mutation: "dispatched" },
      });

      await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });

    it("keeps a task with a leased legacy publish", async () => {
      const leased = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, leased.taskId, 40);
      await seedProviderJournal(leased, { effectState: "leased", merge: null });
      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect(await taskExists(db, leased.taskId)).toBe(true);
    });

    it("keeps a task whose dispatched merge command is still reconciling under a live effect", async () => {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40);
      const commandRowId = await seedProviderJournal(s, {
        effectState: null,
        merge: { state: "reconciling", mutation: "dispatched", liveEffect: true },
      });
      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect(await taskExists(db, s.taskId)).toBe(true);
      expect(
        (
          await db
            .select({ state: resultMemberMergeCommands.state })
            .from(resultMemberMergeCommands)
            .where(eq(resultMemberMergeCommands.id, commandRowId ?? ""))
        )[0]?.state,
      ).toBe("reconciling");
    });

    it("abandons a legacy witness-mismatch merge command no effect owns, then deletes its task", async () => {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40);
      const commandRowId = await seedProviderJournal(s, {
        effectState: null,
        merge: {
          state: "reconciling",
          mutation: "dispatched",
          lastErrorCode: "provider_merge_repair_witness_mismatch",
        },
      });
      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect(
        (
          await db
            .select()
            .from(resultMemberMergeCommands)
            .where(eq(resultMemberMergeCommands.id, commandRowId ?? ""))
        )[0],
      ).toMatchObject({
        state: "abandoned",
        lastErrorCode: "reconcile_owner_missing",
        claimToken: null,
      });
      await expect(
        drainRetentionJobs(db, new Date(Date.now() + 60 * 60_000)),
      ).resolves.toMatchObject({ tasksDeleted: 1 });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });

    async function orphanReceipt() {
      const s = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        repository: { repoUrl: "https://gitlab.example/o/r", forgeRepoId: "7" },
      });
      const { readTaskExecutionRepository } = await import("@/server/git/task-repository");
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("Missing receipt task");
      const repository = await readTaskExecutionRepository(db, task);
      if (repository.kind !== "pinned") throw new Error("Missing receipt repository");
      const ingress = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId: s.taskId,
          dedupeKey: `orphan-receipt-merge:${s.taskId}`,
          previousLifecycleEventId: LOCKED_TASK_LIFECYCLE_HEAD,
          source: "system",
          payload: { type: "TaskCompleted", cycle: 1, cause: "pr_merged" },
        }),
      );
      expect(ingress.applied).toBe(true);
      await ageTask(db, s.taskId, 40);
      const receiptId = ulid();
      await db.insert(providerEventReceipts).values({
        id: receiptId,
        projectId: s.projectId,
        provider: "gitlab",
        deliveryId: `provider-status:archive:${s.taskId}:${receiptId}`,
        payloadHash: "e".repeat(64),
        eventKind: "pull_request_merged",
        subjectKind: "pull_request",
        providerSubjectId: "919",
        providerSubjectNumber: 877,
        taskId: s.taskId,
        ingressLifecycleSubjectKind: "task",
        ingressLifecycleEventId: ingress.event.id,
        eventPayload: {
          providerPullRequestId: "919",
          number: 877,
          headBranch: "unc/orphan",
          terminalHeadSha: "5".repeat(40),
          mergeCommitSha: "d".repeat(40),
          occurredAt: new Date(Date.now() - 40 * DAY_MS).toISOString(),
        },
      });
      const effectId = ulid();
      await db.insert(taskEffects).values({
        id: effectId,
        taskId: s.taskId,
        effectKind: "provider_merge_reconcile",
        target: receiptId,
        state: "dead",
        attempts: 1000,
        lastError: "repository_evidence_unavailable",
        originCycle: 1,
        originKey: lifecycleEffectOriginKey(ingress.event.id),
        payload: {
          mode: "receipt",
          receiptId,
          pinnedArchive: {
            remoteId: repository.ref.remoteId,
            accountId: s.accountId,
            repository: { repoUrl: repository.repoUrl, verifiedOwner: repository.verifiedOwner },
          },
        },
      });
      const readReceipt = async () =>
        (
          await db
            .select()
            .from(providerEventReceipts)
            .where(eq(providerEventReceipts.id, receiptId))
        )[0];
      return { s, receiptId, effectId, readReceipt };
    }
    it("arms repair for a pending receipt whose reconcile died, which resolves it for deletion", async () => {
      const { s, effectId, readReceipt } = await orphanReceipt();

      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect((await readReceipt())?.repairDueAt).not.toBeNull();

      // The repair job revives the dead reconcile, then settles its demand once resolved.
      const repairJob = createProviderMergeBindingRepairJob(db);
      const runRepair = async (now: Date) => {
        const [claimed] = await repairJob.claim(db, { limit: 1, now });
        if (!claimed) throw new Error("receipt repair is not due");
        const outcome = await repairJob.run(claimed);
        await repairJob.complete(claimed, outcome);
        return outcome;
      };
      expect(await runRepair(new Date(Date.now() + 1000))).toEqual({
        retryable: PROVIDER_RECEIPT_RECONCILE_REVIVED,
      });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("pending");
      await runEffectSweep(db, { effectIds: [effectId], limit: 1 });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("succeeded");
      expect(await readReceipt()).toMatchObject({ resolution: "unmatched" });
      expect(await runRepair(new Date(Date.now() + 60 * 60_000))).toEqual({ next: null });
      expect(await readReceipt()).toMatchObject({ repairDueAt: null });

      await expect(
        drainRetentionJobs(db, new Date(Date.now() + 60 * 60_000)),
      ).resolves.toMatchObject({ tasksDeleted: 1 });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });

    it("settles a pending receipt whose one repair episode is exhausted, without reviving it", async () => {
      const { s, receiptId, effectId, readReceipt } = await orphanReceipt();
      await db
        .update(providerEventReceipts)
        .set({ repairRetryLastError: "retry_exhausted_24h" })
        .where(eq(providerEventReceipts.id, receiptId));

      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      expect(await readReceipt()).toMatchObject({ resolution: "ignored", repairDueAt: null });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("dead");

      await expect(
        drainRetentionJobs(db, new Date(Date.now() + 60 * 60_000)),
      ).resolves.toMatchObject({ tasksDeleted: 1 });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });

    it("revives a closed task's dead reconcile once: a live observation and its later death start no new episode", async () => {
      const { s, receiptId, effectId, readReceipt } = await orphanReceipt();
      await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
      const repairJob = createProviderMergeBindingRepairJob(db);
      const at = (ms: number) => new Date(Date.now() + ms);
      const [claimed] = await repairJob.claim(db, { limit: 1, now: at(1000) });
      if (!claimed) throw new Error("receipt repair is not due");
      const outcome = await repairJob.run(claimed);
      expect(outcome).toEqual({ retryable: PROVIDER_RECEIPT_RECONCILE_REVIVED });
      await repairJob.complete(claimed, outcome);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("pending");
      const fenced = await readReceipt();
      expect(fenced?.repairRetryFirstFailedAt).toBeInstanceOf(Date);

      // Due again while the revived reconcile is live: retired, not observed as success.
      expect(await repairJob.claim(db, { limit: 1, now: at(60 * 60_000) })).toEqual([]);
      expect(await readReceipt()).toMatchObject({
        repairDueAt: null,
        repairRetryFirstFailedAt: fenced?.repairRetryFirstFailedAt,
      });

      // The revived reconcile exhausts its own retries; its death re-arms repair, which is retired.
      await db.update(taskEffects).set({ state: "dead" }).where(eq(taskEffects.id, effectId));
      await armProviderMergeRepair(db, { receiptId });
      expect((await readReceipt())?.repairDueAt).toBeInstanceOf(Date);
      expect(await repairJob.claim(db, { limit: 1, now: at(2 * 60 * 60_000) })).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
      ).toBe("dead");

      await expect(drainRetentionJobs(db, at(3 * 60 * 60_000))).rejects.toThrow(
        "task-data-retention failed",
      );
      expect(await readReceipt()).toMatchObject({ resolution: "ignored" });
      await expect(drainRetentionJobs(db, at(4 * 60 * 60_000))).resolves.toMatchObject({
        tasksDeleted: 1,
      });
      expect(await taskExists(db, s.taskId)).toBe(false);
    });
  });

  describe("integration outbox blockers", () => {
    async function outboxTask(row: Partial<typeof integrationOutbox.$inferInsert>) {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40);
      const [op] = await db
        .insert(integrationOutbox)
        .values({
          accountId: s.accountId,
          projectId: s.projectId,
          taskId: s.taskId,
          subjectKind: "provider_projection",
          destination: { provider: "gitlab" } as never,
          op: "post",
          payload: { op: "post", text: "PR status" },
          idempotencyKey: ulid(),
          attempts: 1,
          ...row,
        })
        .returning();
      if (!op) throw new Error("outbox row missing");
      return { s, opId: op.id };
    }

    it.each(["spent", "dismissed", "parked"] as const)(
      "deletes a closed task whose unconfirmed outbox row has a %s reconcile and no live owner",
      async (kind) => {
        const { s, opId } = await outboxTask({
          status: "unconfirmed",
          reconcileAttempts: 1,
          reconcileLastErrorCode: kind === "parked" ? "external_cause_blocked" : "unknown",
          ...(kind === "dismissed" ? { resolution: "dismissed", resolvedAt: new Date() } : {}),
        });
        if (kind === "parked") {
          const causeId = ulid();
          await db.insert(externalFailureCauses).values({
            id: causeId,
            accountId: s.accountId,
            system: "gitlab",
            scopeKey: "gitlab:retention-test",
            workKind: "forge_outbox:reconcile",
            credentialKey: "retention-test",
            blockedAt: new Date(),
          });
          await db.insert(externalFailureBlockedWork).values({
            causeId,
            workKind: "integration_outbox",
            workId: opId,
            taskId: s.taskId,
            projectId: s.projectId,
            blockedAt: new Date(),
          });
        }

        await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
        expect(await taskExists(db, s.taskId)).toBe(false);
        expect(
          await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, opId)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(externalFailureBlockedWork)
            .where(eq(externalFailureBlockedWork.workId, opId)),
        ).toEqual([]);
      },
    );

    it.each([
      [
        "a scheduled reconcile",
        { status: "unconfirmed", reconcileDueAt: new Date(Date.now() + DAY_MS) },
      ],
      [
        "a claimed reconcile",
        {
          status: "unconfirmed",
          reconcileClaimToken: "live",
          reconcileClaimExpiresAt: new Date(Date.now() + 60 * 60_000),
        },
      ],
      [
        "a live dispatch lease",
        {
          status: "failed",
          providerDispatchStartedAt: new Date(),
          providerDispatchLeaseUntil: new Date(Date.now() + 60 * 60_000),
        },
      ],
      ["a send in flight", { status: "sending" }],
    ] as const)(
      "keeps a closed task whose outbox row has %s and names the outbox",
      async (_label, row) => {
        const { s } = await outboxTask(row);

        await expect(drainRetentionJobs(db)).rejects.toThrow("task-data-retention failed");
        expect(await taskExists(db, s.taskId)).toBe(true);
        const [task] = await db
          .select({ lastError: tasks.taskDataRetentionRetryLastError })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        expect(task?.lastError).toBe("integration_outbox_work_pending");
      },
    );
  });

  it("deletes an expired collab parent and preserves its surviving child's review actor", async () => {
    const { parent, child, admission, linkId } = await scaffoldLinkedCollabChild(db);
    await clearUnlaunchedWorkspace(db, parent.taskId);
    await updateTaskPolicy(db, child.taskId, { deliveryCode: "not_required", userManaged: false });
    await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
    const submitted = await seedSubmittedResult(db, child.taskId, "Reviewable linked Result");
    const accepted = await acceptResultAttempt(db, {
      taskId: child.taskId,
      ...submitted,
      actor: { kind: "agent", id: parent.coordinator.id },
      decision: "accept",
      commandId: "test:linked-child:accept-before-retention",
      parentAcceptance: {
        kind: "collab_parent",
        parentTaskId: parent.taskId,
        admissionId: admission.id,
        actorAgentId: parent.coordinator.id,
      },
    });
    if ("kind" in accepted) throw new Error("expected a committed review");

    await claimTaskCloseTransition(db, parent.taskId, {
      status: "completed",
      cause: "user",
      commandId: "test:collab-parent:close-before-retention",
      ingress: "browser",
      eagerDevNotification: false,
    });
    expect(await readTaskStatus(db, parent.taskId)).toBe("completed");
    await ageTask(db, parent.taskId, 40);

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    await expect(taskExists(db, parent.taskId)).resolves.toBe(false);
    await expect(taskExists(db, child.taskId)).resolves.toBe(true);
    expect(await db.select().from(agents).where(eq(agents.id, parent.coordinator.id))).toEqual([]);
    expect(
      await db.select().from(resultReviews).where(eq(resultReviews.id, accepted.reviewId)),
    ).toMatchObject([
      {
        taskId: child.taskId,
        state: "committed",
        goalieAgentId: null,
        deletedGoalieAgentId: parent.coordinator.id,
      },
    ]);
  });

  it("expires a collab parent and keeps its linked child's propagated document grant", async () => {
    const seeded = await seedCollabCitedChildGrant(db);
    await clearUnlaunchedWorkspace(db, seeded.parent.taskId);
    await flushBackgroundWork();
    await claimTaskCloseTransition(db, seeded.parent.taskId, {
      status: "completed",
      cause: "user",
      commandId: "test:collab-parent:grant-before-retention",
      ingress: "browser",
      eagerDevNotification: false,
    });
    await ageTask(db, seeded.parent.taskId, 40);
    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    await expect(taskExists(db, seeded.parent.taskId)).resolves.toBe(false);
    await expect(taskExists(db, seeded.child.taskId)).resolves.toBe(true);
    await expectCollabCitedGrantSurvives(db, seeded);
  });

  it("keeps an archived child while a goal-child notice names it or its goal is open", async () => {
    const goal = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      taskNumber: 1,
      taskSlug: "retention-goal-notice-owner",
    });
    await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      taskStatus: "completed",
      withWorker: false,
      taskNumber: 2,
      taskSlug: "retention-goal-notice-child",
    });
    await updateTaskPolicy(db, child.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    await ageTask(db, child.taskId, 40);
    const noticeId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: noticeId,
      taskId: goal.taskId,
      targetAgentId: goal.coordinator.id,
      payload: "review the retained child",
      kind: "goal_child_notice",
      sourceChildTaskId: child.taskId,
    });

    vi.mocked(cleanupTaskWorktrees).mockClear();
    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 0 });
    await expect(taskExists(db, child.taskId)).resolves.toBe(true);
    expect(cleanupTaskWorktrees).not.toHaveBeenCalled();

    await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.id, noticeId));
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: new Date() })
      .where(eq(tasks.id, child.taskId));
    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 0 });
    await expect(taskRow(db, child.taskId)).resolves.toMatchObject({ goalTaskId: goal.taskId });

    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "user",
        finishedAt: new Date(Date.now() - 40 * DAY_MS),
      })
      .where(eq(taskStates.taskId, goal.taskId));
    await db
      .update(tasks)
      .set({ taskDataRetentionDueAt: new Date() })
      .where(eq(tasks.id, goal.taskId));
    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 2 });
    await expect(taskExists(db, child.taskId)).resolves.toBe(false);
    await expect(taskExists(db, goal.taskId)).resolves.toBe(false);
  });

  async function seedAttachedDocument(
    s: ScaffoldResult,
    input: { id: string; placement: "task" | "library"; attachedBy: string[] },
  ) {
    await insertDocumentFixtures(db, {
      id: input.id,
      projectId: s.projectId,
      taskId: input.placement === "task" ? s.taskId : null,
      placement: input.placement,
      seq: 1,
      title: "Attached",
      body: "Attached",
      sourceTaskId: input.placement === "task" ? s.taskId : null,
      sourceTaskNumber: input.placement === "task" ? s.taskNumber : null,
      sourceTaskTitle: input.placement === "task" ? "Attached source" : null,
      currentRevisionId: `${input.id}-revision`,
    });
    await db.insert(documentRevisions).values({
      id: `${input.id}-revision`,
      projectId: s.projectId,
      documentId: input.id,
      version: 1,
      canonicalMarkdown: "Attached",
      contentHash: revisionContentHash("Attached", "Attached"),
      title: "Attached",
      rationale: "Retention fixture",
      sourceKind: "backfill",
    });
    for (const [index, taskId] of input.attachedBy.entries()) {
      await insertTaskDocumentAttachmentFixture(db, {
        id: `${input.id}-attachment-${String(index)}`,
        projectId: s.projectId,
        documentId: input.id,
        taskId,
        role: "reference",
        consumedRevisionId: `${input.id}-revision`,
        grantedByUserId: s.userId,
      });
    }
  }

  it("preserves every telemetry count for a retained task with launches, a completed validation and an unpinned document", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    if (!s.worker) throw new Error("Expected a worker");
    const createdAt = new Date("2026-11-17T12:00:00Z");
    await db.update(tasks).set({ createdAt, source: "webhook" }).where(eq(tasks.id, s.taskId));
    await db.update(agents).set({ lastSpawnAt: createdAt }).where(eq(agents.id, s.worker.id));
    const validatorRole = ulid();
    await db.insert(roles).values({
      id: validatorRole,
      projectId: s.projectId,
      name: "validator",
      description: "Validator",
      systemPrompt: "Validate",
      agent: { type: "codex", model: "test" },
      isValidator: true,
    });
    await db.insert(agents).values({
      taskId: s.taskId,
      roleId: validatorRole,
      state: "unknown",
      agentConfig: { type: "codex", model: "test" },
      worktreePath: "",
      branchName: "validator",
      wireName: "validator",
      instanceIndex: 1,
      lastSpawnAt: createdAt,
    });
    const planId = ulid();
    await db.transaction(async (tx) => {
      await ensureTaskPlanCycleClaimTx(tx, s.taskId, 1, createdAt);
      await tx.insert(plans).values({
        id: planId,
        taskId: s.taskId,
        content: "Plan",
        approvalStatus: "approved",
        cycle: 1,
        revision: 1,
        isCurrent: true,
      });
    });
    await seedValidationRound(db, s, {
      target: { targetKind: "plan", planId },
      status: "settled",
      passes: [
        {
          kind: "plan",
          status: "completed",
          requestedRoleId: validatorRole,
          requestedRoleSlug: "validator",
          isReverification: false,
          purpose: "fresh",
          requesterKind: "system",
        },
      ],
    });
    const documentId = "telemetry-retention-document";
    await seedAttachedDocument(s, { id: documentId, placement: "task", attachedBy: [s.taskId] });
    await db.update(documents).set({ createdAt }).where(eq(documents.id, documentId));
    await ageTask(db, s.taskId, 40);
    const identity = await ensureTelemetrySettings(db);
    const capture = () =>
      collectHeartbeat(db, identity, { env: {}, now: new Date(+createdAt + DAY_MS) });
    const before = await capture();
    expect(before.accounts).toHaveLength(1);
    expect(before.accounts[0]).toMatchObject({
      tasks_created_7d: 1,
      tasks_with_worker_7d: 1,
      tasks_without_worker_7d: 0,
      tasks_validated_7d: 1,
      tasks_by_source_7d: { webhook: 1 },
      launched_agents_7d_by_adapter: { claude: 1, codex: 1 },
      documents_created_7d: 1,
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(await db.select().from(documents).where(eq(documents.id, documentId))).toEqual([]);
    expect(await capture()).toEqual(before);
  });

  it("deletes a closed task with an active attachment and the task document only it attaches", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    await seedAttachedDocument(s, {
      id: "retention-attached-document",
      placement: "task",
      attachedBy: [s.taskId],
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(
      await db.select().from(documents).where(eq(documents.id, "retention-attached-document")),
    ).toEqual([]);
    expect(await db.select().from(taskAttachments)).toEqual([]);
  });

  it("keeps an attached library document while deleting the closed task that attaches it", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    await seedAttachedDocument(s, {
      id: "retention-library-document",
      placement: "library",
      attachedBy: [s.taskId],
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(
      await db.select().from(documents).where(eq(documents.id, "retention-library-document")),
    ).toHaveLength(1);
    expect(await db.select().from(taskAttachments)).toEqual([]);
  });

  async function seedOwnedMirror(s: ScaffoldResult, documentId: string) {
    const { integration, binding, providerScopeId } = await seedSlackIntegration(db, s);
    await db.insert(integrationEntities).values({
      id: `${documentId}-entity`,
      accountId: s.accountId,
      providerScopeId,
      accountIntegrationId: integration.id,
      entityKind: "document",
      externalId: `F-${documentId}`,
    });
    await db.insert(documentBindings).values({
      id: `${documentId}-binding`,
      accountId: s.accountId,
      projectId: s.projectId,
      documentId,
      accountIntegrationId: integration.id,
      providerScopeId,
      integrationEntityId: `${documentId}-entity`,
      projectIntegrationId: binding.id,
      origin: "owned",
      // A mirror still provisioning leaves the document under native authority.
      state: "provisioning",
      creationProvenance: "fixture",
    });
    return `${documentId}-binding`;
  }

  async function bindingDocument(bindingId: string) {
    const [row] = await db
      .select({ documentId: documentBindings.documentId })
      .from(documentBindings)
      .where(eq(documentBindings.id, bindingId));
    return row?.documentId;
  }

  async function documentExists(id: string) {
    return (await db.select().from(documents).where(eq(documents.id, id))).length === 1;
  }

  it("releases an attached Library document without detaching its mirror, then sweeps it once retention drops the attachment", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const documentId = "retention-released-document";
    await seedAttachedDocument(s, { id: documentId, placement: "library", attachedBy: [s.taskId] });
    const bindingId = await seedOwnedMirror(s, documentId);

    await expect(
      deleteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        { documentId, version: 1, rationale: "Hide it." },
      ),
    ).resolves.toMatchObject({ released: true });
    expect(await bindingDocument(bindingId)).toBe(documentId);
    expect(
      await db
        .select()
        .from(documentBindingWork)
        .where(eq(documentBindingWork.bindingId, bindingId)),
    ).toEqual([]);
    await expect(sweepReleasedDocuments(db)).resolves.toBe(0);

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await documentExists(documentId)).toBe(true);

    await expect(sweepReleasedDocuments(db)).resolves.toBe(1);
    expect(await documentExists(documentId)).toBe(false);
    expect(await bindingDocument(bindingId)).toBeNull();
    expect(
      await db
        .select({
          action: documentChangelog.action,
          version: documentChangelog.documentVersion,
          userId: documentChangelog.userId,
          rationale: documentChangelog.rationale,
        })
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, documentId)),
    ).toEqual([{ action: "delete", version: 2, userId: s.userId, rationale: "Hide it." }]);
  });

  it("sweep keeps a released document pinned after it was selected, with its mirror attached", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    const documentId = "retention-repinned-document";
    await seedAttachedDocument(s, { id: documentId, placement: "library", attachedBy: [] });
    const bindingId = await seedOwnedMirror(s, documentId);
    await db
      .update(documents)
      .set({ retentionState: "released", releasedAt: new Date(), releasedByUserId: s.userId })
      .where(eq(documents.id, documentId));

    // Insert the attachment after discovery, before the deletion transaction rechecks pins.
    jitHook.skip = 0;
    jitHook.beforeNext = async () => {
      await insertTaskDocumentAttachmentFixture(db, {
        id: `${documentId}-late-attachment`,
        projectId: s.projectId,
        documentId,
        taskId: s.taskId,
        role: "reference",
        consumedRevisionId: `${documentId}-revision`,
        grantedByUserId: s.userId,
      });
    };
    await expect(sweepReleasedDocuments(db)).resolves.toBe(0);
    expect(jitHook.beforeNext).toBeNull();

    expect(await documentExists(documentId)).toBe(true);
    expect(await bindingDocument(bindingId)).toBe(documentId);
    expect(
      await db
        .select()
        .from(documentBindingWork)
        .where(eq(documentBindingWork.bindingId, bindingId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(documentChangelog)
        .where(eq(documentChangelog.documentIdSnapshot, documentId)),
    ).toEqual([]);
  });

  it("sweeps a released document once its proposal task expires", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const documentId = "retention-released-proposal-document";
    await seedAttachedDocument(s, { id: documentId, placement: "library", attachedBy: [] });
    await db.insert(documentProposals).values({
      id: `${documentId}-proposal`,
      accountId: s.accountId,
      documentProjectId: s.projectId,
      documentId,
      number: 1,
      taskProjectId: s.projectId,
      taskId: s.taskId,
      taskCycle: 1,
      baseRevisionId: `${documentId}-revision`,
      rootProposalId: `${documentId}-proposal`,
      title: "Proposed",
      kind: "general",
      canonicalMarkdown: "Proposed text.",
      contentHash: `sha256:${"8".repeat(64)}`,
      rationale: "Proposal history.",
      createdByAgentWireName: "coordinator",
    });

    await expect(
      deleteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        { documentId, version: 1, rationale: "" },
      ),
    ).resolves.toMatchObject({ released: true });
    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    await expect(sweepReleasedDocuments(db)).resolves.toBe(1);
    expect(await documentExists(documentId)).toBe(false);
    expect(await proposalCount(documentId)).toBe(0);
  });

  async function seedProposal(
    s: Pick<ScaffoldResult, "accountId" | "projectId" | "userId">,
    input: {
      documentProjectId?: string;
      documentId: string;
      number: number;
      taskId: string | null;
      parent?: string;
      appliedRevisionId?: string;
    },
  ) {
    const id = `${input.documentId}-proposal-${String(input.number)}`;
    await db.insert(documentProposals).values({
      id,
      accountId: s.accountId,
      documentProjectId: input.documentProjectId ?? s.projectId,
      documentId: input.documentId,
      number: input.number,
      taskProjectId: s.projectId,
      taskId: input.taskId,
      taskCycle: 1,
      baseRevisionId: input.parent === undefined ? null : `${input.documentId}-revision`,
      parentProposalId: input.parent ?? null,
      rootProposalId: input.parent ?? id,
      title: "Proposed",
      kind: "general",
      canonicalMarkdown: "Proposed text.",
      contentHash: `sha256:${"9".repeat(64)}`,
      rationale: "Proposal history.",
      createdByAgentWireName: "coordinator",
      ...(input.appliedRevisionId === undefined
        ? {}
        : {
            state: "applied" as const,
            appliedRevisionId: input.appliedRevisionId,
            decidedByUserId: s.userId,
            decidedAt: new Date(),
          }),
    });
    return id;
  }

  async function proposalCount(documentId: string) {
    return (
      await db
        .select({ id: documentProposals.id })
        .from(documentProposals)
        .where(eq(documentProposals.documentId, documentId))
    ).length;
  }

  it("deletes a task document authored through its expiring task's proposals", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const documentId = "retention-proposal-authored-document";
    await seedAttachedDocument(s, { id: documentId, placement: "task", attachedBy: [] });
    const bindingId = await seedOwnedMirror(s, documentId);
    const root = await seedProposal(s, {
      documentId,
      number: 1,
      taskId: s.taskId,
      appliedRevisionId: `${documentId}-revision`,
    });
    await seedProposal(s, { documentId, number: 2, taskId: s.taskId, parent: root });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });

    expect(await documentExists(documentId)).toBe(false);
    expect(await proposalCount(documentId)).toBe(0);
    expect(await bindingDocument(bindingId)).toBeNull();
  });

  it("keeps a task document a live task still proposes against, detaching only expiring links", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const live = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      withWorker: false,
    });
    const documentId = "retention-live-proposal-document";
    await seedAttachedDocument(s, { id: documentId, placement: "task", attachedBy: [] });
    await seedProposal(s, { documentId, number: 1, taskId: s.taskId });
    await seedProposal(live, {
      documentProjectId: s.projectId,
      documentId,
      number: 2,
      taskId: live.taskId,
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });

    const [kept] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(kept).toMatchObject({ taskId: null, sourceTaskId: null, placement: "task" });
    expect(await proposalCount(documentId)).toBe(2);
    // An orphan the live proposal still pins stays for a later sweep.
    await expect(sweepReleasedDocuments(db)).resolves.toBe(0);
    expect(await documentExists(documentId)).toBe(true);
  });

  it("deletes another project's orphaned document and detaches its binding there when the proposal task expires", async () => {
    const owner = await scaffoldTask(db, { withWorker: false });
    const proposer = await scaffoldTask(db, {
      accountId: owner.accountId,
      userId: owner.userId,
      taskStatus: "completed",
      withWorker: false,
    });
    await ageTask(db, proposer.taskId, 40);
    const documentId = "retention-cross-project-orphan";
    await seedAttachedDocument(owner, { id: documentId, placement: "task", attachedBy: [] });
    await db
      .update(documents)
      .set({ taskId: null, sourceTaskId: null })
      .where(eq(documents.id, documentId));
    const bindingId = await seedOwnedMirror(owner, documentId);
    await seedProposal(proposer, {
      documentProjectId: owner.projectId,
      documentId,
      number: 1,
      taskId: proposer.taskId,
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });

    expect(await documentExists(documentId)).toBe(false);
    expect(await proposalCount(documentId)).toBe(0);
    expect(await bindingDocument(bindingId)).toBeNull();
  });

  it("sweeps unpinned orphaned task documents, reserved ones included, and keeps pinned orphans and Library documents", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const orphan = (id: string, seq: number) => ({
      id,
      projectId: s.projectId,
      placement: "task" as const,
      taskId: null,
      sourceTaskId: null,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Expired source",
      seq,
    });
    await db.insert(documents).values({ ...orphan("orphan-a-reserved", 2), state: "reserved" });
    await seedProposal(s, { documentId: "orphan-a-reserved", number: 1, taskId: null });
    for (const [index, id] of ["orphan-b-live", "orphan-c-attached", "orphan-d-pinned"].entries()) {
      await insertDocumentFixtures(db, {
        ...orphan(id, index + 3),
        title: id,
        body: id,
        currentRevisionId: `${id}-revision`,
        ...(id === "orphan-d-pinned" ? { retentionState: "pinned" as const } : {}),
      });
      await db.insert(documentRevisions).values({
        id: `${id}-revision`,
        projectId: s.projectId,
        documentId: id,
        version: 1,
        canonicalMarkdown: id,
        contentHash: revisionContentHash(id, id),
        title: id,
        rationale: "Orphan fixture",
        sourceKind: "backfill",
      });
    }
    await seedProposal(s, { documentId: "orphan-b-live", number: 1, taskId: null });
    await insertTaskDocumentAttachmentFixture(db, {
      id: "orphan-c-attachment",
      projectId: s.projectId,
      documentId: "orphan-c-attached",
      taskId: s.taskId,
      role: "reference",
      consumedRevisionId: "orphan-c-attached-revision",
      grantedByUserId: s.userId,
    });
    await seedAttachedDocument(s, { id: "orphan-e-library", placement: "library", attachedBy: [] });

    await expect(sweepReleasedDocuments(db)).resolves.toBe(2);

    expect(await documentExists("orphan-a-reserved")).toBe(false);
    expect(await documentExists("orphan-b-live")).toBe(false);
    expect(await proposalCount("orphan-b-live")).toBe(0);
    expect(await documentExists("orphan-c-attached")).toBe(true);
    expect(await documentExists("orphan-d-pinned")).toBe(true);
    expect(await documentExists("orphan-e-library")).toBe(true);
    expect(
      (
        await db
          .select({ id: analyticsArchivedDocuments.documentId })
          .from(analyticsArchivedDocuments)
          .where(
            inArray(analyticsArchivedDocuments.documentId, ["orphan-a-reserved", "orphan-b-live"]),
          )
      ).map((row) => row.id),
    ).toEqual(["orphan-b-live"]);
  });

  it("hard-deletes a Library document whose only proposals belong to expired tasks", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const documentId = "retention-dead-proposal-library";
    await seedAttachedDocument(s, { id: documentId, placement: "library", attachedBy: [] });
    await seedProposal(s, { documentId, number: 1, taskId: null });

    await expect(
      deleteDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        { documentId, version: 1, rationale: "" },
      ),
    ).resolves.toMatchObject({ released: false });
    expect(await documentExists(documentId)).toBe(false);
    expect(await proposalCount(documentId)).toBe(0);
  });

  it("sweep reaches an unpinned released document behind more pinned ones than one pass reads", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    const pinnedIds = Array.from(
      { length: 51 },
      (_, i) => `retention-a-pinned-${String(i).padStart(2, "0")}`,
    );
    for (const [index, id] of pinnedIds.entries()) {
      await insertDocumentFixtures(db, {
        id,
        projectId: s.projectId,
        placement: "library",
        seq: index + 1,
        title: id,
        body: id,
        retentionState: "released",
        releasedAt: new Date(),
      });
      await db.insert(documentRevisions).values({
        id: `revision-fixture-${id}`,
        projectId: s.projectId,
        documentId: id,
        version: 1,
        canonicalMarkdown: id,
        contentHash: revisionContentHash(id, id),
        title: id,
        rationale: "Retention fixture",
        sourceKind: "backfill",
      });
      await insertTaskDocumentAttachmentFixture(db, {
        id: `${id}-attachment`,
        projectId: s.projectId,
        documentId: id,
        taskId: s.taskId,
        role: "reference",
        consumedRevisionId: `revision-fixture-${id}`,
        grantedByUserId: s.userId,
      });
    }
    const eligible = "retention-z-eligible";
    await insertDocumentFixtures(db, {
      id: eligible,
      projectId: s.projectId,
      placement: "library",
      seq: 100,
      title: eligible,
      body: eligible,
      retentionState: "released",
      releasedAt: new Date(),
    });
    await db.insert(documentRevisions).values({
      id: `revision-fixture-${eligible}`,
      projectId: s.projectId,
      documentId: eligible,
      version: 1,
      canonicalMarkdown: eligible,
      contentHash: revisionContentHash(eligible, eligible),
      title: eligible,
      rationale: "Retention fixture",
      sourceKind: "backfill",
    });

    await expect(sweepReleasedDocuments(db)).resolves.toBe(1);
    expect(await documentExists(eligible)).toBe(false);
    expect(
      await db.select({ id: documents.id }).from(documents).where(inArray(documents.id, pinnedIds)),
    ).toHaveLength(51);
  });

  it("detaches a task document that another live task still attaches", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const liveTaskId = await createProjectTask(db, s, { number: 2, status: "running" });
    await ageTask(db, s.taskId, 40);
    await seedAttachedDocument(s, {
      id: "retention-shared-document",
      placement: "task",
      attachedBy: [s.taskId, liveTaskId],
    });

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await taskExists(db, s.taskId)).toBe(false);
    const [kept] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, "retention-shared-document"));
    expect(kept).toMatchObject({ taskId: null, sourceTaskId: null });
    expect((await db.select().from(taskAttachments)).map((row) => row.taskId)).toEqual([
      liveTaskId,
    ]);
  });

  it("preserves a provider-bound document while deleting its expired source task", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const { integration, binding, providerScopeId } = await seedSlackIntegration(db, s);
    await insertDocumentFixtures(db, {
      id: "retention-bound-document",
      projectId: s.projectId,
      taskId: s.taskId,
      seq: 1,
      title: "Provider bound",
      body: "Provider bound",
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Provider bound source",
      currentRevisionId: "retention-bound-revision",
    });
    await db.insert(documentRevisions).values({
      id: "retention-bound-revision",
      projectId: s.projectId,
      documentId: "retention-bound-document",
      version: 1,
      canonicalMarkdown: "Provider bound",
      contentHash: revisionContentHash("Provider bound", "Provider bound"),
      title: "Provider bound",
      rationale: "Retention fixture",
      sourceKind: "backfill",
    });
    await db.insert(integrationEntities).values({
      id: "retention-provider-entity",
      accountId: s.accountId,
      providerScopeId,
      accountIntegrationId: integration.id,
      entityKind: "document",
      externalId: "F-retention",
    });
    await db.insert(documentBindings).values({
      id: "retention-document-binding",
      accountId: s.accountId,
      projectId: s.projectId,
      documentId: "retention-bound-document",
      accountIntegrationId: integration.id,
      providerScopeId,
      integrationEntityId: "retention-provider-entity",
      projectIntegrationId: binding.id,
      origin: "imported",
      creationProvenance: "fixture",
    });
    vi.mocked(cleanupTaskWorktrees).mockClear();
    const now = await dueWorkTime(db);

    const summary = await drainRetentionJobs(db, now);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    const cleanupOptions = vi.mocked(cleanupTaskWorktrees).mock.calls[0]?.[3];
    const beforeCleanup = cleanupOptions?.beforeCleanup;
    const token = cleanupOptions?.retentionClaim?.token;
    expect(beforeCleanup).toBeTypeOf("function");
    expect(token).toMatch(/\S/);
    // Permanent cleanup uses exact runtime owners.
    expect(cleanupTaskWorktrees).toHaveBeenCalledExactlyOnceWith(db, s.taskId, null, {
      deleteAllUploads: true,
      purgeSessions: true,
      beforeCleanup,
      retentionClaim: {
        ownerTaskId: s.taskId,
        token,
        clock: now,
      },
    });
    const [preserved] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, "retention-bound-document"));
    expect(preserved).toMatchObject({
      taskId: null,
      sourceTaskId: null,
      retentionState: "ordinary",
    });
  });

  it("preserves a state-pinned document while deleting its expired source task", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    await ageTask(db, s.taskId, 40);
    await insertDocumentFixtures(db, {
      id: "retention-state-pinned-document",
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "State-pinned source",
      currentRevisionId: "retention-state-pinned-revision",
      retentionState: "pinned",
      seq: 1,
      title: "State pinned",
      body: "State pinned",
    });
    await db.insert(documentRevisions).values({
      id: "retention-state-pinned-revision",
      projectId: s.projectId,
      documentId: "retention-state-pinned-document",
      version: 1,
      canonicalMarkdown: "State pinned",
      contentHash: revisionContentHash("State pinned", "State pinned"),
      title: "State pinned",
      rationale: "Retention fixture",
      sourceKind: "backfill",
    });
    vi.mocked(cleanupTaskWorktrees).mockClear();

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    const [preserved] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, "retention-state-pinned-document"));
    expect(preserved).toMatchObject({
      taskId: null,
      sourceTaskId: null,
      retentionState: "pinned",
    });
  });

  it("retains proposal snapshots while deleting the proposal task, then deletes them with the document owner's document", async () => {
    const owner = await scaffoldTask(db, {
      taskNumber: 1941,
      taskSlug: "retention-document-owner",
      withWorker: false,
    });
    const expiringTaskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: expiringTaskId,
        projectId: owner.projectId,
        workflowId: owner.workflowId,
        number: 1942,
        slug: "retention-proposal-task",
        title: "Expiring proposal task",
        content: "Propose against the owner's document.",
        requirePlanApproval: false,
        createdBy: owner.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: "test:retention-proposal-task",
      ingress: "browser",
      receipt: { scope: "project", scopeId: owner.projectId },
    });
    const [proposalAgent] = await db
      .insert(agents)
      .values({
        taskId: expiringTaskId,
        roleId: owner.coordinatorRoleId,
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: "",
        branchName: "retention-proposal-task",
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning();
    if (!proposalAgent) throw new Error("proposal agent fixture missing");
    await installLegacyTaskStatusPreset(db, expiringTaskId, "completed");
    await ageTask(db, expiringTaskId, 40);

    await insertDocumentFixtures(db, {
      id: "retention-cross-task-document",
      projectId: owner.projectId,
      taskId: owner.taskId,
      sourceTaskId: owner.taskId,
      sourceTaskNumber: owner.taskNumber,
      sourceTaskTitle: "Owner document",
      currentRevisionId: "retention-cross-task-revision",
      seq: 88,
      title: "Owner document",
      body: "Native authority stays here.",
    });
    await db.insert(documentRevisions).values({
      id: "retention-cross-task-revision",
      projectId: owner.projectId,
      documentId: "retention-cross-task-document",
      version: 1,
      canonicalMarkdown: "Native authority stays here.",
      contentHash: revisionContentHash("Owner document", "Native authority stays here."),
      title: "Owner document",
      kind: "general",
      rationale: "Retention fixture.",
      sourceKind: "agent",
    });
    await insertTaskDocumentAttachmentFixture(db, {
      id: "retention-revoked-attachment",
      projectId: owner.projectId,
      documentId: "retention-cross-task-document",
      taskId: expiringTaskId,
      role: "reference",
      consumedRevisionId: "retention-cross-task-revision",
      grantedByUserId: owner.userId,
      revokedAt: new Date(),
      revokedByUserId: owner.userId,
    });
    await db.insert(documentProposals).values({
      id: "retention-cross-task-proposal",
      accountId: owner.accountId,
      documentProjectId: owner.projectId,
      documentId: "retention-cross-task-document",
      number: 1,
      taskProjectId: owner.projectId,
      taskId: expiringTaskId,
      taskCycle: 1,
      baseRevisionId: "retention-cross-task-revision",
      rootProposalId: "retention-cross-task-proposal",
      title: "Owner document from B",
      kind: "general",
      canonicalMarkdown: "Task B's pending text.",
      contentHash: `sha256:${"7".repeat(64)}`,
      rationale: "Task B proposal.",
      createdByAgentId: proposalAgent.id,
      createdByAgentWireName: proposalAgent.wireName,
    });

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, expiringTaskId)).toBe(false);
    const [document] = await db
      .select()
      .from(documents)
      .where(eq(documents.id, "retention-cross-task-document"));
    expect(document).toMatchObject({
      taskId: owner.taskId,
      sourceTaskId: owner.taskId,
      title: "Owner document",
      body: "Native authority stays here.",
    });
    const [proposal] = await db
      .select()
      .from(documentProposals)
      .where(eq(documentProposals.id, "retention-cross-task-proposal"));
    expect(proposal).toMatchObject({
      taskId: null,
      createdByAgentId: null,
      taskProjectId: owner.projectId,
      createdByAgentWireName: "coordinator",
      state: "pending",
    });

    const updated = await mcpPatchDocument(
      db,
      buildMcpSession(owner, "coordinator", { taskDeliveryCode: "not_required" }),
      {
        document_id: `unc://${owner.projectSlug}/document/88`,
        old_string: "Native authority stays here.",
        new_string: "Native authority still belongs to task A.",
        rationale: "Prove the surviving owner can still edit.",
      },
    );
    expect(updated.body).toBe("Native authority still belongs to task A.");

    const ownerState = await resolveTaskState(db, owner.taskId);
    if (!ownerState) throw new Error("owner lifecycle fixture missing");
    await claimTaskCloseTransition(db, owner.taskId, {
      status: "completed",
      cause: "user",
      commandId: "test:retention-document-owner:complete",
      ingress: "browser",
      expectedRevision: ownerState.revision,
      eagerDevNotification: false,
    });
    await ageTask(db, owner.taskId, 40);

    const ownerSummary = await drainRetentionJobs(db);

    expect(ownerSummary.tasksDeleted).toBe(1);
    expect(await taskExists(db, owner.taskId)).toBe(false);
    expect(
      await db.select().from(documents).where(eq(documents.id, "retention-cross-task-document")),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.id, "retention-cross-task-proposal")),
    ).toEqual([]);
  });

  it("re-arms a group blocked by a running member when that member closes", async () => {
    const closed = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const blockerId = await createProjectTask(db, closed, { number: 2, status: "running" });
    const result = await seedAcceptedResult(db, closed.taskId, "Blocked retention");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: closed.projectId,
      attemptId: result.attemptId,
      position: 0,
      registeredType: "task",
      role: "supporting",
      title: "Blocker",
      displayMetadata: {},
      directTaskId: blockerId,
    });
    await ageTask(db, closed.taskId, 40);

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 0 });
    expect(await taskRow(db, closed.taskId)).toMatchObject({ taskDataRetentionDueAt: null });

    const blockerState = await resolveTaskState(db, blockerId);
    if (!blockerState) throw new Error("blocker lifecycle fixture missing");
    await claimTaskCloseTransition(db, blockerId, {
      status: "completed",
      cause: "user",
      commandId: "test:retention-blocker:complete",
      ingress: "browser",
      expectedRevision: blockerState.revision,
      eagerDevNotification: false,
    });
    expect((await taskRow(db, blockerId))?.taskDataRetentionDueAt).toBeInstanceOf(Date);

    await expect(drainRetentionJobs(db, new Date(Date.now() + 31 * DAY_MS))).resolves.toMatchObject(
      { tasksDeleted: 2 },
    );
    expect(await taskExists(db, closed.taskId)).toBe(false);
    expect(await taskExists(db, blockerId)).toBe(false);
  });

  it("deletes a native task document whose only attachment is revoked", async () => {
    const s = await scaffoldTask(db, {
      taskNumber: 1943,
      taskSlug: "retention-revoked-only",
      taskStatus: "completed",
      withWorker: false,
    });
    await ageTask(db, s.taskId, 40);
    await insertDocumentFixtures(db, {
      id: "retention-revoked-only-document",
      projectId: s.projectId,
      taskId: s.taskId,
      sourceTaskId: s.taskId,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Revoked-only source",
      currentRevisionId: "retention-revoked-only-revision",
      seq: 89,
      title: "Revoked-only document",
      body: "No live grant retains this document.",
    });
    await db.insert(documentRevisions).values({
      id: "retention-revoked-only-revision",
      projectId: s.projectId,
      documentId: "retention-revoked-only-document",
      version: 1,
      canonicalMarkdown: "No live grant retains this document.",
      contentHash: revisionContentHash(
        "Revoked-only document",
        "No live grant retains this document.",
      ),
      title: "Revoked-only document",
      kind: "general",
      rationale: "Retention fixture.",
      sourceKind: "agent",
    });
    await insertTaskDocumentAttachmentFixture(db, {
      id: "retention-revoked-only-attachment",
      projectId: s.projectId,
      documentId: "retention-revoked-only-document",
      taskId: s.taskId,
      role: "reference",
      consumedRevisionId: "retention-revoked-only-revision",
      grantedByUserId: s.userId,
      revokedAt: new Date(),
      revokedByUserId: s.userId,
    });

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
    expect(
      await db.select().from(documents).where(eq(documents.id, "retention-revoked-only-document")),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.id, "retention-revoked-only-attachment")),
    ).toEqual([]);
  });

  it("removes a deleted task's card upserts and keeps its delete marker", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
    const kept = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await ageTask(db, s.taskId, 40);
    const journal = (taskId: string) =>
      db
        .select({ kind: taskCardChanges.kind })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, taskId));
    expect((await journal(s.taskId)).length).toBeGreaterThan(0);
    const keptRows = await journal(kept.taskId);

    await expect(drainRetentionJobs(db)).resolves.toMatchObject({ tasksDeleted: 1 });
    expect(await journal(s.taskId)).toEqual([{ kind: "delete" }]);
    expect(await journal(kept.taskId)).toEqual(keptRows);
  });

  it("keeps an archived task still within the retention window", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    await ageTask(db, s.taskId, 5); // 5 < 30

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, s.taskId)).toBe(true);
  });

  it("never deletes an unarchived failed task, even past the window", async () => {
    const s = await scaffoldTask(db, { taskStatus: "failed" });
    await ageTask(db, s.taskId, 100);

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, s.taskId)).toBe(true);
  });

  it("reaps a failure the user archived past the window", async () => {
    const s = await scaffoldTask(db, { taskStatus: "failed" });
    await ageTask(db, s.taskId, 100);
    await db
      .update(tasks)
      .set({ errorArchivedAt: new Date(Date.now() - 100 * DAY_MS) })
      .where(eq(tasks.id, s.taskId));

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(1);
    expect(await taskExists(db, s.taskId)).toBe(false);
  });

  it("ages an archived failure from the archival, not from the failure", async () => {
    const s = await scaffoldTask(db, { taskStatus: "failed" });
    await ageTask(db, s.taskId, 100);
    // Failed long ago, archived a minute ago: the window starts at the press.
    await db.update(tasks).set({ errorArchivedAt: new Date() }).where(eq(tasks.id, s.taskId));

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, s.taskId)).toBe(true);
  });

  it("skips a project whose retention is NULL (disabled)", async () => {
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    await ageTask(db, s.taskId, 100);
    await db
      .update(projects)
      .set({ taskDataRetentionDays: null })
      .where(eq(projects.id, s.projectId));

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, s.taskId)).toBe(true);
  });

  it("claims a bounded task deletion batch, then drains the remaining row", async () => {
    // Three eligible archived tasks, each in its own project.
    const scaffolds = [];
    for (let i = 0; i < 3; i++) {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40 + i);
      scaffolds.push(s);
    }

    const batch = await drainDueJob(db, "task-data-retention", new Date(), {
      limit: 2,
      maxBatches: 1,
    });

    expect(batch.claimed).toBe(2);
    const remaining = await Promise.all(scaffolds.map((s) => taskExists(db, s.taskId)));
    expect(remaining.filter(Boolean).length).toBe(1);
    expect((await drainRetentionJobs(db)).tasksDeleted).toBe(1);
  });

  it("drains exactly two eligible rows without another claim", async () => {
    // Two eligible tasks leave no further due task-data claims.
    const scaffolds = [];
    for (let i = 0; i < 2; i++) {
      const s = await scaffoldTask(db, { taskStatus: "completed", withWorker: false });
      await ageTask(db, s.taskId, 40 + i);
      scaffolds.push(s);
    }

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(2);
    const remaining = await Promise.all(scaffolds.map((s) => taskExists(db, s.taskId)));
    expect(remaining.filter(Boolean).length).toBe(0);
  });

  it("purges sessions only when cleanupTaskWorktrees is asked to (normal teardown does not)", async () => {
    // Directly exercise the gating in cleanupTaskWorktrees against a task with a
    // connected owning runtime: normal terminal teardown (no purgeSessions) must
    // NOT emit PurgeAgentSession — else a resumed task loses its transcript —
    // while the permanent-delete path (purgeSessions:true) must emit it.
    const s = await scaffoldTask(db, { taskStatus: "completed" });
    const execution = await seedRetentionExecution(db, s, "git");
    const { repoUrl } = FIXTURE_GIT_ROUTE;
    const [closed] = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskCompleted")));
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    if (!closed || !state) throw new Error("Missing terminal fixture");
    // Freeze the original path before normal teardown clears the agent projection.
    const intents = preallocateEffectIntents([
      {
        kind: "task_data_purge",
        target: s.taskId,
        payload: {
          sessionOwners: execution.executions.map((owner) => ({
            ...FIXTURE_GIT_ROUTE,
            agentId: owner.id,
            runtimeId: execution.runtimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
            worktreePath: owner.worktreePath,
          })),
        },
      },
    ]);
    await db.transaction((tx) =>
      armLifecycleEffects(
        tx,
        { taskId: s.taskId, lifecycleEventId: closed.id, originCycle: state.cycle },
        intents,
      ),
    );

    // Normal teardown: no purge.
    await cleanupTaskWorktrees(db, s.taskId, repoUrl, {});
    expect(purgeSessionCalls()).toHaveLength(0);
    const agentRows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
    expect(agentRows.map((row) => row.worktreePath)).toEqual(execution.executions.map(() => ""));

    // Permanent-delete path: purge emitted for the owning connected runtime.
    await cleanupTaskWorktrees(db, s.taskId, repoUrl, { purgeSessions: true });
    expectExactSessionPurges(s.taskId, execution, "git");
  });

  /** A finite task in released review has no archive anchor and stays retained. */
  it("never touches a FINITE task in released review, however old the release marker", async () => {
    const s = await scaffoldTask(db, { taskStatus: "review" });
    await seedRetentionExecution(db, s, "git");
    // A year in released review, with no `finishedAt` — `finishedAtFor('review')`
    // correctly returns null, which is the whole reason the parked-conversation
    // gap existed.
    const releasedAt = new Date(Date.now() - 365 * DAY_MS);
    await db.update(tasks).set({ dormantReleasedAt: releasedAt }).where(eq(tasks.id, s.taskId));

    const summary = await drainRetentionJobs(db);

    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, s.taskId)).toBe(true);
    const after = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
    expect(await readTaskStatus(db, after?.id)).toBe("review");
    expect(await readTaskFinishedAt(db, after?.id)).toBeNull();
    expect(after?.dormantReleasedAt?.getTime()).toBe(releasedAt.getTime());
    // No runtime reclaim was attempted against it.
    expect(purgeSessionCalls()).toHaveLength(0);
  });
});

/**
 * W4c — ageing off a RESTING CONVERSATION.
 *
 * The dormancy sweep (W4b) parks a conversation at `review` + `dormantReleasedAt`
 * with `finishedAt` NULL, which misses both of the archived pass's predicates, so
 * nothing ever reclaimed one. These tests pin the reap and, above all, the ANCHOR:
 * the window runs from the MOST RECENT park, so a thread woken and re-parked last
 * week survives while a genuinely quiet one does not.
 */
describe("drainRetentionJobs — resting conversations", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeEach(async () => {
    const created = await createTestDatabase();
    db = created.db;
    pglite = created.pglite;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it("keeps a collab dormant after unlink until its admitted child closes", async () => {
    const f = await scaffoldLinkedCollabChild(db);
    await parkConversation(db, f.parent, 100);
    const expectDormantWithOpenChild = async () => {
      expect(await resolveTaskState(db, f.parent.taskId)).toMatchObject({
        phase: "assess",
        assessMode: "dormant",
      });
      expect(await readTaskStatus(db, f.child.taskId)).toBe("running");
    };
    expect((await drainRetentionJobs(db)).conversationsReaped).toBe(0);
    await expectDormantWithOpenChild();

    await db.delete(projectLinks).where(eq(projectLinks.id, f.linkId));
    const afterUnlinkDueAt = (await taskRow(db, f.parent.taskId))?.conversationRetentionDueAt;
    if (!afterUnlinkDueAt) throw new Error("missing retention retry after the first drain");
    expect((await drainRetentionJobs(db, afterUnlinkDueAt)).conversationsReaped).toBe(0);
    await expectDormantWithOpenChild();
    const afterCloseDueAt = (await taskRow(db, f.parent.taskId))?.conversationRetentionDueAt;
    if (!afterCloseDueAt) throw new Error("missing retention retry after unlink");
    expect(afterCloseDueAt.getTime()).toBeGreaterThan(afterUnlinkDueAt.getTime());

    await claimTaskCloseTransition(db, f.child.taskId, {
      status: "cancelled",
      cause: "user",
      commandId: "test:linked-child:close",
      ingress: "browser",
      eagerDevNotification: false,
    });
    expect(await readTaskStatus(db, f.child.taskId)).toBe("cancelled");
    expect((await drainRetentionJobs(db, afterCloseDueAt)).conversationsReaped).toBe(1);
    expect(await readTaskStatus(db, f.parent.taskId)).toBe("completed");
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, f.parent.taskId), eq(taskEffects.effectKind, "goal_cascade")),
        ),
    ).toEqual([]);
  });

  it("reaps an expired conversation, then removes the never-restarted worker after reopen", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: true });
    const citedUploadId = await seedTaskUpload(db, s);
    const ordinaryUploadId = await seedTaskUpload(db, s);
    await citeUploadInHistoricalRevision(db, s, citedUploadId);
    // 100 days > DEFAULT_CONVERSATION_RETENTION_DAYS (90); the project sets no
    // override, so the default is what applies.
    const execution = await parkConversation(db, s, 100);
    const { binding } = await seedSlackIntegration(db, s);
    const context = await loadSlackBindingContext(db, {
      bindingId: binding.id,
      projectId: s.projectId,
    });
    if (!context) throw new Error("Slack binding is not accessible");

    await seedSlackTaskChannel(db, s, { channel: "C1", ts: "1.0" });

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(1);
    expect(await db.select().from(uploads).where(eq(uploads.id, ordinaryUploadId))).toEqual([]);
    expect(await db.select().from(uploads).where(eq(uploads.id, citedUploadId))).toEqual([]);

    const after = await taskRow(db, s.taskId);
    // Terminal status is `completed`, not `cancelled` — the thread ran its
    // course, it was not aborted by a human.
    expect(await readTaskStatus(db, after?.id)).toBe("completed");
    expect(await readTaskFinishedAt(db, after?.id)).not.toBeNull();

    const workerId = must(s.worker, "worker for expired task").id;
    const runtimeId = execution.runtimeId;
    const workerRemoval = await removalPending(db, runtimeId, workerId);
    expect(workerRemoval).toMatchObject({ scope: "agent" });
    const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
    const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    if (!closed?.lastLifecycleEventId || !coordinator) throw new Error("Missing closure owner");
    await runGuardedReopenCommand(db, {
      taskId: s.taskId,
      terminalEventId: closed.lastLifecycleEventId,
      commandId: "reopen-before-agent-removal",
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "success_followup", toPhase: "execute" },
      followupOwner: {
        agentId: coordinator.id,
        executionGeneration: coordinator.executionGeneration,
        branchName: coordinator.branchName,
      },
    });
    expect(await readTaskStatus(db, s.taskId)).toBe("running");
    expect(await removalPending(db, runtimeId, workerId)).toEqual(workerRemoval);

    const now = new Date();
    const session = await connectTestRuntime(db, runtimeId, { now });
    const [lease] = await claimDueWakeups(db, {
      lane: "service",
      now,
      limit: 1,
      localSessions: [session],
    });
    if (!lease) throw new Error("Missing removal wake");
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      return args[1].type === "RemoveAgent" ? { ...ack, result: { done: true } } : ack;
    });
    await sendAgentDataRemovals(
      {
        db,
        runtimeId,
        leaseToken: lease.leaseToken,
        leaseNow: () => now,
        authority: sessionAuthority(runtimeId, session.connectionId, session.activeConnectionSeq),
      },
      (row, result) => settleAgentDataRemoval(db, row, result),
    );
    expect(await removalPending(db, runtimeId, workerId)).toBeUndefined();
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "RemoveAgent")
        .map(([, command]) => command),
    ).toEqual(
      expect.arrayContaining([
        { type: "RemoveAgent", agentId: workerId },
        { type: "RemoveAgent", agentId: coordinator.id },
      ]),
    );
    expect((await db.select().from(agents).where(eq(agents.id, workerId)))[0]).toMatchObject({
      state: "unknown",
      pid: null,
      worktreePath: "",
      sessionId: null,
    });

    // The reap is a status transition, not a deletion: the row survives this run
    // and becomes eligible for the archived hard-delete pass only after it has
    // ALSO outlived `taskDataRetentionDays`.
    expect(await taskExists(db, s.taskId)).toBe(true);
    expect(summary.tasksDeleted).toBe(0);
    const terminal = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.taskId, s.taskId));
    expect(
      terminal.some(
        (op) => "op" in op.payload && op.payload.op === "status" && op.payload.state === "closed",
      ),
    ).toBe(true);
  });

  it("appends one TaskCompleted lifecycle fact, never SystemAutoReview", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running" });
    await parkConversation(db, s, 120);

    await drainRetentionJobs(db);

    const rows = await db.select().from(events).where(eq(events.taskId, s.taskId));
    const terminalEvents = rows.filter((event) => event.eventType === "TaskCompleted");
    expect(terminalEvents).toHaveLength(1);
    expect(terminalEvents[0]).toMatchObject({
      lifecycleSubjectKind: "task",
      payload: { type: "TaskCompleted", cause: "conversation" },
    });
    const cleanup = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
    expect(
      cleanup
        .filter((effect) => ["worktree_cleanup", "task_data_purge"].includes(effect.effectKind))
        .every((effect) => effect.originKey === `lifecycle:${terminalEvents[0]?.id ?? "missing"}`),
    ).toBe(true);
    // SystemAutoReview re-arms the review dwell/nudge anchors a conversation is
    // exempt from — the park avoids it for the same reason.
    expect(rows.some((e) => e.eventType === "SystemAutoReview")).toBe(false);
  });

  it("keeps a conversation parked within the window", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running" });
    const { parkedAt } = await parkConversation(db, s, 30); // 30 < 90

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(0);
    const after = await taskRow(db, s.taskId);
    expect(await readTaskStatus(db, after?.id)).toBe("review");
    expect(after?.dormantReleasedAt?.getTime()).toBe(parkedAt.getTime());
    expect(await readTaskFinishedAt(db, after?.id)).toBeNull();
    expect(purgeSessionCalls()).toHaveLength(0);
  });

  /**
   * THE ANCHOR TEST. The task record is 200 days old, but its exact lifecycle
   * dormant episode began 2 days ago. Creation time cannot make a current park
   * eligible. The episode-owned `dormantReleasedAt` keeps the thread.
   */
  it("does NOT reap a conversation that was woken and re-parked recently", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running" });
    const longAgo = new Date(Date.now() - 200 * DAY_MS);
    await db
      .update(tasks)
      .set({
        createdAt: longAgo,
        updatedAt: longAgo,
      })
      .where(eq(tasks.id, s.taskId));
    const { parkedAt: reparkedAt } = await parkConversation(db, s, 2);

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(0);
    const after = await taskRow(db, s.taskId);
    expect(await readTaskStatus(db, after?.id)).toBe("review");
    expect(after?.dormantReleasedAt?.getTime()).toBe(reparkedAt.getTime());
    expect(purgeSessionCalls()).toHaveLength(0);
  });

  it("honours conversationRetentionOverrideDays in both directions", async () => {
    // Short override: reaped well before the 90-day default would fire.
    const shortProj = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, shortProj, 10);
    await db
      .update(projects)
      .set({ conversationRetentionOverrideDays: 7 })
      .where(eq(projects.id, shortProj.projectId));

    // Long override: survives an age the default would have reaped.
    const longProj = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, longProj, 200);
    await db
      .update(projects)
      .set({ conversationRetentionOverrideDays: 3650 })
      .where(eq(projects.id, longProj.projectId));

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(1);
    expect(await readTaskStatus(db, (await taskRow(db, shortProj.taskId))?.id)).toBe("completed");
    expect(await readTaskStatus(db, (await taskRow(db, longProj.taskId))?.id)).toBe("review");
  });

  /**
   * THE NULL-SEMANTICS TRAP. `taskDataRetentionDays` NULL means DISABLED;
   * `conversationRetentionOverrideDays` NULL means USE THE DEFAULT. Two adjacent
   * retention columns with opposite null semantics is exactly the mistake the
   * `Override` suffix exists to prevent, so one project pins both halves at once:
   * the archived task is spared and the resting conversation is still reaped.
   */
  it("reaps conversations on a project whose taskDataRetentionDays is NULL (opposite null semantics)", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, s, 100);
    await db
      .update(projects)
      .set({ taskDataRetentionDays: null, conversationRetentionOverrideDays: null })
      .where(eq(projects.id, s.projectId));
    // An archived finite task in the same project, well past any window.
    const archived = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskStatus: "completed",
      withWorker: false,
      taskNumber: 2,
      taskSlug: "task-2",
    });
    await db
      .update(tasks)
      .set({ projectId: s.projectId, ...(await fixtureCodePin(db, s.projectId)) })
      .where(eq(tasks.id, archived.taskId));
    await ageTask(db, archived.taskId, 400);

    const summary = await drainRetentionJobs(db);

    // Archived retention is OFF for this project — the finite task is untouched.
    expect(summary.tasksDeleted).toBe(0);
    expect(await taskExists(db, archived.taskId)).toBe(true);
    // Conversation retention has no "off" — the default applies and the thread is reaped.
    expect(summary.conversationsReaped).toBe(1);
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("completed");
  });

  it("ignores a conversation that is not parked (running, or review with no release marker)", async () => {
    const running = await scaffoldTask(db, { taskStatus: "running", withWorker: false });

    const noMarker = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, noMarker, 300);
    await db.update(tasks).set({ dormantReleasedAt: null }).where(eq(tasks.id, noMarker.taskId));

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(0);
    expect(await readTaskStatus(db, (await taskRow(db, running.taskId))?.id)).toBe("running");
    expect(await readTaskStatus(db, (await taskRow(db, noMarker.taskId))?.id)).toBe("review");
  });

  // Scratch cleanup uses the frozen execution path and never needs a Git route.
  it("reaps on a REPO-LESS project, addressing the runtime commands without a repo", async () => {
    const s = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      repository: false,
    });
    const memoryId = await addSharedMemory(db, s);
    const execution = await parkConversation(db, s, 100);

    const summary = await drainRetentionJobs(db);
    await runEffectSweep(db, {
      lane: "runtime",
      kinds: ["agent_session_purge", "worktree_cleanup"],
    });

    expect(summary.conversationsReaped).toBe(1);
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("completed");
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]?.id).toBe(
      memoryId,
    );
    // No repo on either reclaim command — the runtime reads that as "scratch
    // workspace", which is exactly where a repo-less agent's cwd and transcript are.
    expectExactSessionPurges(s.taskId, execution, "scratch");
    const removals = commandCalls("RemoveWorktree");
    expect(removals).toHaveLength(execution.executions.length);
    expect(removals.every((r) => !("repoUrl" in r.command) || !r.command.repoUrl)).toBe(true);
  });

  it("never reaps a kind='goal' task, even shaped like a parked conversation", async () => {
    // No goal is conversational today, so this is a guard rather than a live
    // case — but completing a goal outside `cascadeGoalTerminal` would strand its
    // children.
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, s, 300);
    await updateTaskPolicy(db, s.taskId, { kind: "goal" });

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(0);
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("review");
  });

  it("rolls the claim back when the reclaim throws, so the next run retries", async () => {
    // A failed reclaim must not leave a `completed` task whose data was never
    // reclaimed: it would no longer match this pass's `status='review'` predicate
    // and would be invisible to it forever (and to the archived pass too, when
    // that project has retention disabled).
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    const memoryId = await addSharedMemory(db, s);
    await parkConversation(db, s, 100);
    vi.mocked(cleanupTaskWorktrees).mockRejectedValueOnce(new Error("reclaim exploded"));

    const summary = await drainRetentionJobs(db);

    expect(summary.conversationsReaped).toBe(1);
    const after = await taskRow(db, s.taskId);
    expect(await readTaskStatus(db, after?.id)).toBe("completed");
    expect(await readTaskFinishedAt(db, after?.id)).not.toBeNull();
    expect((await db.select().from(memories).where(eq(memories.id, memoryId)))[0]?.id).toBe(
      memoryId,
    );
    expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).toEqual(
      expect.arrayContaining([expect.objectContaining({ effectKind: "worktree_cleanup" })]),
    );
    const retry = await drainRetentionJobs(db);
    expect(retry.conversationsReaped).toBe(0);
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("completed");
  });

  it("restores the parked state when durable Slack terminal arming fails", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, s, 100);
    const { binding } = await seedSlackIntegration(db, s);
    const context = await loadSlackBindingContext(db, {
      bindingId: binding.id,
      projectId: s.projectId,
    });
    if (!context) throw new Error("Slack binding is not accessible");

    await seedSlackTaskChannel(db, s, { channel: "C1", ts: "1.0" });
    vi.spyOn(coreLifecycle, "armChannelTerminalResult").mockRejectedValueOnce(
      new Error("arming failed"),
    );

    await expect(drainRetentionJobs(db)).rejects.toThrow("conversation-retention failed");
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("review");
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.taskId, s.taskId)),
    ).toEqual([]);
  });

  it("repeated due-job drains reap a conversation exactly once", async () => {
    const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await parkConversation(db, s, 100);

    const a = await drainRetentionJobs(db);
    const b = await drainRetentionJobs(db);

    expect(a.conversationsReaped + b.conversationsReaped).toBe(1);
    expect(await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)).toBe("completed");
    // One completion fact survives repeated drain attempts.
    const evs = await db.select().from(events).where(eq(events.taskId, s.taskId));
    expect(evs.filter((event) => event.eventType === "TaskCompleted")).toHaveLength(1);
  });

  it("claims a bounded conversation batch and drains the remaining park", async () => {
    const scaffolds = [];
    for (let i = 0; i < 3; i++) {
      const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      await parkConversation(db, s, 100 + i);
      scaffolds.push(s);
    }

    const batch = await drainDueJob(db, "conversation-retention", new Date(), {
      limit: 2,
      maxBatches: 1,
    });

    expect(batch.claimed).toBe(2);
    const statuses = await Promise.all(
      scaffolds.map(async (s) => await readTaskStatus(db, (await taskRow(db, s.taskId))?.id)),
    );
    expect(statuses.filter((st) => st === "completed")).toHaveLength(2);
    expect((await drainRetentionJobs(db)).conversationsReaped).toBe(1);
  });
});

describe("retention job registration gates", () => {
  const retentionNames = [
    "integration-inbox-retention",
    "integration-outbox-retention",
    "task-data-retention",
    "conversation-retention",
    "released-document-cleanup",
  ];
  // Quiescence is domain work, independent of every retention gate.
  const existingNames = [
    "account-key-reseal",
    "pat-host-retirement",
    "external-failure-unblock-sweep",
    "email-outbox",
    "integration-inbox-delivery",
    "integration-mailbox-drain",
    "task-quiescence",
    "fork-spawn-reissue",
    "fork-slot-admission",
    "routed-task-auto-start",
    "remote-hook-change-consumer",
    "forge-pinned-delivery",
    "forge-pinned-retention",
    "remote-hook-cleanup",
    "hard-deletion-completion",
    "remote-hook-reconcile",
    "mcp-config-delivery",
    "mcp-oauth-refresh-replay",
    "followup-recovery",
    "project-quota-policy-publication",
    "goalie-owner-intents",
    "obsolete-validation-round-repair",
    "review-ready-notification",
    "task-notification-conditions",
    "notification-subject-conditions",
    "poll-guardrail-history-retention",
    "runtime-safety-check",
    "null-runtime-stranded-repair",
    "socket-free-effects",
    "closed-task-pending-input-orphans",
    "recycle-wedged-cleanup-repair",
    "released-result-publication-repair",
    "effect-lease-recovery",
    "runtime-connection-lease-expiry",
    "stranded-spawn-failed-reconcile",
    "web-push",
    "webhook-delivery-recovery",
    "github-app-installation-reconcile",
    "remote-hook-cleanup-expiry",
    "forge-pinned-direct",
    "result-input-invalidation",
    "git-push-deadline",
    "forge-pinned-ci",
    "forge-pinned-tags",
    "integration-channel-rebind",
    "integration-channel-status-refresh",
    "integration-decision-group",
    "integration-delivery-failures",
    "integration-outbox-dispatch",
    "integration-outbox-reconcile",
    "integration-schedule-tick",
    "integration-loop-seeds",
    "task-handoff-return",
  ];
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let unregister: (() => void) | undefined;
  let previousNames: string[];
  beforeEach(async () => {
    previousNames = registeredDueWorkJobs();
    expect(previousNames).toEqual([]);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("E2E_DB", undefined);
    vi.stubEnv("TASK_RETENTION_SWEEP_DISABLED", undefined);
    ({ db, pglite } = await createTestDatabase());
  });
  afterEach(async () => {
    unregister?.();
    unregister = undefined;
    vi.unstubAllEnvs();
    resetServerEnvCache();
    await destroyTestDatabase(pglite);
    expect(registeredDueWorkJobs()).toEqual(previousNames);
  });
  it.each([
    {
      name: "excludes both task retention jobs under the test gate without opt-in",
      includeRetention: false,
      disabled: undefined,
      e2eDb: undefined,
      nodeEnv: "test",
      enabled: false,
    },
    {
      name: "includes all retention jobs with explicit retention opt-in",
      includeRetention: true,
      disabled: undefined,
      e2eDb: undefined,
      nodeEnv: "test",
      enabled: true,
    },
    {
      name: "excludes both task retention jobs when the kill switch is true without opt-in",
      includeRetention: false,
      disabled: "true",
      e2eDb: undefined,
      nodeEnv: "production",
      enabled: false,
    },
    {
      name: "includes retention when the kill switch is false with opt-in",
      includeRetention: true,
      disabled: "false",
      e2eDb: undefined,
      nodeEnv: "test",
      enabled: true,
    },
    {
      name: "includes retention when the kill switch is false in production without opt-in",
      includeRetention: false,
      disabled: "false",
      e2eDb: undefined,
      nodeEnv: "production",
      enabled: true,
    },
    {
      name: "includes all retention jobs with opt-in despite all three environment gates",
      includeRetention: true,
      disabled: "true",
      e2eDb: "pglite",
      nodeEnv: "test",
      enabled: true,
    },
  ])("$name", ({ includeRetention, disabled, e2eDb, nodeEnv, enabled }) => {
    vi.stubEnv("TASK_RETENTION_SWEEP_DISABLED", disabled);
    vi.stubEnv("UNC_CLOUD_ACCESS", "none");
    vi.stubEnv("UNC_PUBLIC_URL", "https://example.test");
    resetServerEnvCache();
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("E2E_DB", e2eDb);
    unregister = registerSchedulerDueWorkJobs(
      db,
      includeRetention ? { includeRetention: true } : {},
    );
    const names = registeredDueWorkJobs();
    expect(names).not.toContain("unc-breakout-container-repair");
    for (const name of existingNames) expect(names).toContain(name);
    for (const name of retentionNames) {
      if (enabled) expect(names).toContain(name);
      else expect(names).not.toContain(name);
    }
    expect([...names].sort()).toEqual(
      [
        "forge-pinned-ciLease",
        "forge-pinned-ciLeaseWake",
        "forge-pinned-ciWake",
        "forge-pinned-deliveryLease",
        "forge-pinned-facts",
        "forge-pinned-parked",
        "forge-pinned-reservations",
        "integration-remote-forge-loop-seeds",
        "remote-app-permission-refresh",
        "remote-hook-journal",
        "staged-forge-inbox-delivery",
        "staged-forge-mailbox",
        "staged-forge-outbox-dispatch",
        "staged-forge-outbox-reconcile",
        "file-storage-maintenance",
        ...existingNames,
        ...(enabled ? retentionNames : []),
        ...(includeRetention || (nodeEnv !== "test" && e2eDb === undefined)
          ? ["taskless-expiry"]
          : []),
        ...(nodeEnv !== "test" &&
        e2eDb !== "pglite" &&
        process.env.MEMORY_GRAPH_SWEEPER_DISABLED !== "true"
          ? ["memory-graph-refresh"]
          : []),
        ...(nodeEnv !== "test" && e2eDb !== "pglite"
          ? ["provider-merge-binding-repair", "slack-handoff-card-repair", ...SLACK_DUE_WORK_LANES]
          : []),
      ].sort(),
    );
  });
});

describe("retention aggregate authority tail", () => {
  let created: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeEach(async () => {
    created = await createTestDatabase();
  });
  afterEach(async () => {
    await destroyTestDatabase(created.pglite);
  });

  it.each(["account", "installation", "binding", "grant", "workspace", "link"] as const)(
    "rolls back all owner work on a %s evidence mismatch",
    async (kind) => {
      const { db } = created;
      const s = await scaffoldTask(db, { withWorker: false });
      const seeded = await seedSlackIntegration(db, s, {
        integration: { accessMode: "selected_projects" },
      });
      const link = {
        id: ulid(),
        accountId: s.accountId,
        sourceProjectId: s.projectId,
        targetProjectId: s.projectId,
      };
      await db.insert(projectLinks).values(link);
      const [original] = await db
        .select({ title: tasks.title })
        .from(tasks)
        .where(eq(tasks.id, s.taskId));
      await expect(
        db.transaction(async (tx) => {
          const [account] = await tx
            .select({ id: accounts.id, deletionStartedAt: accounts.deletionStartedAt })
            .from(accounts)
            .where(eq(accounts.id, s.accountId))
            .for("key share");
          const installation = await readInstallationAuthority(tx, seeded.integration.id);
          const [binding] = await tx
            .select(bindingAuthorityColumns)
            .from(projectIntegrations)
            .where(eq(projectIntegrations.id, seeded.binding.id))
            .for("key share");
          if (!account || !installation || !binding) throw new Error("Missing fixture authority");
          registerRetentionAggregateEvidence(tx, {
            accounts: [account],
            installations: [installation],
            bindings: [binding],
            links: [link],
          });
          await tx.update(tasks).set({ title: "must roll back" }).where(eq(tasks.id, s.taskId));
          switch (kind) {
            case "account":
              await tx
                .update(accounts)
                .set({ deletionStartedAt: new Date() })
                .where(eq(accounts.id, s.accountId));
              break;
            case "installation":
              await tx
                .update(accountIntegrations)
                .set({ lifecycleRevision: 1 })
                .where(eq(accountIntegrations.id, seeded.integration.id));
              break;
            case "binding":
              await tx
                .update(projectIntegrations)
                .set({ bindingRevision: binding.bindingRevision + 1 })
                .where(eq(projectIntegrations.id, binding.id));
              break;
            case "grant":
              await tx
                .delete(accountIntegrationProjects)
                .where(eq(accountIntegrationProjects.accountIntegrationId, installation.id));
              break;
            case "workspace":
              await tx
                .update(slackInstallationSecrets)
                .set({ externalWorkspaceId: "changed-workspace" })
                .where(eq(slackInstallationSecrets.accountIntegrationId, installation.id));
              break;
            case "link":
              await tx.delete(projectLinks).where(eq(projectLinks.id, link.id));
              break;
          }
        }),
      ).rejects.toBeInstanceOf(HardDeletePreparationChanged);
      expect(
        await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, s.taskId)),
      ).toEqual([original]);
    },
  );

  it("keeps default provider locks exclusive and lets Slack rebind choose non-key locks", async () => {
    const s = await scaffoldTask(created.db, { withWorker: false });
    const { integration, binding } = await seedSlackIntegration(created.db, s);
    const { db, queries } = observeTestDatabase(created.pglite);
    await db.transaction(async (tx) => {
      expect(
        await lockProviderSystemBindingContext(tx, {
          accountIntegrationId: integration.id,
          bindingId: binding.id,
          projectId: s.projectId,
          provider: "slack",
          lifecycleRevision: integration.lifecycleRevision,
          accessRevision: integration.accessRevision,
          bindingRevision: binding.bindingRevision,
        }),
      ).not.toBeNull();
    });
    expect(
      queries.some(
        (q) =>
          q.sql.includes('from "account_integrations"') &&
          q.sql.includes('for update of "account_integrations"'),
      ),
    ).toBe(true);
    expect(
      queries.some(
        (q) => q.sql.includes('from "project_integrations"') && q.sql.endsWith("for update"),
      ),
    ).toBe(true);

    queries.length = 0;
    const { lockSlackChannelRebindAuthority } =
      await import("@/server/integrations/slack/provider-storage");
    await db.transaction(async (tx) => {
      expect(
        await lockSlackChannelRebindAuthority(tx, {
          accountId: s.accountId,
          projectId: s.projectId,
          bindingId: binding.id,
          connectionKey: integration.id,
        }),
      ).not.toBeNull();
    });
    const aggregateLocks = queries.filter(
      (q) =>
        (q.sql.includes('from "account_integrations"') ||
          q.sql.includes('from "project_integrations"')) &&
        q.sql.includes(" for "),
    );
    expect(aggregateLocks.length).toBeGreaterThan(0);
    expect(aggregateLocks.every((q) => q.sql.includes("for no key update"))).toBe(true);
  });

  it("ignores installation health timestamps in the authority recheck", async () => {
    const s = await scaffoldTask(created.db, { withWorker: false });
    const { integration } = await seedSlackIntegration(created.db, s);
    await expect(
      created.db.transaction(async (tx) => {
        const authority = await readInstallationAuthority(tx, integration.id);
        if (!authority) throw new Error("Missing installation");
        registerRetentionAggregateEvidence(tx, { installations: [authority] });
        await tx
          .update(slackInstallationSecrets)
          .set({ healthCheckedAt: new Date(), healthError: "probe" })
          .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
      }),
    ).resolves.toBeUndefined();
  });

  it("uses KEY SHARE for task Canvas aggregates and preserves deletion-scope UPDATE", async () => {
    const s = await scaffoldTask(created.db, { withWorker: false });
    const { db, queries } = observeTestDatabase(created.pglite);
    await db.transaction((tx) => prepareHardDelete(tx, { taskIds: [s.taskId], projectIds: [] }));
    const early = queries.find(
      (query) => query.sql.includes('from "projects"') && query.sql.includes("for key share"),
    );
    expect(early).toBeDefined();
    const late = queries.findIndex((query) => query.sql.includes("'lock_timeout', '2000'"));
    expect(late).toBeGreaterThan(-1);
    // The root tail freezes account and Slack authority, never the project row:
    // a project lock after task locks closes a cycle with project writers.
    expect(
      queries
        .slice(late)
        .some(
          (query) => query.sql.includes('from "projects"') && / for (share|update)/.test(query.sql),
        ),
    ).toBe(false);
    queries.length = 0;
    await db.transaction((tx) => prepareHardDelete(tx, { taskIds: [], projectIds: [s.projectId] }));
    expect(
      queries.some(
        (query) => query.sql.includes('from "projects"') && query.sql.endsWith("for update"),
      ),
    ).toBe(true);
    expect(queries.some((query) => query.sql.includes("'lock_timeout', '2000'"))).toBe(false);
  });
});
