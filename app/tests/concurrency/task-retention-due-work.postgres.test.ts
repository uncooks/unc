import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  claimGitPushDeadlines,
  runClaimedGitPushDeadline,
  settleGitPush,
} from "@/server/engine/git-push-requests";
import {
  createRepositoryDeletion,
  repositoryDeletionOwner,
} from "@/server/engine/repository-deletion";
import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  prelockTaskRefAttachmentsInTransaction,
  validateTaskRefAttachmentsInTransaction,
} from "@/server/engine/task-ref-attachments";
import { discoverTaskRetentionComponent } from "@/server/db/task-retention-components";
import { claimConversationRetentionForE2e } from "@/server/trpc/e2e-scheduler-drivers";
import { randomBytes } from "node:crypto";
import {
  createDocumentAsHuman,
  saveDocumentAsHuman,
  sweepReleasedDocuments,
} from "@/server/engine/documents";
import * as documentRetention from "@/server/db/wave1-deletion";
import { deadlockCount, expectRowLockWait, nowaitProbe } from "../helpers/postgres-lock-probes";
import * as retentionWitness from "@/server/db/task-retention-witness";
import { RetentionLeaseExpiredError } from "@/server/scheduler/retention-lease";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { runSlackCoreJobPass } from "../helpers/slack-core";
import { seedSlackReviewFixture } from "../helpers/slack-review-capability";
import { createFakeSlackClient } from "../helpers/fake-slack";
import {
  acquireTaskRetentionEnrollmentGuards,
  insertTaskRetentionCleanupWitness,
  reapTaskRetentionProofRows,
  removeTaskRetentionCleanupWitness,
} from "@/server/db/task-retention-witness";
import type { Tx } from "@/server/task-state/tx";
import * as retentionGroup from "@/server/db/task-retention-group";
import {
  armProjectRetentionPolicyChange,
  armTaskDueWork,
} from "@/server/scheduler/due-work-producers";
import { sql } from "drizzle-orm";
import { describeDbError } from "@/server/db/error";
import * as rootFinalization from "@/server/scheduler/dispatch-collection";
import * as analyticsArchive from "@/server/db/analytics-archive";
import * as handoffDeletion from "@/server/engine/handoff-return";
import { lockHandoffAuthority } from "@/server/engine/handoff-authority";
import { registerTaskCardUpsert } from "@/server/task-state/card-cursor";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import {
  lockSlackAccountIntegration,
  lockSlackChannelRebindAuthority,
  rotateSlackInstallationStorage,
  disconnectSlackInstallationStorage,
} from "@/server/integrations/slack/provider-storage";
import {
  accountIntegrations,
  projectIntegrations,
  slackInstallationSecrets,
  documents,
  documentRevisions,
  documentChangelog,
  projectLinks,
  taskHandoffs,
} from "@/server/db/schema";
import { seedSlackIntegration } from "../helpers/slack";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { instrumentPostgresPool, settleState } from "../helpers/postgres";
import { waitFor } from "../helpers/assert";
import { taskChannels } from "@/server/db/schema";
import { integrationOutbox } from "@/server/db/schema";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { PgDialect } from "drizzle-orm/pg-core";
import { planNodes, type PlanNode } from "../../scripts/memory-query-plans";
import { Client, type QueryConfig, type QueryResult } from "pg";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  tasks,
  agentDataRemovals,
  agents,
  taskStates,
  projects,
  taskResults,
  resultAttempts,
  resultItems,
  resultReviews,
  resultMemberMergeCommands,
  resultValidationLinks,
  resultAttemptPublications,
  goalChildBranchHeads,
  artifacts,
  pendingAgentInputs,
  taskEffects,
  gitPushRequests,
  taskAttachments,
  taskRetentionClaims,
  taskRetentionBlockedWitnesses,
  taskRetentionCleanupWitnesses,
  taskRetentionGuards,
  taskRetentionRetiredGuards,
  validations,
  events,
  providerEventReceipts,
  taskCardChanges,
} from "@/server/db/schema";
import { runTaskDataRetention } from "@/server/engine/retention/task-data-retention";
import { runConversationRetention } from "@/server/engine/retention/conversation-retention";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import * as validationCancellation from "@/server/engine/validation-rounds";
import * as worktree from "@/server/engine/worktree-cleanup";
import {
  taskDataRetentionColumns,
  conversationRetentionColumns,
  registerSchedulerDueWorkJobs,
} from "@/server/scheduler/due-work-jobs";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
  type QueryParam,
} from "../helpers/postgres";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import { completeDueRow, runDueWorkJobBatch } from "@/server/scheduler/due-work";
import { seedAcceptedResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { armForTest, claimRetention } from "../helpers/retention-due-work";
import {
  seedArchivedRetentionTask,
  seedParkedRetentionTask,
  prepareRetentionPark,
  loadRetentionState,
  RETENTION_NOW as now,
  shifted,
  DAY_MS,
} from "../helpers/task-retention-due-work";
import { must } from "../helpers/assert";

describePostgres("task-owned retention concurrency", () => {
  let env: PostgresTestEnv, seed: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "task-retention-due", schema: { kind: "app" } });
    seed = await env.session("task retention seed");
  }, 180_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await env.destroy();
  });

  it("coalesces cold attachment discovery and publishes disk SCC witnesses across sessions", async () => {
    const source = await scaffoldTask(seed.db, { withWorker: false });
    const holder = await scaffoldTask(seed.db, {
      accountId: source.accountId,
      userId: source.userId,
      withWorker: false,
    });
    const second = await scaffoldTask(seed.db, {
      accountId: source.accountId,
      userId: source.userId,
      withWorker: false,
    });
    await seed.db.insert(taskAttachments).values([
      {
        id: "first-retention-edge",
        accountId: source.accountId,
        taskId: holder.taskId,
        taskProjectId: holder.projectId,
        sourceProjectId: source.projectId,
        retentionSourceTaskId: source.taskId,
        kind: "task",
        independent: true,
      },
      {
        id: "second-retention-edge",
        accountId: source.accountId,
        taskId: second.taskId,
        taskProjectId: second.projectId,
        sourceProjectId: holder.projectId,
        retentionSourceTaskId: holder.taskId,
        kind: "task",
        independent: true,
      },
    ]);
    const locked = await env.session("retention graph discovery already active");
    const reader = await env.session("retention graph discovery contender");
    await locked.query("SELECT pg_advisory_lock(hashtextextended($1, 63519681))", [
      source.accountId,
    ]);
    try {
      await expect(discoverTaskRetentionComponent(reader.db, source)).resolves.toMatchObject({
        kind: "contended",
      });
      expect(await seed.db.select().from(taskRetentionBlockedWitnesses)).toEqual([]);
    } finally {
      await locked.query("SELECT pg_advisory_unlock(hashtextextended($1, 63519681))", [
        source.accountId,
      ]);
    }
    await expect(
      discoverTaskRetentionComponent(reader.db, {
        ...source,
        memoryBudget: { nodes: 1, edges: 1 },
      }),
    ).resolves.toMatchObject({ kind: "blocked" });
    expect(
      await seed.db
        .select({
          taskId: taskRetentionBlockedWitnesses.taskId,
          accountId: taskRetentionBlockedWitnesses.accountId,
          attachmentId: taskRetentionBlockedWitnesses.attachmentId,
        })
        .from(taskRetentionBlockedWitnesses),
    ).toEqual(
      expect.arrayContaining([
        {
          taskId: source.taskId,
          accountId: source.accountId,
          attachmentId: "first-retention-edge",
        },
        {
          taskId: holder.taskId,
          accountId: source.accountId,
          attachmentId: "second-retention-edge",
        },
      ]),
    );
  });

  function directedCitation(holder: ScaffoldResult, source: ScaffoldResult, setup = false) {
    return {
      id: ulid(),
      accountId: holder.accountId,
      taskId: holder.taskId,
      taskProjectId: holder.projectId,
      sourceProjectId: source.projectId,
      retentionSourceTaskId: source.taskId,
      kind: "task" as const,
      setup,
      independent: !setup,
    };
  }

  it("keeps the first scheduler lease on a cross-project attachment cycle when a later lease competes", async () => {
    const a = await seedArchivedRetentionTask(seed.db);
    const b = await seedArchivedRetentionTask(seed.db, "completed", {
      accountId: a.accountId,
      userId: a.userId,
    });
    const [rival, owner] = a.taskId < b.taskId ? [a, b] : [b, a];
    await seed.db.insert(taskAttachments).values([directedCitation(a, b), directedCitation(b, a)]);
    const started = barrier(),
      proceed = barrier();
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        started.release();
        await proceed.wait;
      },
    );
    await armForTest(seed.db, taskDataRetentionColumns, owner.taskId);
    const lease = await claimRetention(seed.db, taskDataRetentionColumns, owner.taskId);
    const ownerConnection = await env.session("cross-project cycle owner");
    const rivalConnection = await env.session("cross-project cycle competitor");
    const pending = runTaskDataRetention(ownerConnection.db, lease, now);
    try {
      await waitForRetentionPause({ entered: started }, pending);
      const claims = await seed.db.select().from(taskRetentionClaims);
      expect(claims).toHaveLength(2);
      expect(
        claims.every(
          (claim) =>
            claim.leaseOwnerTaskId === owner.taskId &&
            claim.token === lease.taskDataRetentionClaimToken,
        ),
      ).toBe(true);
      await armForTest(seed.db, taskDataRetentionColumns, rival.taskId);
      const later = await claimRetention(seed.db, taskDataRetentionColumns, rival.taskId);
      await expect(runTaskDataRetention(rivalConnection.db, later, now)).resolves.toEqual({
        retryable: "retention_authority_changed",
      });
      expect(await seed.db.select().from(taskRetentionClaims)).toEqual(claims);
    } finally {
      proceed.release();
      await pending;
    }
    await expect(pending).resolves.toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
    expect(await seed.db.select().from(taskAttachments)).toEqual([]);
  });

  it("refuses the next cleanup step after a new directed attachment commits under its reference fence", async () => {
    const source = await seedArchivedRetentionTask(seed.db);
    const holder = await scaffoldTask(seed.db, {
      accountId: source.accountId,
      userId: source.userId,
      withWorker: false,
    });
    const cleaner = await env.session("directed source cleaner");
    const writer = await env.session("directed attachment writer");
    const inserted = barrier();
    let cleanupSteps = 0;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        await writer.query("BEGIN");
        await writer.db.insert(taskAttachments).values(directedCitation(holder, source));
        inserted.release();
        await beforeCleanup?.();
        cleanupSteps += 1;
      },
    );
    await armForTest(seed.db, taskDataRetentionColumns, source.taskId);
    const lease = await claimRetention(seed.db, taskDataRetentionColumns, source.taskId);
    const pending = runTaskDataRetention(cleaner.db, lease, now);
    try {
      await waitForRetentionPause({ entered: inserted }, pending);
      expect(await env.waitUntilBlocked(cleaner)).toContain(writer.pid);
    } finally {
      await writer.query("COMMIT");
      await pending;
    }
    expect(await pending).toBeInstanceOf(Date);
    expect(cleanupSteps).toBe(0);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("refuses setup detachment during a one-way holder's cleanup and rearms its surviving source", async () => {
    const holder = await seedArchivedRetentionTask(seed.db);
    const source = await seedArchivedRetentionTask(seed.db, "completed", {
      accountId: holder.accountId,
      userId: holder.userId,
    });
    await seed.db.insert(taskAttachments).values(directedCitation(holder, source, true));
    const cleaner = await env.session("one-way holder cleaner");
    const author = await env.session("setup citation editor");
    const started = barrier(),
      proceed = barrier();
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        started.release();
        await proceed.wait;
      },
    );
    // Use the real clock for both the scheduler lease and G's endpoint check.
    const at = new Date();
    await seed.db
      .update(taskStates)
      .set({ finishedAt: new Date(at.getTime() - 40 * DAY_MS) })
      .where(eq(taskStates.taskId, holder.taskId));
    await armForTest(seed.db, taskDataRetentionColumns, holder.taskId, at);
    const lease = await claimRetention(seed.db, taskDataRetentionColumns, holder.taskId, at);
    const pending = runTaskDataRetention(cleaner.db, lease, at);
    try {
      await waitForRetentionPause({ entered: started }, pending);
      await expect(
        author.db.transaction(async (tx) => {
          const prepared = await discoverTaskRefAttachmentsInTransaction(tx, {
            accountId: holder.accountId,
            projectId: holder.projectId,
            taskId: holder.taskId,
            actor: { kind: "human", userId: holder.userId },
            refs: [],
            retainedSetupRefs: [],
            origin: "setup",
          });
          await prelockTaskRefAttachmentsInTransaction(tx, prepared);
          const admission = await validateTaskRefAttachmentsInTransaction(
            tx,
            prepared,
            holder.taskId,
          );
          await applyTaskRefAttachmentsInTransaction(tx, admission);
        }),
      ).rejects.toThrow("Attachment destination is being retained; retry");
      expect(await seed.db.select().from(taskAttachments)).toHaveLength(1);
    } finally {
      proceed.release();
      await pending;
    }
    expect(await pending).toBeNull();
    expect(await seed.db.select().from(taskAttachments)).toEqual([]);
    const [survivor] = await seed.db.select().from(tasks);
    expect(survivor).toMatchObject({ id: source.taskId, taskDataRetentionDueAt: at });
  });

  it("waits for a scheduler task-row holder before the exact E2E retention claim", async () => {
    const s = await seedParkedRetentionTask(seed.db);
    await armForTest(seed.db, conversationRetentionColumns, s.taskId, now);
    const holder = await env.session("scheduler task holder");
    const fixture = await env.session("retention fixture claim");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [s.taskId]);
    const pending = claimConversationRetentionForE2e(fixture.db, s.taskId, now);
    try {
      expect(await env.waitUntilBlocked(fixture)).toContain(holder.pid);
    } finally {
      await holder.query("ROLLBACK");
    }
    const [row] = await pending;
    expect(row?.id).toBe(s.taskId);
    expect(row?.conversationRetentionClaimToken).toBeTruthy();
    expect(await claimConversationRetentionForE2e(fixture.db, s.taskId, now)).toEqual([]);
  });

  it("keeps the human document task lock across a concurrent update's TOAST window against retention", async () => {
    // A KEY SHARE granted while heap_update releases its buffer to TOAST the
    // title can disappear. The save then owns a document without its task,
    // letting retention's hard-delete prelock burn NOWAIT retries on the document.
    const s = await seedArchivedRetentionTask(seed.db);
    const human = { projectId: s.projectId, userId: s.userId };
    const document = await createDocumentAsHuman(seed.db, human, {
      placement: "task",
      taskId: s.taskId,
      title: "TOAST-window document",
      kind: "general",
      body: "Initial revision.",
      rationale: "Seed a native task document for the retention race.",
    });
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const toastGate = await env.session("tasks TOAST gate");
    const updater = await env.session("non-key task update");
    const documentGate = await env.session("human save document gate");
    const writer = await env.session("human document save");
    const cleaner = await env.session("document task retention");
    const traces = [writer, cleaner].map((session) => instrumentPostgresPool(session.db.$client));
    const beforeDeadlocks = await deadlockCount(env, [writer, cleaner]);
    const [toast] = await env.readCommitted<{ name: string }>(
      "SELECT reltoastrelid::regclass::text AS name FROM pg_class WHERE oid = 'tasks'::regclass",
    );
    // Read the real delete transaction's snapshot before it removes the document.
    // Seeing both rows here proves the save committed, not merely issued INSERTs.
    const committedBeforeDelete: { revision: number; changelog: number }[] = [];
    const prepare = documentRetention.prepareTaskDocumentsForRetention;
    vi.spyOn(documentRetention, "prepareTaskDocumentsForRetention").mockImplementation(
      async (tx, input) => {
        const revisions = await tx
          .select()
          .from(documentRevisions)
          .where(
            and(eq(documentRevisions.documentId, document.id), eq(documentRevisions.version, 2)),
          );
        const changelog = await tx
          .select()
          .from(documentChangelog)
          .where(
            and(
              eq(documentChangelog.documentIdSnapshot, document.id),
              eq(documentChangelog.documentVersion, 2),
            ),
          );
        committedBeforeDelete.push({ revision: revisions.length, changelog: changelog.length });
        await prepare(tx, input);
      },
    );
    const operations: Promise<PromiseSettledResult<void>[]>[] = [];
    const track = <T>(operation: Promise<T>) => {
      operations.push(Promise.allSettled([operation.then(() => undefined)]));
      return operation;
    };
    for (const trace of traces) trace.start();
    try {
      await documentGate.query("BEGIN");
      await documentGate.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [document.id]);
      await toastGate.query("BEGIN");
      await toastGate.query(`REINDEX TABLE ${must(toast, "missing tasks TOAST table").name}`);
      const update = track(
        updater.query("UPDATE tasks SET title = $1 WHERE id = $2", [
          randomBytes(12_000).toString("base64"),
          s.taskId,
        ]),
      );
      expect(await env.waitUntilBlocked(updater, { operation: update })).toContain(toastGate.pid);
      const saving = track(
        saveDocumentAsHuman(writer.db, human, {
          documentId: document.id,
          version: document.version,
          title: document.title,
          kind: document.kind,
          body: "Saved across the TOAST window.",
          rationale: "Exercise the sole task owner lock before retention.",
        }),
      );
      // Both lock modes must attempt the task lock inside the TOAST window:
      // NO KEY UPDATE waits for the updater; KEY SHARE reaches the document.
      const blockers = await env.waitUntilBlocked(writer, { operation: saving });
      expect(blockers.some((pid) => pid === updater.pid || pid === documentGate.pid)).toBe(true);
      await toastGate.query("COMMIT");
      await update;
      expect(await env.waitUntilBlocked(writer, { operation: saving })).toContain(documentGate.pid);
      const retaining = track(runTaskDataRetention(cleaner.db, claim, now));
      // A lost task lock lets retention pass the owner boundary, then burn
      // NOWAIT retries at prepareHardDelete's document prelock. Observe that
      // failure too, so the mutation fails an assertion rather than a timeout.
      const retentionWait = await waitFor(
        async () => {
          const [activity] = await env.readCommitted<{ blockers: number[] }>(
            "SELECT pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE pid = $1",
            [cleaner.pid],
          );
          const failed = traces.some((trace) =>
            trace.queries.some((query) => query.error !== undefined),
          );
          return activity?.blockers.includes(writer.pid) ||
            failed ||
            (await settleState(retaining)) !== "pending"
            ? (activity ?? { blockers: [] })
            : false;
        },
        { timeout: 10_000, message: "retention neither waited at its task owner nor settled" },
      );
      expect(
        traces.flatMap((trace) => trace.queries).filter((query) => query.error !== undefined),
      ).toEqual([]);
      expect(retentionWait.blockers).toContain(writer.pid);
      // pg_stat_activity truncates this wide SELECT before its FROM/lock
      // clause on default servers. The driver trace retains the full SQL.
      const waitingTaskLock = traces[1]?.queries.at(-1);
      expect(waitingTaskLock?.backendPid).toBe(cleaner.pid);
      expect(waitingTaskLock?.sql).toMatch(/from "tasks"[\s\S]*for no key update/i);
      expect(waitingTaskLock?.completedAt).toBeUndefined();
      await documentGate.query("COMMIT");
      const outcomes = await Promise.allSettled([saving, retaining]);
      expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
      expect(
        traces.flatMap((trace) => trace.queries).filter((query) => query.error !== undefined),
      ).toEqual([]);
      expect(await deadlockCount(env, [writer, cleaner])).toBe(beforeDeadlocks);
      expect((await saving).version).toBe(2);
      expect(await retaining).toBeNull();
      expect(committedBeforeDelete).toEqual([{ revision: 1, changelog: 1 }]);
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
      expect(await seed.db.select().from(documents).where(eq(documents.id, document.id))).toEqual(
        [],
      );
    } finally {
      await toastGate.query("ROLLBACK").catch(() => undefined);
      await documentGate.query("ROLLBACK").catch(() => undefined);
      await Promise.all(operations);
      for (const trace of traces) trace.restore();
    }
  }, 120_000);

  it("refuses reopen while a live retention cleanup owns the task", async () => {
    const s = await seedArchivedRetentionTask(seed.db);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const entered = barrier(),
      release = barrier();
    const original = worktree.deleteAllTaskUploads;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(async (...args) => {
      entered.release();
      await release.wait;
      return original(...args);
    });
    const cleaner = await env.session("retention cleanup");
    const reopener = await env.session("browser reopen");
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    try {
      await entered.wait;
      expect((await seed.db.select().from(taskRetentionClaims))[0]?.token).toBe(
        claim.taskDataRetentionClaimToken,
      );
      const state = await loadRetentionState(seed.db, s.taskId);
      await expect(
        runGuardedReopenCommand(reopener.db, {
          taskId: s.taskId,
          terminalEventId: must(state.lastLifecycleEventId, "terminal event"),
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "success_followup", toPhase: "execute" },
          followupOwner: { agentId: s.coordinator.id, executionGeneration: 0, branchName: "main" },
        }),
      ).rejects.toThrow("task retention cleanup is in progress");
      expect(await loadRetentionState(seed.db, s.taskId)).toEqual(state);
    } finally {
      release.release();
      await pending;
    }
    expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
  });

  it.each(["task-data", "conversation"] as const)(
    "%s waits for the policy owner and evaluates the committed lengthening",
    async (family) => {
      const s =
        family === "task-data"
          ? await seedArchivedRetentionTask(seed.db)
          : await seedParkedRetentionTask(seed.db);
      const columns =
        family === "task-data" ? taskDataRetentionColumns : conversationRetentionColumns;
      const execute = family === "task-data" ? runTaskDataRetention : runConversationRetention;
      await armForTest(seed.db, columns, s.taskId);
      const claim = await claimRetention(seed.db, columns, s.taskId);
      const holder = await env.session("retention policy editor"),
        worker = await env.session("retention worker");
      const entered = barrier(),
        release = barrier();
      // The production policy writer locks the project's affected tasks.
      const editing = holder.db.transaction(async (tx) => {
        await tx
          .update(projects)
          .set(
            family === "task-data"
              ? { taskDataRetentionDays: 60 }
              : { conversationRetentionOverrideDays: 180 },
          )
          .where(eq(projects.id, s.projectId));
        await armProjectRetentionPolicyChange(tx, s.projectId, {
          taskData: family === "task-data",
          conversation: family === "conversation",
        });
        entered.release();
        await release.wait;
      });
      const edited = Promise.allSettled([editing]);
      let pending:
        | Promise<Date | null | import("@/server/scheduler/due-work").DueWorkOutcome>
        | undefined;
      try {
        await entered.wait;
        const state = await loadRetentionState(seed.db, s.taskId);
        pending = execute(worker.db, claim, now);
        expect(await env.waitUntilBlocked(worker, { operation: pending })).toContain(holder.pid);
        release.release();
        await editing;
        expect(await pending).toEqual(shifted((family === "task-data" ? 30 : 90) * DAY_MS));
        expect(await loadRetentionState(seed.db, s.taskId)).toEqual(state);
        expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toHaveLength(1);
      } finally {
        release.release();
        await edited;
        await pending?.catch(() => null);
      }
    },
  );

  async function validationFixture() {
    const s = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "running" });
    const result = await seedSubmittedResultV2(seed.db, s.taskId);
    const owner = await scaffoldTask(seed.db, {
      withWorker: false,
      accountId: s.accountId,
      userId: s.userId,
      taskNumber: 2,
    });
    const round = await seedValidationRound(seed.db, s, {
      target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
      passes: [
        {
          kind: "result",
          status: "running",
          requestedRoleId: s.workerRoleId,
          requestedRoleSlug: "worker",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
          validatorAgentId: owner.coordinator.id,
        },
      ],
    });
    const input = await prepareRetentionPark(seed.db, s);
    expect((await applyDormancyPark(seed.db, input)).parked).toBe(true);
    await armForTest(seed.db, conversationRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, conversationRetentionColumns, s.taskId);
    return { s, owner, round, claim };
  }

  it.each(["regular", "goal", "unparked"] as const)(
    "skips fresh %s eligibility before locking policy or validation owners",
    async (identity) => {
      const f = await validationFixture();
      if (identity === "regular")
        await updateTaskPolicy(seed.db, f.s.taskId, {
          executionPolicy: { ...f.claim.executionPolicy, retention: "standard" },
        });
      await seed.db
        .update(tasks)
        .set(
          identity === "unparked" ? { dormantReleasedAt: null } : { kind: identity, origin: "ui" },
        )
        .where(eq(tasks.id, f.s.taskId));
      const before = await loadRetentionState(seed.db, f.s.taskId);
      const effects = await seed.db.select().from(taskEffects);
      const facts = await seed.db.select().from(events);
      const holder = await env.session("ineligible owner locks");
      const worker = await env.session("ineligible retention");
      await worker.query("SET lock_timeout = '500ms'");
      await holder.query("BEGIN");
      try {
        await holder.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [f.s.projectId]);
        await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.owner.taskId]);
        await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
          f.s.taskId,
        ]);
        await holder.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE", [
          f.owner.coordinator.id,
        ]);
        // The claim snapshot still has an eligible collab identity.
        expect(await runConversationRetention(worker.db, f.claim, now)).toBeNull();
        expect(await loadRetentionState(seed.db, f.s.taskId)).toEqual(before);
        expect(await seed.db.select().from(taskEffects)).toEqual(effects);
        expect(await seed.db.select().from(events)).toEqual(facts);
      } finally {
        await holder.query("ROLLBACK");
      }
    },
  );

  it("keeps the retention prefix compatible with a sender KEY SHARE while the sender waits for the task", async () => {
    const f = await validationFixture();
    await seed.db
      .update(validations)
      .set({ validatorAgentId: f.s.coordinator.id })
      .where(eq(validations.id, must(f.round.passes[0], "pass").id));
    const worker = await env.session("retention prefix");
    const sender = await env.session("SendInput task locks");
    const entered = barrier();
    const release = barrier();
    const prelock = validationCancellation.prelockValidationCancellationOwners;
    vi.spyOn(validationCancellation, "prelockValidationCancellationOwners").mockImplementation(
      async (...args) => {
        const prefix = await prelock(...args);
        entered.release();
        await release.wait;
        return prefix;
      },
    );
    await sender.query("BEGIN");
    await sender.query("SELECT id FROM tasks WHERE id=$1 FOR KEY SHARE", [f.s.taskId]);
    const retaining = runConversationRetention(worker.db, f.claim, now);
    let sending: Promise<void> | undefined;
    try {
      await entered.wait;
      sending = sender
        .query("SELECT id FROM tasks WHERE id IN ($1, $2) ORDER BY id FOR NO KEY UPDATE", [
          f.s.taskId,
          f.owner.taskId,
        ])
        .then(async () => {
          await sender.query("COMMIT");
        });
      expect(await env.waitUntilBlocked(sender)).toContain(worker.pid);
      release.release();
      expect(await retaining).toBeNull();
      await sending;
      expect(await loadRetentionState(seed.db, f.s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "success",
      });
    } finally {
      release.release();
      await sending?.catch(() => null);
      await sender.query("ROLLBACK");
      await retaining;
    }
  });

  it("conversation cancellation waits for its prefix owner without holding the target task", async () => {
    const f = await validationFixture();
    const holder = await env.session("validation prefix owner"),
      worker = await env.session("conversation retention"),
      probe = await env.session("target probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.owner.taskId]);
    const pending = runConversationRetention(worker.db, f.claim, now);
    try {
      expect(await env.waitUntilBlocked(worker)).toContain(holder.pid);
      await probe.query("BEGIN");
      await expect(
        probe.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [f.s.taskId]),
      ).resolves.toHaveLength(1);
      await probe.query("ROLLBACK");
    } finally {
      await probe.query("ROLLBACK");
      await holder.query("COMMIT");
    }
    expect(await pending).toBeNull();
    expect(await loadRetentionState(seed.db, f.s.taskId)).toMatchObject({
      phase: "closed",
      outcome: "success",
    });
  });

  it("prefix-owner growth before the task proof requests retry and leaves the dormant episode open", async () => {
    const f = await validationFixture();
    const moved = await scaffoldTask(seed.db, {
      withWorker: false,
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber: 3,
    });
    const holder = await env.session("task proof blocker"),
      worker = await env.session("conversation retention");
    const before = await loadRetentionState(seed.db, f.s.taskId),
      oldEvents = await seed.db.select().from(events).where(eq(events.taskId, f.s.taskId));
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE", [f.s.taskId]);
    const pending = runConversationRetention(worker.db, f.claim, now);
    try {
      expect(await env.waitUntilBlocked(worker)).toContain(holder.pid);
      await holder.db
        .update(validations)
        .set({ validatorAgentId: moved.coordinator.id })
        .where(eq(validations.id, must(f.round.passes[0], "pass").id));
    } finally {
      await holder.query("COMMIT");
    }
    expect(await pending).toEqual({ retryable: "conversation validation owners changed" });
    expect(await loadRetentionState(seed.db, f.s.taskId)).toEqual(before);
    expect(await seed.db.select().from(events).where(eq(events.taskId, f.s.taskId))).toEqual(
      oldEvents,
    );
  });
  async function settledReceipt(s: { taskId: string; projectId: string }) {
    const state = await loadRetentionState(seed.db, s.taskId);
    const id = ulid();
    await seed.db.insert(providerEventReceipts).values({
      id,
      projectId: s.projectId,
      provider: "github",
      deliveryId: id,
      payloadHash: "a".repeat(64),
      eventKind: "pull_request_merged",
      subjectKind: "pull_request",
      providerSubjectId: "77",
      taskId: s.taskId,
      eventPayload: {
        providerPullRequestId: "77",
        number: 77,
        headBranch: "task",
        terminalHeadSha: "a".repeat(40),
        occurredAt: now.toISOString(),
      },
      ingressLifecycleSubjectKind: "task",
      ingressLifecycleEventId: state.lastLifecycleEventId,
      resolution: "unmatched",
      resolvedAt: shifted(-1000),
    });
    return id;
  }

  async function linkedExecutionFixture(closed: boolean) {
    const target = await seedArchivedRetentionTask(seed.db);
    const { userId, accountId } = target;
    const host = await scaffoldTask(seed.db, {
      accountId,
      userId,
      withWorker: true,
      ...(closed ? { taskStatus: "completed" as const } : {}),
    });
    const { runtimeId } = await createTestRuntime(seed.db, { accountId });
    const id = host.coordinator.id;
    const writeLink = (session: PostgresSession) =>
      session.db
        .update(agents)
        .set({
          runtimeId,
          turnIncarnationId: crypto.randomUUID(),
          executionProjectId: target.projectId,
          executionGeneration: 3,
          executionRepo: {
            kind: "git",
            gitProvider: "github",
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            projectId: target.projectId,
            readOnly: true,
          },
          worktreePath: "/linked",
        })
        .where(eq(agents.id, id));
    const other = () =>
      seed.db
        .select()
        .from(agents)
        .where(eq(agents.id, must(host.worker, "worker").id));
    const input = {
      target: { kind: "project" as const, accountId, projectId: target.projectId },
      actorUserId: userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    };
    return { target, host, id, runtimeId, writeLink, other, input };
  }

  it.each([true, false])(
    "deletes the repository with only the offline linked execution marked (closed=%s)",
    async (closed) => {
      const { target, host, id, runtimeId, writeLink, other, input } =
        await linkedExecutionFixture(closed);
      await writeLink(seed);
      const before = await other();
      const deletion = createRepositoryDeletion(seed.db);
      const removal = () =>
        seed.db.select().from(agentDataRemovals).where(eq(agentDataRemovals.agentId, id));

      const holder = await env.session("linked execution owner");
      await holder.query("BEGIN");
      try {
        await holder.query("select id from agents where id=$1 for update", [id]);
        expect(await deletion.remove(input)).toEqual({ status: "deleting" });
        expect(await removal()).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
      }
      const makeDue = () =>
        seed.query(
          "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where id=$1",
          [target.projectId],
        );
      await makeDue();
      const stale = must(
        (await deletion.job.claim(seed.db, { target: input.target, limit: 1 }))[0],
        "deletion claim",
      );
      await seed.query(
        "update hard_deletion_requests set claim_until=to_timestamp(1) where id=$1",
        [target.projectId],
      );
      await deletion.job.run(stale);
      expect(await removal()).toEqual([]);
      expect(await seed.db.select().from(agents).where(eq(agents.id, id))).toMatchObject([
        { executionGeneration: 3, errorType: null },
      ]);
      expect(await seed.db.$count(projects, eq(projects.id, target.projectId))).toBe(1);

      await makeDue();
      expect(await deletion.remove(input)).toEqual({ status: "deleted" });
      expect(await seed.db.$count(projects, eq(projects.id, target.projectId))).toBe(0);
      expect(await removal()).toMatchObject([
        { agentId: id, runtimeId, scope: "agent", attemptedAt: null },
      ]);
      expect(await seed.db.select().from(agents).where(eq(agents.id, id))).toMatchObject([
        { executionGeneration: 4, errorType: "execution_repo_invalidated" },
      ]);
      expect(
        await seed.db.$count(
          taskEffects,
          and(
            eq(taskEffects.taskId, host.taskId),
            eq(taskEffects.agentId, String(id)),
            eq(taskEffects.effectKind, "runtime_stop"),
          ),
        ),
      ).toBe(0);
      expect(await other()).toEqual(before);
      expect(await seed.db.$count(tasks, eq(tasks.id, host.taskId))).toBe(1);
    },
  );

  it("rechecks for a linked execution that arrives after the deletion claim", async () => {
    const { target, id, runtimeId, writeLink, input } = await linkedExecutionFixture(false);
    const writer = await env.session("late linked execution");
    const owner = repositoryDeletionOwner(seed.db);
    let linked = false;
    const deletion = createRemoteDeletion(seed.db, {
      ...owner,
      async reconcile(claim, work) {
        if (!linked) {
          expect(await env.readCommitted("select * from agent_data_removals")).toEqual([]);
          await writeLink(writer);
          linked = true;
        }
        return owner.reconcile(claim, work);
      },
    });

    expect(await deletion.remove(input)).toEqual({ status: "deleting" });
    expect(linked).toBe(true);
    expect(
      await env.readCommitted("select id from projects where id=$1", [target.projectId]),
    ).toHaveLength(1);
    expect(await env.readCommitted("select * from agent_data_removals")).toEqual([]);

    await seed.query(
      "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1) where id=$1",
      [target.projectId],
    );
    expect(await deletion.remove(input)).toEqual({ status: "deleted" });
    expect(
      await env.readCommitted("select id from projects where id=$1", [target.projectId]),
    ).toEqual([]);
    expect(
      await env.readCommitted(
        "select agent_id,runtime_id,scope,attempted_at from agent_data_removals",
      ),
    ).toEqual([{ agent_id: id, runtime_id: runtimeId, scope: "agent", attempted_at: null }]);
  });

  async function latePush(s: ScaffoldResult, mode = "SSH") {
    await seed.query(
      `insert into git_push_requests(id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,default_branch,branch,origin,timeout_seconds,deadline_at,completed_at,state,failure_cause,send_attempts)
    select 'late',id,project_id,'runtime',1,'git@github.com:org/repo','github','main','work',$2,60,now(),now(),'failed','runtime_no_report',1 from tasks where id=$1`,
      [s.taskId, mode === "SSH" ? "ssh" : "manual"],
    );
    const report = (branch: string) =>
      settleGitPush(seed.db, {
        pushId: "late",
        runtimeId: "runtime",
        authenticatedReport: { branch, receiptReplay: true },
        outcome: mode.endsWith("failure")
          ? { state: "failed", error: "rejected" }
          : { state: "succeeded", headSha: "a".repeat(40) },
      });
    expect(await report("wrong")).toMatchObject({ settled: false });
    return async () => {
      expect(await report("work")).toMatchObject({ settled: true });
      expect(await report("work")).toMatchObject({ settled: false });
    };
  }
  it.each(["SSH", "scalar failure", "scalar success"])(
    "resumes a project cascade only after an exact late %s report",
    async (mode) => {
      const s = await seedArchivedRetentionTask(seed.db);
      const settle = await latePush(s, mode);
      if (mode !== "SSH")
        await seed.query("update git_push_requests set link_change_pending=true where id='late'");
      const input = {
        target: { kind: "project" as const, accountId: s.accountId, projectId: s.projectId },
        actorUserId: s.userId,
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      };
      expect(await createRepositoryDeletion(seed.db).remove(input)).toMatchObject({
        status: "deleting",
      });
      expect(
        await env.readCommitted("select id from git_push_requests where id='late'"),
      ).toHaveLength(1);
      await settle();
      const restarted = createRepositoryDeletion(seed.db).job;
      await seed.query(
        "update hard_deletion_requests set retry_not_before=null,due_at=to_timestamp(1)",
      );
      const item = must((await restarted.claim(seed.db, { limit: 1 }))[0], "reclaimed deletion");
      await restarted.run(item);
      expect(
        await env.readCommitted("select id from projects where id=$1", [s.projectId]),
      ).toHaveLength(0);
    },
  );

  it.each(["SSH", "scalar failure", "scalar success", "pinned failure"])(
    "keeps a timed out %s dispatch until its report even without an effect owner",
    async (mode) => {
      const s = await seedArchivedRetentionTask(seed.db);
      await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
      const settle = await latePush(s, mode);
      if (mode === "pinned failure")
        await seed.query(
          `update git_push_requests set credential_fence='{"checkout":{},"recoveredByPushId":null}' where id='late'`,
        );
      vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
        async (_db, _id, beforeCleanup) => {
          await beforeCleanup?.();
        },
      );
      expect(await runTaskDataRetention(seed.db, claim, now)).toMatchObject({
        retryable: "provider_receipt_work_pending",
      });
      expect(
        await env.readCommitted("select id from git_push_requests where id='late'"),
      ).toHaveLength(1);
      await settle();
      expect(await runTaskDataRetention(seed.db, claim, now)).toBeNull();
      expect(await env.readCommitted("select id from tasks where id=$1", [s.taskId])).toHaveLength(
        0,
      );
    },
  );

  it("waits for the settled receipt lock then deletes receipts, agents and lifecycle events together", async () => {
    const s = await seedArchivedRetentionTask(seed.db),
      other = await seedArchivedRetentionTask(seed.db);
    const id = await settledReceipt(s),
      otherId = await settledReceipt(other);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const cleaner = await env.session("receipt cascade cleaner"),
      holder = await env.session("settled receipt holder");
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
      },
    );
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM provider_event_receipts WHERE id = $1 FOR UPDATE", [id]);
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    try {
      expect(await env.waitUntilBlocked(cleaner)).toContain(holder.pid);
      expect(
        await env.readCommitted("SELECT id FROM tasks WHERE id = $1", [s.taskId]),
      ).toHaveLength(1);
      expect(
        await env.readCommitted("SELECT id FROM agents WHERE task_id = $1", [s.taskId]),
      ).toHaveLength(1);
      expect(
        (await env.readCommitted("SELECT id FROM events WHERE task_id = $1", [s.taskId])).length,
      ).toBeGreaterThan(0);
    } finally {
      await holder.query("COMMIT");
      await pending.catch(() => null);
    }
    expect(await pending).toBeNull();
    for (const table of [
      "tasks",
      "agents",
      "events",
      "provider_event_receipts",
      "task_retention_claims",
    ]) {
      expect(
        await env.readCommitted(
          `SELECT * FROM ${table} WHERE ${table === "tasks" ? "id" : "task_id"} = $1`,
          [s.taskId],
        ),
      ).toEqual([]);
    }
    expect(
      await env.readCommitted("SELECT id FROM provider_event_receipts WHERE id = $1", [otherId]),
    ).toEqual([{ id: otherId }]);
  });

  it("rechecks a repair committed after inspection before touching worktree files", async () => {
    const s = await seedArchivedRetentionTask(seed.db),
      id = await settledReceipt(s);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const cleaner = await env.session("before-cleanup repair cleaner"),
      repair = await env.session("before-cleanup repair writer");
    const entered = barrier(),
      release = barrier();
    let fileCleanups = 0;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        entered.release();
        await release.wait;
        await beforeCleanup?.();
        fileCleanups += 1;
      },
    );
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    await entered.wait;
    await repair.query("BEGIN");
    await repair.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
    await repair.query("UPDATE provider_event_receipts SET repair_due_at = $2 WHERE id = $1", [
      id,
      now,
    ]);
    try {
      release.release();
      expect(await env.waitUntilBlocked(cleaner)).toContain(repair.pid);
    } finally {
      release.release();
      await repair.query("COMMIT");
      await pending.catch(() => null);
    }
    expect(await pending).toEqual({ retryable: "provider_receipt_work_pending" });
    expect(fileCleanups).toBe(0);
    expect(await env.readCommitted("SELECT id FROM tasks WHERE id = $1", [s.taskId])).toHaveLength(
      1,
    );
    expect(
      await env.readCommitted("SELECT repair_due_at FROM provider_event_receipts WHERE id = $1", [
        id,
      ]),
    ).toEqual([{ repair_due_at: now }]);
    expect(
      await env.readCommitted("SELECT * FROM task_retention_claims WHERE task_id = $1", [s.taskId]),
    ).toEqual([]);
  });

  it("rechecks a repair committed after the cleanup gate's snapshot but before its lock probe", async () => {
    const { goal: s, child } = await acceptedGoalGroup();
    const id = await settledReceipt(child);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const cleaner = await env.session("gate-snapshot repair cleaner"),
      repair = await env.session("gate-snapshot repair writer");
    // The witness lock statement has a snapshot, but has not locked the row.
    const pause = 7_164_903;
    let paused = 0;
    // oxlint-disable-next-line typescript/unbound-method -- re-applied with each client as `this`.
    const query = Client.prototype.query;
    // oxlint-disable-next-line typescript/no-misused-promises -- pg's query overloads return void only with a callback, passed through unchanged.
    vi.spyOn(Client.prototype, "query").mockImplementation(function (
      this: Client,
      config: QueryConfig | string,
      ...rest: [QueryParam[]?, ((error: Error, result: QueryResult) => void)?]
    ) {
      if (
        paused === 0 &&
        typeof config === "object" &&
        config.text.includes("SELECT owner_id FROM task_retention_cleanup_witnesses")
      ) {
        paused += 1;
        config = {
          ...config,
          text: config.text.replace(
            "WHERE owner_id =",
            `WHERE (SELECT true FROM pg_advisory_xact_lock(${String(pause)})) AND owner_id =`,
          ),
        };
      }
      return Reflect.apply(query, this, [config, ...rest]) as Promise<QueryResult>;
    } as typeof query);
    let fileCleanups = 0;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        if (fileCleanups === 0) {
          await repair.query("BEGIN");
          await repair.query("SELECT pg_advisory_xact_lock($1)", [pause]);
          await repair.query(
            "UPDATE provider_event_receipts SET repair_due_at = $2 WHERE id = $1",
            [id, now],
          );
          const gate = beforeCleanup?.();
          try {
            expect(await env.waitUntilBlocked(cleaner, { operation: gate })).toContain(repair.pid);
          } finally {
            await repair.query("COMMIT");
          }
          await gate;
        } else await beforeCleanup?.();
        fileCleanups += 1;
      },
    );
    expect(await runTaskDataRetention(cleaner.db, claim, now)).toEqual({
      retryable: "provider_receipt_work_pending",
    });
    expect(paused).toBe(1);
    expect(fileCleanups).toBe(0);
    expect(await env.readCommitted("SELECT id FROM tasks WHERE id = $1", [s.taskId])).toHaveLength(
      1,
    );
    expect(
      await env.readCommitted("SELECT * FROM task_retention_claims WHERE task_id = $1", [s.taskId]),
    ).toEqual([]);
  });

  it("rereads a receipt repair that commits while final deletion waits on its row", async () => {
    const s = await seedArchivedRetentionTask(seed.db),
      id = await settledReceipt(s);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const cleaner = await env.session("final repair cleaner"),
      repair = await env.session("final receipt repair");
    const checked = barrier(),
      release = barrier();
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        checked.release();
        await release.wait;
      },
    );
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    await checked.wait;
    await repair.query("BEGIN");
    await repair.query(
      "UPDATE provider_event_receipts SET repair_claim_token = 'repair-owner', repair_claim_until = $2 WHERE id = $1",
      [id, shifted(60_000)],
    );
    try {
      release.release();
      expect(await env.waitUntilBlocked(cleaner)).toContain(repair.pid);
    } finally {
      release.release();
      await repair.query("COMMIT");
      await pending.catch(() => null);
    }
    expect(await pending).toEqual({ retryable: "provider_receipt_work_pending" });
    expect(await env.readCommitted("SELECT id FROM tasks WHERE id = $1", [s.taskId])).toHaveLength(
      1,
    );
    expect(
      await env.readCommitted(
        "SELECT repair_claim_token, repair_claim_until FROM provider_event_receipts WHERE id = $1",
        [id],
      ),
    ).toEqual([{ repair_claim_token: "repair-owner", repair_claim_until: shifted(60_000) }]);
    expect(
      await env.readCommitted("SELECT * FROM task_retention_claims WHERE task_id = $1", [s.taskId]),
    ).toEqual([]);
  });

  async function sibling(
    base: ScaffoldResult,
    number: number,
    daysAgo = 30,
    status: "completed" | "running" = "completed",
    taskId = ulid(),
  ) {
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: base.projectId,
        workflowId: base.workflowId,
        number,
        slug: `retention-${number}`,
        title: "Retention member",
        content: "Expire Result-linked evidence together.",
        createdBy: base.userId,
        deliveryCode: "required",
        resultRequirement: "required",
        requirePlanApproval: false,
      }),
      commandId: taskId,
      ingress: "browser",
      receipt: { scope: "project", scopeId: base.projectId },
    });
    const [coordinator] = await seed.db
      .insert(agents)
      .values({
        taskId,
        roleId: base.coordinatorRoleId,
        worktreePath: "",
        branchName: "child",
        state: "unknown",
        agentConfig: { type: "claude", model: "opus" },
        wireName: "coordinator",
        instanceIndex: 1,
      })
      .returning({ id: agents.id, wireName: agents.wireName });
    await installLegacyTaskStatusPreset(seed.db, taskId, status);
    if (status === "completed")
      await seed.db
        .update(taskStates)
        .set({ finishedAt: shifted(-daysAgo * DAY_MS) })
        .where(eq(taskStates.taskId, taskId));
    await seed.db.update(tasks).set({ taskDataRetentionDueAt: null }).where(eq(tasks.id, taskId));
    return { ...base, taskId, taskNumber: number, coordinator: must(coordinator, "coordinator") };
  }

  async function accepted(s: ScaffoldResult) {
    return { ...s, ...(await seedAcceptedResult(seed.db, s.taskId, "Retention Result")) };
  }
  type ResultFixture = Awaited<ReturnType<typeof accepted>>;
  function edgeValues(
    from: ResultFixture,
    to: ResultFixture,
    kind: "task" | "related_result",
    position = 0,
  ) {
    return {
      id: ulid(),
      projectId: from.projectId,
      attemptId: from.attemptId,
      position,
      registeredType: kind,
      role: "supporting" as const,
      title: "Group edge",
      displayMetadata: {},
      ...(kind === "task"
        ? { directTaskId: to.taskId }
        : { acceptedResultId: to.resultId, acceptedResultState: "accepted" as const }),
    };
  }
  async function runMember(s: ScaffoldResult, at = now) {
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId, at);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId, at);
    return { claim, outcome: await runTaskDataRetention(seed.db, claim, at) };
  }
  function mockCleanup() {
    return vi
      .spyOn(worktree, "deleteAllTaskUploads")
      .mockImplementation(async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
      });
  }

  it("commits an offline task's removal while the runtime capacity row is held", async () => {
    const task = await seedArchivedRetentionTask(seed.db);
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: task.accountId });
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, task.coordinator.id));
    const capacity = await env.session("runtime capacity writer");
    await capacity.query("BEGIN");
    try {
      await capacity.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [runtimeId]);
      expect((await runMember(task)).outcome).toBeNull();
      expect(await seed.db.$count(tasks, eq(tasks.id, task.taskId))).toBe(0);
      expect(
        await seed.db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.agentId, task.coordinator.id)),
      ).toMatchObject([{ runtimeId, scope: "agent", attemptedAt: null }]);
    } finally {
      await capacity.query("ROLLBACK");
    }
  });

  it("deletes an accepted Result's attempts, items, review, validation and publication before its task", async () => {
    const f = await accepted(await seedArchivedRetentionTask(seed.db));
    const itemId = ulid(),
      artifactId = ulid();
    await seed.db.insert(artifacts).values({
      seq: 2,
      id: artifactId,
      taskId: f.taskId,
      type: "commit",
      refData: { sha: "a".repeat(40) },
    });
    await seed.db.insert(resultItems).values([
      {
        id: itemId,
        projectId: f.projectId,
        attemptId: f.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Repository",
        displayMetadata: {},
        snapshotSourceTaskId: f.taskId,
        snapshotBranch: "main",
        snapshotHeadSha: "a".repeat(40),
      },
      {
        id: ulid(),
        projectId: f.projectId,
        attemptId: f.attemptId,
        position: 1,
        registeredType: "artifact",
        role: "supporting",
        title: "Commit",
        displayMetadata: {},
        artifactTaskId: f.taskId,
        artifactId,
      },
    ]);
    await seed.db.insert(resultAttempts).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: f.resultId,
      cycle: 1,
      attemptNumber: 2,
      commandId: ulid(),
      summary: "Another attempt",
      requestHash: "b".repeat(64),
      validationRequired: false,
    });
    const publicationId = ulid();
    await seed.db.insert(resultAttemptPublications).values({
      id: publicationId,
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: f.resultId,
      attemptId: f.attemptId,
      primaryItemId: itemId,
      provider: "github",
      providerPullRequestId: "77",
      providerPullRequestNumber: 77,
      providerPullRequestUrl: "https://github.com/o/r/pull/77",
      baseBranch: "main",
      headBranch: "task",
      submittedHeadSha: "a".repeat(40),
      publicationCommandId: ulid(),
    });
    const round = await seedValidationRound(seed.db, f, {
      target: { targetKind: "result", resultId: f.resultId, attemptId: f.attemptId },
      status: "settled",
      passes: [
        {
          kind: "result",
          status: "completed",
          requestedRoleId: f.workerRoleId,
          requestedRoleSlug: "worker",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "system",
        },
      ],
    });
    await seed.db.insert(resultValidationLinks).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: f.resultId,
      attemptId: f.attemptId,
      validationTaskId: f.taskId,
      validationId: must(round.passes[0], "pass").id,
    });
    const receiptId = await settledReceipt(f);
    await seed.db
      .update(providerEventReceipts)
      .set({ resolution: "matched", resultPublicationId: publicationId })
      .where(eq(providerEventReceipts.id, receiptId));
    const [review] = await seed.db
      .update(resultReviews)
      .set({
        decision: "provider_merge",
        ingress: "git_webhook",
        itemId,
        providerEventReceiptId: receiptId,
        providerEventKind: "pull_request_merged",
        resultPublicationId: publicationId,
      })
      .where(eq(resultReviews.attemptId, f.attemptId))
      .returning({ id: resultReviews.id });
    await seed.db.insert(taskEffects).values({
      id: ulid(),
      taskId: f.taskId,
      effectKind: "result_document_apply",
      target: f.attemptId,
      originCycle: 1,
      state: "succeeded",
      resultDocumentGeneration: 0,
      resultDocumentExecutionState: "settled",
      resultDocumentExecutionStartedAt: now,
      resultDocumentReviewId: must(review, "review").id,
    });
    await seed.db.insert(resultMemberMergeCommands).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      resultId: f.resultId,
      attemptId: f.attemptId,
      resultPublicationId: publicationId,
      cycle: 1,
      actorUserId: f.userId,
      commandId: ulid(),
      requestHash: "c".repeat(64),
      provider: "github",
      prNumber: 77,
      branch: "task",
      submittedHeadSha: "a".repeat(40),
      state: "committed",
      reviewId: must(review, "review").id,
      acceptedHeadSha: "a".repeat(40),
      mergeSha: "b".repeat(40),
      committedAt: now,
    });
    const cleanup = mockCleanup();
    expect((await runMember(f)).outcome).toBeNull();
    expect(cleanup).toHaveBeenCalledOnce();
    for (const table of [
      "tasks",
      "agents",
      "task_results",
      "result_attempts",
      "result_items",
      "result_reviews",
      "result_validation_links",
      "result_member_merge_commands",
      "task_effects",
      "provider_event_receipts",
      "slack_result_card_projections",
      "result_attempt_publications",
      "validations",
      "validation_rounds",
      "artifacts",
      "task_retention_claims",
    ])
      expect(await env.readCommitted(`SELECT * FROM ${table}`), table).toEqual([]);
  });

  it.each([0, 1, 2])("expires the A-B-C component together when member %s fires", async (index) => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db));
    const b = await accepted(await sibling(a, 2)),
      c = await accepted(await sibling(a, 3, 29));
    await seed.db
      .insert(resultItems)
      .values([edgeValues(a, b, "related_result"), edgeValues(b, c, "task")]);
    const cleanup = mockCleanup();
    const member = must([a, b, c][index], "member");
    const first = await runMember(member);
    expect(first.outcome).toEqual(shifted(DAY_MS));
    expect(cleanup).not.toHaveBeenCalled();
    expect(await seed.db.select().from(tasks)).toHaveLength(3);
    await completeDueRow(seed.db, {
      ...taskDataRetentionColumns,
      id: member.taskId,
      token: must(first.claim.taskDataRetentionClaimToken, "token"),
      nextDueAt: shifted(DAY_MS),
      now,
    });
    expect((await runMember(member, shifted(DAY_MS))).outcome).toBeNull();
    expect(cleanup.mock.calls.map((call) => call[1]).sort()).toEqual(
      [a.taskId, b.taskId, c.taskId].sort(),
    );
    expect(await seed.db.select().from(tasks)).toEqual([]);
    expect(await seed.db.select().from(taskResults)).toEqual([]);
  });

  it("keeps reviewed repository children until the goal is due and pre-deletes branch heads", async () => {
    const goal = await seedArchivedRetentionTask(seed.db);
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    await seed.db
      .update(taskStates)
      .set({ finishedAt: shifted(-29 * DAY_MS) })
      .where(eq(taskStates.taskId, goal.taskId));
    const children = [
      await accepted(await sibling(goal, 2)),
      await accepted(await sibling(goal, 3)),
    ];
    for (const child of children) {
      await updateTaskPolicy(seed.db, child.taskId, { goalTaskId: goal.taskId });
      await seed.db
        .update(resultReviews)
        .set({
          owningGoalTaskId: goal.taskId,
          goalieAgentId: goal.coordinator.id,
          acceptedHeadSha: "a".repeat(40),
          goalMergeSha: "b".repeat(40),
        })
        .where(eq(resultReviews.attemptId, child.attemptId));
      await seed.db.insert(goalChildBranchHeads).values({
        taskId: child.taskId,
        projectId: child.projectId,
        coordinatorAgentId: child.coordinator.id,
        executionGeneration: 0,
        branch: "child",
        headSha: "a".repeat(40),
      });
    }
    mockCleanup();
    expect((await runMember(must(children[0], "child"))).outcome).toEqual(shifted(DAY_MS));
    expect(await seed.db.select().from(tasks)).toHaveLength(3);
    expect((await runMember(goal, shifted(DAY_MS))).outcome).toBeNull();
    for (const table of [tasks, agents, goalChildBranchHeads, resultReviews])
      expect(await seed.db.select().from(table)).toEqual([]);
  });

  async function archivedGoal() {
    const goal = await seedArchivedRetentionTask(seed.db);
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    return goal;
  }
  async function goalChild(
    goal: ScaffoldResult,
    number: number,
    status: "completed" | "running" = "completed",
  ) {
    const child = await sibling(goal, number, 30, status);
    await seed.db
      .update(tasks)
      .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
      .where(eq(tasks.id, child.taskId));
    return child;
  }

  it("keeps a closed goal and its goal_task_id link while a child without Result edges is open", async () => {
    const goal = await archivedGoal();
    const child = await goalChild(goal, 2, "running");
    const cleanup = mockCleanup();
    expect((await runMember(goal)).outcome).toBeNull();
    expect(cleanup).not.toHaveBeenCalled();
    expect(
      (await seed.db.select({ id: tasks.id, goalTaskId: tasks.goalTaskId }).from(tasks)).sort(
        (a, b) => a.id.localeCompare(b.id),
      ),
    ).toEqual(
      [
        { id: goal.taskId, goalTaskId: null },
        { id: child.taskId, goalTaskId: goal.taskId },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    await seed.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "user",
        finishedAt: shifted(-30 * DAY_MS),
      })
      .where(eq(taskStates.taskId, child.taskId));
    expect((await runMember(child)).outcome).toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("deletes a closed goal together with its retainable children as one group", async () => {
    const goal = await archivedGoal();
    const children = [await goalChild(goal, 2), await goalChild(goal, 3)];
    const cleanup = mockCleanup();
    expect((await runMember(must(children[1], "child"))).outcome).toBeNull();
    expect(cleanup.mock.calls.map((call) => call[1]).sort()).toEqual(
      [goal.taskId, ...children.map((child) => child.taskId)].sort(),
    );
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("locks a goal group goal-first so a goal fence reading its child cannot deadlock", async () => {
    // Incident shape: a UUID goal sorts after its ULID children.
    const child = await seedArchivedRetentionTask(seed.db);
    const goal = await sibling(child, 2, 30, "completed", "ffffffff-0000-4000-8000-000000000000");
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    await seed.db
      .update(tasks)
      .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
      .where(eq(tasks.id, child.taskId));
    expect(goal.taskId > child.taskId).toBe(true);
    const cleanup = mockCleanup();
    await armForTest(seed.db, taskDataRetentionColumns, child.taskId, now);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, child.taskId, now);
    const fence = await env.session("goal MCP fence"),
      worker = await env.session("retention worker"),
      probe = await env.session("child probe");
    await fence.query("BEGIN");
    let retaining: ReturnType<typeof runTaskDataRetention> | undefined;
    try {
      await fence.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.taskId]);
      retaining = runTaskDataRetention(worker.db, claim, now);
      void Promise.allSettled([retaining]);
      expect(await env.waitUntilBlocked(worker)).toContain(fence.pid);
      // Retention waits on the goal before holding any child.
      await probe.query("BEGIN");
      await probe.query("SELECT id FROM tasks WHERE id=$1 FOR SHARE NOWAIT", [child.taskId]);
      await probe.query("ROLLBACK");
      // The fence body then reads the child, as resolveTaskState does.
      await fence.query("SELECT id FROM tasks WHERE id=$1 FOR SHARE", [child.taskId]);
      await fence.query("COMMIT");
      expect(await retaining).toBeNull();
    } finally {
      await fence.query("ROLLBACK");
      await retaining?.catch(() => null);
    }
    expect(cleanup.mock.calls.map((call) => call[1]).sort()).toEqual(
      [child.taskId, goal.taskId].sort(),
    );
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("preserves the goal group when a goal child appears during upload cleanup", async () => {
    const goal = await archivedGoal();
    const child = await goalChild(goal, 2);
    const late = await sibling(goal, 3);
    let added = false;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, id, beforeCleanup) => {
        await beforeCleanup?.();
        if (id === child.taskId && !added) {
          added = true;
          await seed.db
            .update(tasks)
            .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
            .where(eq(tasks.id, late.taskId));
        }
      },
    );
    const { claim, outcome } = await runMember(goal);
    expect(outcome).toEqual({ retryable: "retention_group_changed" });
    expect(await seed.db.select().from(tasks)).toHaveLength(3);
    const [owner] = await seed.db
      .select({ token: tasks.taskDataRetentionClaimToken })
      .from(tasks)
      .where(eq(tasks.id, goal.taskId));
    expect(owner?.token).toBe(claim.taskDataRetentionClaimToken);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("keeps a replacement and its source together until the replacement deadline", async () => {
    const source = await accepted(await seedArchivedRetentionTask(seed.db));
    const replacement = await sibling(source, 2, 29);
    await seed.db
      .update(tasks)
      .set({ replacementSourceAttemptId: source.attemptId })
      .where(eq(tasks.id, replacement.taskId));
    mockCleanup();
    expect((await runMember(source)).outcome).toEqual(shifted(DAY_MS));
    expect((await runMember(replacement, shifted(DAY_MS))).outcome).toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("a pending input pins the whole group and its production removal rearms deletion", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2));
    const host = await sibling(a, 3, 0);
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    const id = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id,
      taskId: host.taskId,
      targetAgentId: host.coordinator.id,
      sourceChildTaskId: b.taskId,
      kind: "goal_child_notice",
      payload: "pin",
      refId: id,
    });
    const cleanup = mockCleanup();
    const first = await runMember(a);
    expect(first.outcome).toBeNull();
    expect(cleanup).not.toHaveBeenCalled();
    await completeDueRow(seed.db, {
      ...taskDataRetentionColumns,
      id: a.taskId,
      token: must(first.claim.taskDataRetentionClaimToken, "token"),
      nextDueAt: null,
      now,
    });
    await terminallyRemovePendingInput(seed.db, {
      identity: { id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
      reason: "task_terminal",
    });
    const [armed] = await seed.db.select().from(tasks).where(eq(tasks.id, b.taskId));
    expect(armed?.taskDataRetentionDueAt).toBeInstanceOf(Date);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, b.taskId);
    expect(await runTaskDataRetention(seed.db, claim, now)).toBeNull();
    expect(await seed.db.select({ id: tasks.id }).from(tasks)).toEqual([{ id: host.taskId }]);
  });

  it.each(["task", "related_result"] as const)(
    "rechecks a concurrent incoming %s edge after locking its referenced parent",
    async (kind) => {
      const a = await accepted(await seedArchivedRetentionTask(seed.db));
      const outside = await accepted(await sibling(a, 2, 29));
      const holder = await env.session("edge writer"),
        cleaner = await env.session("edge retention");
      const cleanup = mockCleanup();
      await armForTest(seed.db, taskDataRetentionColumns, a.taskId);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, a.taskId);
      await holder.query("BEGIN");
      await holder.query(
        kind === "task"
          ? "SELECT id FROM tasks WHERE id=$1 FOR KEY SHARE"
          : "SELECT id FROM task_results WHERE id=$1 FOR KEY SHARE",
        [kind === "task" ? a.taskId : a.resultId],
      );
      const pending = runTaskDataRetention(cleaner.db, claim, now);
      try {
        expect(await env.waitUntilBlocked(cleaner)).toContain(holder.pid);
        await holder.db.insert(resultItems).values(edgeValues(outside, a, kind));
      } finally {
        await holder.query("COMMIT");
      }
      expect(await pending).toEqual({ retryable: "retention_group_changed" });
      expect(cleanup).not.toHaveBeenCalled();
      expect(await seed.db.select().from(tasks)).toHaveLength(2);
      expect(await runTaskDataRetention(cleaner.db, claim, now)).toEqual(shifted(DAY_MS));
    },
  );

  it("blocks sibling reopen and a competing group runner while the initiating lease owns cleanup", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2));
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    const entered = barrier(),
      release = barrier();
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        entered.release();
        await release.wait;
      },
    );
    await armForTest(seed.db, taskDataRetentionColumns, a.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, a.taskId);
    const cleaner = await env.session("group owner"),
      competitor = await env.session("group competitor");
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    try {
      await entered.wait;
      const claims = await seed.db.select().from(taskRetentionClaims);
      expect(claims).toHaveLength(2);
      expect(
        claims.every(
          (c) => c.leaseOwnerTaskId === a.taskId && c.token === claim.taskDataRetentionClaimToken,
        ),
      ).toBe(true);
      const state = await loadRetentionState(seed.db, b.taskId);
      await expect(
        runGuardedReopenCommand(competitor.db, {
          taskId: b.taskId,
          terminalEventId: must(state.lastLifecycleEventId, "event"),
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "success_followup", toPhase: "execute" },
          followupOwner: { agentId: b.coordinator.id, executionGeneration: 0, branchName: "main" },
        }),
      ).rejects.toThrow("task retention cleanup is in progress");
      await armForTest(seed.db, taskDataRetentionColumns, b.taskId);
      const rival = await claimRetention(seed.db, taskDataRetentionColumns, b.taskId);
      expect(await runTaskDataRetention(competitor.db, rival, now)).toEqual({
        retryable: "retention_authority_changed",
      });
      expect(await seed.db.select().from(taskRetentionClaims)).toEqual(claims);
    } finally {
      release.release();
      await pending;
    }
    expect(await pending).toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  type BlockerKind = "unresolved-receipt" | "reconcile-effect" | "pending-merge" | "leased-outbox";
  const blockerKinds: BlockerKind[] = [
    "unresolved-receipt",
    "reconcile-effect",
    "pending-merge",
    "leased-outbox",
  ];
  const blockerCode = (kind: BlockerKind) =>
    kind === "leased-outbox" ? "integration_outbox_work_pending" : "provider_receipt_work_pending";
  /** Seed one provider-work blocker, or its settled form that `blockSql` turns live. */
  async function insertBlocker(kind: BlockerKind, f: ResultFixture, settled = false) {
    const id = crypto.randomUUID();
    if (kind === "unresolved-receipt") {
      const receiptId = await settledReceipt(f);
      if (!settled)
        await seed.db
          .update(providerEventReceipts)
          .set({ resolution: "pending", resolvedAt: null })
          .where(eq(providerEventReceipts.id, receiptId));
      return receiptId;
    }
    if (kind === "reconcile-effect") {
      await seed.db.insert(taskEffects).values({
        id,
        taskId: f.taskId,
        effectKind: "provider_merge_reconcile",
        target: "retention-test",
        originCycle: 1,
        state: settled ? "succeeded" : "pending",
      });
      return id;
    }
    if (kind === "pending-merge") {
      await seed.db.insert(resultMemberMergeCommands).values({
        id,
        projectId: f.projectId,
        taskId: f.taskId,
        resultId: f.resultId,
        attemptId: f.attemptId,
        cycle: 1,
        actorUserId: f.userId,
        commandId: id,
        requestHash: "a".repeat(64),
        provider: "github",
        prNumber: 77,
        branch: "task",
        submittedHeadSha: "a".repeat(40),
        ...(settled ? { state: "abandoned" as const } : {}),
      });
      return id;
    }
    const [channel] = await seed.db
      .insert(taskChannels)
      .values({
        taskId: f.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: `retention-test-${id}`,
        coordinates: {},
      })
      .returning();
    if (!channel) throw new Error("retention channel missing");
    await seed.db.insert(integrationOutbox).values({
      id,
      channelId: channel.id,
      accountId: f.accountId,
      projectId: f.projectId,
      taskId: f.taskId,
      op: "post",
      payload: { op: "post", text: "Result" },
      destination: {
        provider: "slack",
        kind: "thread",
        connection: {
          accountId: f.accountId,
          provider: "slack",
          connectionKey: "retention-test",
        },
        coordinates: {},
        logicalKey: `retention-test-${id}`,
      },
      idempotencyKey: id,
      ...(settled
        ? { status: "sent" as const }
        : {
            providerDispatchStartedAt: new Date(),
            providerDispatchLeaseUntil: new Date(Date.now() + 60000),
            status: "sending" as const,
          }),
    });
    return id;
  }
  /** Raw SQL turning a settled blocker live, for a writer session holding the task lock. */
  function blockSql(kind: BlockerKind): string {
    switch (kind) {
      case "unresolved-receipt":
        return "UPDATE provider_event_receipts SET resolution = 'pending', resolved_at = NULL WHERE id = $1";
      case "reconcile-effect":
        return "UPDATE task_effects SET state = 'pending' WHERE id = $1";
      case "pending-merge":
        return "UPDATE result_member_merge_commands SET state = 'pending' WHERE id = $1";
      case "leased-outbox":
        return "UPDATE integration_outbox SET status = 'sending' WHERE id = $1";
    }
  }
  async function seedCleanupWitness(tx: Tx, ownerId: string, token: string, taskIds: string[]) {
    await tx
      .insert(taskRetentionClaims)
      .values(taskIds.map((taskId) => ({ taskId, leaseOwnerTaskId: ownerId, token })));
    expect(
      await insertTaskRetentionCleanupWitness(tx, {
        ownerId,
        token,
        expiresAt: shifted(DAY_MS),
      }),
    ).toBe(true);
  }

  it("enrollment witness sees a writer that starts before claims exist, without locking unrelated project tasks", async () => {
    const owner = await accepted(await seedArchivedRetentionTask(seed.db));
    const member = await accepted(await sibling(owner, 2));
    const unrelated = await accepted(await sibling(owner, 3));
    const memberReceipt = await insertBlocker("unresolved-receipt", member, true);
    const unrelatedOutbox = await insertBlocker("leased-outbox", unrelated);
    const enroll = await env.session("witness enrollment");
    const writer = await env.session("witness member writer");
    const sender = await env.session("unrelated confirmed send");
    await sender.query("SET statement_timeout = '4s'");
    const guarded = barrier(),
      resume = barrier();
    const scope = { projectIds: [owner.projectId], taskIds: [owner.taskId, member.taskId] };
    const pendingEnrollment = enroll.db.transaction(async (tx) => {
      expect(await acquireTaskRetentionEnrollmentGuards(tx, scope)).toBe(true);
      guarded.release();
      await resume.wait;
      await seedCleanupWitness(tx, owner.taskId, "first", scope.taskIds);
    });
    try {
      await Promise.race([guarded.wait, pendingEnrollment]);
      const mutation = writer.query(blockSql("unresolved-receipt"), [memberReceipt]);
      const settled = Promise.allSettled([mutation]);
      try {
        await expectRowLockWait(
          env,
          writer,
          enroll,
          {
            table: "task_retention_guards",
            key: "owner_id",
            ids: [member.taskId],
          },
          { operation: mutation },
        );
        await sender.query(
          "UPDATE integration_outbox SET status = 'sent', provider_dispatch_lease_until = NULL WHERE id = $1",
          [unrelatedOutbox],
        );
        expect(
          (
            await seed.db
              .select({ status: integrationOutbox.status })
              .from(integrationOutbox)
              .where(eq(integrationOutbox.id, unrelatedOutbox))
          )[0]?.status,
        ).toBe("sent");
        expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
      } finally {
        resume.release();
        await settled;
      }
      await mutation;
    } finally {
      resume.release();
      await pendingEnrollment;
    }
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toMatchObject([
      { ownerId: owner.taskId, token: "first", dirty: true },
    ]);
  });

  it("enrollment witness fails NOWAIT against an existing member writer and fails closed on a missing guard", async () => {
    const owner = await accepted(await seedArchivedRetentionTask(seed.db));
    const member = await accepted(await sibling(owner, 2));
    const blocker = await insertBlocker("reconcile-effect", member, true);
    const writer = await env.session("witness dependency writer");
    const enroll = await env.session("witness enroll contender");
    const scope = { taskIds: [owner.taskId, member.taskId], projectIds: [owner.projectId] };
    await writer.query("BEGIN");
    try {
      await writer.query(blockSql("reconcile-effect"), [blocker]);
      await expect(
        enroll.db.transaction((tx) => acquireTaskRetentionEnrollmentGuards(tx, scope)),
      ).rejects.toSatisfy((error: Error) => describeDbError(error)?.code === "55P03");
    } finally {
      await writer.query("COMMIT");
    }
    await enroll.db.transaction(async (tx) => {
      expect(await acquireTaskRetentionEnrollmentGuards(tx, scope)).toBe(true);
      const [effect] = await tx
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.id, blocker));
      expect(effect?.state).toBe("pending");
    });
    await seed.db
      .delete(taskRetentionGuards)
      .where(
        and(eq(taskRetentionGuards.kind, "task"), eq(taskRetentionGuards.ownerId, member.taskId)),
      );
    expect(
      await enroll.db.transaction((tx) => acquireTaskRetentionEnrollmentGuards(tx, scope)),
    ).toBe(false);
  });

  it.each(["claim", "policy", "legacy edge", "attachment", "teardown"] as const)(
    "enrollment witness invalidates the exact group token on %s and cannot reset it",
    async (change) => {
      const owner = await accepted(await seedArchivedRetentionTask(seed.db));
      const member = await accepted(await sibling(owner, 2));
      await seed.db.transaction(async (tx) => {
        expect(
          await acquireTaskRetentionEnrollmentGuards(tx, {
            projectIds: [owner.projectId],
            taskIds: [owner.taskId, member.taskId],
          }),
        ).toBe(true);
        await seedCleanupWitness(tx, owner.taskId, "prior", [owner.taskId, member.taskId]);
      });
      // Lease renewal and non-eligibility bookkeeping never touch the witness.
      await seed.query(
        "UPDATE tasks SET task_data_retention_claim_until = clock_timestamp() WHERE id = $1",
        [member.taskId],
      );
      expect((await seed.db.select().from(taskRetentionCleanupWitnesses))[0]?.dirty).toBe(false);
      if (change === "claim") {
        await seed.db
          .update(taskRetentionClaims)
          .set({ token: "replacement" })
          .where(eq(taskRetentionClaims.taskId, member.taskId));
      } else if (change === "policy") {
        await seed.db
          .update(projects)
          .set({ taskDataRetentionDays: null })
          .where(eq(projects.id, member.projectId));
      } else if (change === "legacy edge") {
        await seed.db.insert(resultItems).values(edgeValues(member, owner, "related_result"));
      } else if (change === "attachment") {
        const outside = await sibling(owner, 3);
        await seed.db.insert(taskAttachments).values({
          id: ulid(),
          accountId: owner.accountId,
          kind: "task",
          independent: true,
          taskId: outside.taskId,
          taskProjectId: outside.projectId,
          retentionSourceTaskId: member.taskId,
          sourceProjectId: member.projectId,
        });
      } else {
        await seed.db
          .update(projects)
          .set({ canvasDeletionStartedAt: now })
          .where(eq(projects.id, member.projectId));
      }

      await seed.db.transaction(async (tx) => {
        expect((await tx.select().from(taskRetentionCleanupWitnesses))[0]?.dirty).toBe(true);
        expect(
          await insertTaskRetentionCleanupWitness(tx, {
            ownerId: owner.taskId,
            token: "prior",
            expiresAt: shifted(2 * DAY_MS),
          }),
        ).toBe(false);
        expect((await tx.select().from(taskRetentionCleanupWitnesses))[0]?.dirty).toBe(true);
        await tx.delete(taskRetentionClaims).where(eq(taskRetentionClaims.token, "prior"));
        await removeTaskRetentionCleanupWitness(tx, { ownerId: owner.taskId, token: "prior" });
      });
      expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
    },
  );

  it("enrollment witness reaps expired proofs and guards whose owners are gone", async () => {
    const owner = await seedArchivedRetentionTask(seed.db);
    const member = await sibling(owner, 2);
    await seed.db.transaction(async (tx) => {
      expect(
        await acquireTaskRetentionEnrollmentGuards(tx, {
          projectIds: [owner.projectId],
          taskIds: [owner.taskId, member.taskId],
        }),
      ).toBe(true);
      await seedCleanupWitness(tx, owner.taskId, "prior", [owner.taskId, member.taskId]);
    });
    await seed.db.delete(tasks).where(eq(tasks.id, member.taskId));
    expect(await seed.db.select().from(taskRetentionRetiredGuards)).toEqual([
      { kind: "task", ownerId: member.taskId },
    ]);
    expect(await seed.db.select().from(taskRetentionGuards)).toHaveLength(3);
    const holder = await env.session("retired guard holder");
    await holder.query("BEGIN");
    try {
      await holder.query(
        "SELECT owner_id FROM task_retention_guards WHERE kind = 'task' AND owner_id = $1 FOR UPDATE",
        [member.taskId],
      );
      await seed.db.transaction((tx) =>
        reapTaskRetentionProofRows(tx, { at: shifted(2 * DAY_MS), limit: 1 }),
      );
      expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
      expect(await seed.db.select().from(taskRetentionRetiredGuards)).toHaveLength(1);
    } finally {
      await holder.query("ROLLBACK");
    }
    await seed.db.transaction((tx) =>
      reapTaskRetentionProofRows(tx, { at: shifted(2 * DAY_MS), limit: 1 }),
    );
    expect(await seed.db.select().from(taskRetentionRetiredGuards)).toEqual([]);
    expect(await seed.db.select().from(taskRetentionGuards)).toHaveLength(2);
  });

  it("reaps proof rows on the periodic maintenance pass even with no due tasks", async () => {
    const retired = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db.delete(tasks).where(eq(tasks.id, retired.taskId));
    await seed.db.insert(taskRetentionCleanupWitnesses).values({
      ownerId: retired.taskId,
      token: "expired",
      expiresAt: new Date(0),
    });
    const unregister = registerSchedulerDueWorkJobs(seed.db, { includeRetention: true });
    try {
      await runDueWorkJobBatch(seed.db, "released-document-cleanup");
      expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
      expect(await seed.db.select().from(taskRetentionRetiredGuards)).toEqual([]);
      expect(await seed.db.select().from(taskRetentionGuards)).toEqual([
        { kind: "project", ownerId: retired.projectId },
      ]);
    } finally {
      unregister();
    }
  });

  async function acceptedGoalGroup() {
    const goal = await accepted(await archivedGoal());
    const child = await accepted(await goalChild(goal, 2));
    return { goal, child };
  }
  /** Cleanup mock with two fenced steps per member and a hook after the first step. */
  function steppedCleanup(between: () => Promise<void>, purge?: () => void) {
    let steps = 0,
      fired = false;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await beforeCleanup?.();
        steps += 1;
        if (!fired) {
          fired = true;
          await between();
        }
        await beforeCleanup?.();
        purge?.();
        steps += 1;
      },
    );
    return () => steps;
  }

  it.each(blockerKinds)("keeps a goal group while a non-owner member has %s", async (kind) => {
    const { goal, child } = await acceptedGoalGroup();
    await insertBlocker(kind, child);
    const cleanup = mockCleanup();
    expect((await runMember(goal)).outcome).toEqual({ retryable: blockerCode(kind) });
    expect(cleanup).not.toHaveBeenCalled();
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("keeps a Result-linked task whose attempt names an open task", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2, 30, "running"));
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    const cleanup = mockCleanup();
    expect((await runMember(a)).outcome).toBeNull();
    expect(cleanup).not.toHaveBeenCalled();
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
  });

  it.each(blockerKinds)(
    "refuses final deletion when %s commits under a member lock after cleanup",
    async (kind) => {
      const { goal, child } = await acceptedGoalGroup();
      const blockerId = await insertBlocker(kind, child, true);
      const cleaner = await env.session("final blocker cleaner"),
        writer = await env.session("final blocker writer");
      const cleaned = barrier(),
        proceed = barrier();
      let calls = 0;
      vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
        async (_db, _id, beforeCleanup) => {
          await beforeCleanup?.();
          calls += 1;
          if (calls === 2) {
            cleaned.release();
            await proceed.wait;
          }
        },
      );
      await armForTest(seed.db, taskDataRetentionColumns, goal.taskId);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, goal.taskId);
      const pending = runTaskDataRetention(cleaner.db, claim, now);
      await cleaned.wait;
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [child.taskId]);
      await writer.query(blockSql(kind), [blockerId]);
      try {
        proceed.release();
        expect(await env.waitUntilBlocked(cleaner)).toContain(writer.pid);
      } finally {
        proceed.release();
        await writer.query("COMMIT");
        await pending.catch(() => null);
      }
      expect(await pending).toEqual({ retryable: blockerCode(kind) });
      expect(await seed.db.select().from(tasks)).toHaveLength(2);
      expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
    },
  );

  it("stops the next cleanup step when a blocker commits between steps", async () => {
    const { goal, child } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      await insertBlocker("pending-merge", child);
    });
    expect((await runMember(goal)).outcome).toEqual({ retryable: "provider_receipt_work_pending" });
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("stops the next upload cleanup when a push deadline leaves a clean witness", async () => {
    const { goal, child } = await acceptedGoalGroup();
    const writer = await env.session("push deadline between cleanup steps");
    const purge = vi.fn();
    const steps = steppedCleanup(async () => {
      await writer.query(
        `insert into git_push_requests
           (id,task_id,project_id,runtime_id,coordinator_agent_id,repo_url,git_provider,
            default_branch,branch,origin,timeout_seconds,deadline_at,state,send_attempts)
         values ('deadline',$1,$2,'runtime',$3,'git@github.com:org/repo','github',
                 'main','work','ssh',60,$4,'running',1)`,
        [child.taskId, child.projectId, child.coordinator.id, shifted(-DAY_MS)],
      );
      const [claim] = await claimGitPushDeadlines(writer.db, { limit: 1, now });
      await runClaimedGitPushDeadline(writer.db, must(claim, "push deadline claim"));
      expect(
        await writer.db
          .select({ failure: gitPushRequests.failureCause })
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, "deadline")),
      ).toEqual([{ failure: "runtime_no_report" }]);
      expect(
        await writer.db
          .select({ dirty: taskRetentionCleanupWitnesses.dirty })
          .from(taskRetentionCleanupWitnesses),
      ).toEqual([{ dirty: false }]);
    }, purge);
    expect((await runMember(goal)).outcome).toEqual({ retryable: "provider_receipt_work_pending" });
    expect(steps()).toBe(1);
    expect(purge).not.toHaveBeenCalled();
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("falls back to the waiting inspection when a non-owner member is locked by a receipt repair", async () => {
    const { goal, child } = await acceptedGoalGroup();
    const receiptId = await settledReceipt(child);
    const cleaner = await env.session("member-contention cleaner"),
      repair = await env.session("member receipt repair");
    const locked = barrier();
    const steps = steppedCleanup(async () => {
      await repair.query("BEGIN");
      await repair.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [child.taskId]);
      await repair.query("UPDATE provider_event_receipts SET repair_due_at = $2 WHERE id = $1", [
        receiptId,
        now,
      ]);
      locked.release();
    });
    await armForTest(seed.db, taskDataRetentionColumns, goal.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, goal.taskId);
    const pending = runTaskDataRetention(cleaner.db, claim, now);
    try {
      await locked.wait;
      expect(await env.waitUntilBlocked(cleaner)).toContain(repair.pid);
    } finally {
      await repair.query("COMMIT");
      await pending.catch(() => null);
    }
    expect(await pending).toEqual({ retryable: "provider_receipt_work_pending" });
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it.each(["task", "related_result"] as const)(
    "falls back to the waiting inspection while an incoming %s reference is in flight",
    async (kind) => {
      const a = await accepted(await seedArchivedRetentionTask(seed.db));
      const outside = await accepted(await sibling(a, 2, 29));
      const cleaner = await env.session("incoming-reference cleaner"),
        writer = await env.session("incoming-reference writer");
      const inFlight = barrier();
      let fileCleanups = 0;
      vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
        async (_db, _id, beforeCleanup) => {
          await beforeCleanup?.();
          await writer.query("BEGIN");
          // The FK lock an item insert takes on its referenced task or Result.
          await writer.query(
            kind === "task"
              ? "SELECT id FROM tasks WHERE id = $1 FOR KEY SHARE"
              : "SELECT id FROM task_results WHERE id = $1 FOR KEY SHARE",
            [kind === "task" ? a.taskId : a.resultId],
          );
          await writer.db.insert(resultItems).values(edgeValues(outside, a, kind));
          inFlight.release();
          await beforeCleanup?.();
          fileCleanups += 1;
        },
      );
      await armForTest(seed.db, taskDataRetentionColumns, a.taskId);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, a.taskId);
      const pending = runTaskDataRetention(cleaner.db, claim, now);
      try {
        await inFlight.wait;
        expect(await env.waitUntilBlocked(cleaner)).toContain(writer.pid);
      } finally {
        await writer.query("COMMIT");
        await pending.catch(() => null);
      }
      expect(await pending).toEqual({ retryable: "retention_group_changed" });
      expect(fileCleanups).toBe(0);
      expect(await seed.db.select().from(tasks)).toHaveLength(2);
      expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
    },
  );

  it("stops the next cleanup step when the owner token is lost between steps", async () => {
    const { goal } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      await seed.db
        .update(tasks)
        .set({ taskDataRetentionClaimToken: "replaced-owner" })
        .where(eq(tasks.id, goal.taskId));
    });
    expect((await runMember(goal)).outcome).toBeNull();
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
  });

  it("stops the next cleanup step when the policy is disabled between steps", async () => {
    const { goal } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      await seed.db
        .update(projects)
        .set({ taskDataRetentionDays: null })
        .where(eq(projects.id, goal.projectId));
    });
    expect((await runMember(goal)).outcome).toBeNull();
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("refuses the next gate on the initiating member after a different member loses its claim", async () => {
    const { goal, child } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      await seed.db
        .update(taskRetentionClaims)
        .set({ token: "member-replacement" })
        .where(eq(taskRetentionClaims.taskId, child.taskId));
    });
    expect((await runMember(goal)).outcome).toEqual({ retryable: "retention_authority_changed" });
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toMatchObject([
      { taskId: child.taskId, token: "member-replacement" },
    ]);
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
  });

  it("cannot revive the initiating lease after it expires between cleanup operations", async () => {
    const { goal } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      await seed.db
        .update(tasks)
        .set({ taskDataRetentionClaimUntil: now })
        .where(eq(tasks.id, goal.taskId));
      expect((await seed.db.select().from(taskRetentionCleanupWitnesses))[0]?.dirty).toBe(false);
    });
    await expect(runMember(goal)).rejects.toBeInstanceOf(RetentionLeaseExpiredError);
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
  });

  it.each(["missing", "expired"] as const)("stops the batch on a %s witness", async (mode) => {
    const { goal } = await acceptedGoalGroup();
    const steps = steppedCleanup(async () => {
      if (mode === "missing") {
        await seed.db.delete(taskRetentionCleanupWitnesses);
      } else {
        await seed.db.update(taskRetentionCleanupWitnesses).set({ expiresAt: now });
      }
    });
    expect((await runMember(goal)).outcome).toEqual({ retryable: "retention_authority_changed" });
    expect(steps()).toBe(1);
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
  });

  it("cannot pass a contended witness; the next token can fully retry cleanup", async () => {
    const { goal } = await acceptedGoalGroup();
    const cleaner = await env.session("contended witness cleaner");
    const writer = await env.session("witness lock holder");
    const refused = barrier();
    const trace = instrumentPostgresPool(cleaner.db.$client, {
      observe: ({ type, query }) => {
        if (
          type === "query-end" &&
          query?.errorCode === "55P03" &&
          query.sql.includes("SELECT owner_id FROM task_retention_cleanup_witnesses")
        )
          refused.release();
      },
    });
    let completed = 0;
    let first = true;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        if (first) {
          first = false;
          await writer.query("BEGIN");
          await writer.query(
            "SELECT owner_id FROM task_retention_cleanup_witnesses WHERE owner_id = $1 FOR UPDATE",
            [goal.taskId],
          );
        }
        await beforeCleanup?.();
        completed++;
      },
    );
    await armForTest(seed.db, taskDataRetentionColumns, goal.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, goal.taskId);
    const retaining = runTaskDataRetention(cleaner.db, claim, now);
    try {
      await waitForRetentionPause({ entered: refused }, retaining);
      expect(completed).toBe(0);
    } finally {
      await writer.query("ROLLBACK");
      await retaining.catch(() => null);
      trace.restore();
    }
    const outcome = await retaining;
    expect(outcome).toEqual({ retryable: "retention_authority_changed" });
    expect(completed).toBe(0);
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
    await completeDueRow(seed.db, {
      ...taskDataRetentionColumns,
      id: goal.taskId,
      token: must(claim.taskDataRetentionClaimToken, "first token"),
      outcome: { retryable: "retention_authority_changed" },
      now,
    });
    const [settled] = await seed.db
      .select({
        retryAt: tasks.taskDataRetentionRetryNotBefore,
        token: tasks.taskDataRetentionClaimToken,
      })
      .from(tasks)
      .where(eq(tasks.id, goal.taskId));
    expect(settled?.token).toBeNull();
    const later = must(settled?.retryAt, "persisted retry deadline");
    const retry = await claimRetention(seed.db, taskDataRetentionColumns, goal.taskId, later);
    expect(retry.taskDataRetentionClaimToken).not.toBe(claim.taskDataRetentionClaimToken);
    expect(await runTaskDataRetention(cleaner.db, retry, later)).toBeNull();
    expect(completed).toBe(2);
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("probes only exact rows per cleanup operation on a large mature attachment ring", async () => {
    const count = 128;
    const owner = await seedArchivedRetentionTask(seed.db);
    const members = [owner];
    for (let i = 1; i < count; i++) members.push(await sibling(owner, i + 1));
    await seed.db
      .insert(taskAttachments)
      .values(
        members.map((member, i) =>
          directedCitation(member, must(members[(i + 1) % count], "ring successor")),
        ),
      );
    await armForTest(seed.db, taskDataRetentionColumns, owner.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, owner.taskId);
    const cleaner = await env.session("large mature ring cleaner");
    let phase = "enrollment";
    const trace = instrumentPostgresPool(cleaner.db.$client, {
      label: () => phase,
      captureParameters: (statement) =>
        statement.includes("FOR UPDATE OF g NOWAIT") ? [2] : phase === "cleanup",
    });
    const prober = await env.session("retention gate EXPLAIN");
    let gateRows = 0;
    let gates = 0;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        phase = "cleanup";
        for (let i = 0; i < 3; i++) {
          await beforeCleanup?.();
          if (gates === 0) {
            // Measure actual rows visited, not only the rows returned by the probes.
            const statements = trace.queries.filter(
              (q) => q.label === "cleanup" && q.kind === "statement" && q.rowCount === 1,
            );
            await prober.query("BEGIN");
            try {
              for (const q of statements) {
                const [explained] = await prober.query<{
                  "QUERY PLAN": { Plan: PlanNode }[];
                }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${q.sql}`, q.parameters);
                const nodes = planNodes(must(explained?.["QUERY PLAN"][0], "gate plan").Plan);
                for (const node of nodes) {
                  if (!node["Relation Name"] || !node["Node Type"]?.endsWith("Scan")) continue;
                  const filtered =
                    "Rows Removed by Filter" in node ? node["Rows Removed by Filter"] : 0;
                  gateRows +=
                    ((node["Actual Rows"] ?? 0) + (typeof filtered === "number" ? filtered : 0)) *
                    (node["Actual Loops"] ?? 1);
                }
              }
            } finally {
              await prober.query("ROLLBACK");
            }
          }
          gates++;
        }
        phase = "final";
      },
    );
    trace.start();
    try {
      expect(await runTaskDataRetention(cleaner.db, claim, now)).toBeNull();
      const statements = trace.queries.filter((query) => query.kind === "statement");
      const enrollments = statements.filter((q) => q.sql.includes("FOR UPDATE OF g NOWAIT"));
      expect(enrollments).toHaveLength(1);
      expect(enrollments[0]?.label).toBe("enrollment");
      expect(enrollments[0]?.parameters).toEqual([null, null, count + 1]);
      const checks = statements.filter(
        (q) => q.label === "cleanup" && !q.sql.startsWith("set transaction"),
      );
      expect(gates).toBe(3 * count);
      expect(checks).toHaveLength(3 * gates);
      expect(gateRows).toBeGreaterThanOrEqual(4);
      expect(gateRows).toBeLessThanOrEqual(8);
      expect(checks.every((q) => q.rowCount === 1)).toBe(true);
      expect(checks.filter((q) => q.sql.includes("FOR SHARE NOWAIT"))).toHaveLength(2 * gates);
      expect(checks.filter((q) => q.sql.includes("WITH owner_lease AS MATERIALIZED"))).toHaveLength(
        gates,
      );
      const exactForgeState = /join task_states s on s\.task_id=t\.id\s+where t\.id=op\.task_id/;
      const gateSql = checks.map((q) => q.sql.replace(exactForgeState, "")).join("\n");
      expect(gateSql).not.toMatch(
        /task_attachments|task_results|result_attempts|task_states|provider_event_receipts/,
      );
      const outboxChecks = checks.filter((q) => q.sql.includes('"integration_outbox"'));
      expect(outboxChecks).toHaveLength(gates);
      for (const { sql, parameters } of outboxChecks) {
        expect(sql).toContain("UPDATE tasks t SET task_data_retention_claim_until");
        expect(sql.match(/\b(?:FROM|JOIN) "integration_outbox"/gi)).toHaveLength(1);
        const scoped = must(
          /SELECT 1 FROM "integration_outbox"\s+WHERE "integration_outbox"\."task_id" in \(([^)]+)\) AND/.exec(
            sql,
          )?.[1],
          "exact unresolved remote send scope",
        );
        const ids = scoped
          .split(",")
          .map((placeholder) => parameters?.[Number(placeholder.trim().slice(1)) - 1]);
        expect(new Set(ids)).toEqual(new Set(members.map(({ taskId }) => taskId)));
        expect(sql).toContain("\"integration_outbox\".\"status\" in ('sending','unconfirmed')");
      }
    } finally {
      trace.restore();
    }
    expect(await seed.db.select().from(tasks)).toEqual([]);
    expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
  }, 120_000);

  it("settles an unrelated confirmed provider send while real enrollment holds its exact guards", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", process.env.UNC_PUBLIC_URL);
    const f = await seedSlackReviewFixture(seed.db, { proposal: false });
    const owner = await sibling(f.task, 2);
    const member = await sibling(f.task, 3);
    await seed.db
      .insert(taskAttachments)
      .values([directedCitation(owner, member), directedCitation(member, owner)]);
    const receipt = await settledReceipt(member);
    const cleaner = await env.session("guarded live enrollment");
    const writer = await env.session("member blocker insert");
    const sender = await env.session("same-project confirmed send");
    const provider = barrier(),
      acknowledge = barrier();
    const fake = createFakeSlackClient({
      trackPostedMessages: true,
      authTest: {
        team_id: f.slack.integration.externalWorkspaceId,
        user_id: f.slack.integration.botUserId,
      },
      onPost: async () => {
        provider.release();
        await acknowledge.wait;
      },
    });
    setSlackRoutingClientFactory(() => fake);
    const sending = runSlackCoreJobPass(sender.db, createIntegrationOutboxDispatchJob(sender.db));
    const observeSend = Promise.allSettled([sending]);
    const guardsHeld = barrier(),
      enroll = barrier(),
      cleanup = barrier();
    const acquireGuards = retentionWitness.acquireTaskRetentionEnrollmentGuards;
    vi.spyOn(retentionWitness, "acquireTaskRetentionEnrollmentGuards").mockImplementation(
      async (tx, input) => {
        const acquired = await acquireGuards(tx, input);
        guardsHeld.release();
        await enroll.wait;
        return acquired;
      },
    );
    let fileCleanups = 0;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        await cleanup.wait;
        await beforeCleanup?.();
        fileCleanups++;
      },
    );
    let retaining: ReturnType<typeof runTaskDataRetention> | undefined;
    let mutation: ReturnType<typeof writer.query> | undefined;
    try {
      await Promise.race([
        provider.wait,
        sending.then(() => {
          throw new Error("dispatch missed provider");
        }),
      ]);
      await armForTest(seed.db, taskDataRetentionColumns, owner.taskId);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, owner.taskId);
      retaining = runTaskDataRetention(cleaner.db, claim, now);
      await waitForRetentionPause({ entered: guardsHeld }, retaining);
      mutation = writer.query(
        "UPDATE provider_event_receipts SET repair_due_at = $2 WHERE id = $1",
        [receipt, now],
      );
      void Promise.allSettled([mutation]);
      expect(await env.waitUntilBlocked(writer, { operation: mutation })).toContain(cleaner.pid);
      acknowledge.release();
      await sending;
      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      expect(
        await seed.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, f.task.taskId)),
      ).toMatchObject([
        { status: "sent", lastErrorCode: null, retryFirstFailedAt: null, reconcileDueAt: null },
      ]);
      expect(await seed.db.select().from(taskRetentionCleanupWitnesses)).toEqual([]);
      enroll.release();
      await mutation;
      cleanup.release();
      expect(await retaining).toEqual({ retryable: "provider_receipt_work_pending" });
      expect(fileCleanups).toBe(0);
    } finally {
      acknowledge.release();
      enroll.release();
      cleanup.release();
      await Promise.allSettled([observeSend, retaining, mutation]);
      setSlackRoutingClientFactory();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it("refuses a member reopen between cleanup steps and completes the cleanup", async () => {
    const { goal, child } = await acceptedGoalGroup();
    const state = await loadRetentionState(seed.db, child.taskId);
    const steps = steppedCleanup(async () => {
      await expect(
        runGuardedReopenCommand(seed.db, {
          taskId: child.taskId,
          terminalEventId: must(state.lastLifecycleEventId, "terminal event"),
          commandId: ulid(),
          ingress: "browser",
          actionOwner: { ownerKind: "task", ownerId: null },
          proposal: { type: "success_followup", toPhase: "execute" },
          followupOwner: {
            agentId: child.coordinator.id,
            executionGeneration: 0,
            branchName: "main",
          },
        }),
      ).rejects.toThrow("task retention cleanup is in progress");
    });
    expect((await runMember(goal)).outcome).toBeNull();
    expect(steps()).toBe(4);
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it.each(["pending-merge", "leased-outbox"] as const)(
    "defers %s until provider work settles",
    async (kind) => {
      const f = await accepted(await seedArchivedRetentionTask(seed.db));
      const id = await insertBlocker(kind, f);
      const cleanup = mockCleanup();
      const { claim, outcome } = await runMember(f);
      expect(outcome).toHaveProperty("retryable");
      expect(cleanup).not.toHaveBeenCalled();
      if (kind === "pending-merge")
        await seed.db
          .update(resultMemberMergeCommands)
          .set({ state: "abandoned" })
          .where(eq(resultMemberMergeCommands.id, id));
      else
        await seed.db
          .update(integrationOutbox)
          .set({ providerDispatchLeaseUntil: new Date(0), status: "sent" })
          .where(eq(integrationOutbox.id, id));
      expect(await runTaskDataRetention(seed.db, claim, now)).toBeNull();
      expect(await seed.db.select().from(tasks)).toEqual([]);
    },
  );

  it("rolls back every member's Result graph when final deletion fails", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2));
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    await seed.query(`CREATE FUNCTION refuse_retention_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'retention delete failpoint'; END $$;
      CREATE TRIGGER refuse_retention_delete BEFORE DELETE ON tasks FOR EACH STATEMENT EXECUTE FUNCTION refuse_retention_delete();`);
    mockCleanup();
    const { claim, outcome } = await runMember(a);
    expect(outcome).toHaveProperty("retryable");
    expect(await seed.db.select().from(tasks)).toHaveLength(2);
    expect(await seed.db.select().from(taskResults)).toHaveLength(2);
    expect(await seed.db.select().from(resultItems)).toHaveLength(1);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
    await seed.query("DROP TRIGGER refuse_retention_delete ON tasks");
    expect(await runTaskDataRetention(seed.db, claim, now)).toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
  });

  it("rechecks membership after upload cleanup and preserves the whole group on growth", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2));
    const outside = await accepted(await sibling(a, 3, 29));
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    let added = false;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, id, beforeCleanup) => {
        await beforeCleanup?.();
        if (id === b.taskId && !added) {
          added = true;
          await seed.db.insert(resultItems).values(edgeValues(outside, a, "related_result"));
        }
      },
    );
    expect((await runMember(a)).outcome).toEqual({ retryable: "retention_group_changed" });
    expect(await seed.db.select().from(tasks)).toHaveLength(3);
    expect(await seed.db.select().from(taskResults)).toHaveLength(3);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  it("lets a sibling recover an expired group claim without stale cleanup releasing its claims", async () => {
    const a = await accepted(await seedArchivedRetentionTask(seed.db)),
      b = await accepted(await sibling(a, 2));
    await seed.db.insert(resultItems).values(edgeValues(a, b, "task"));
    const entered = barrier(),
      release = barrier();
    let first = true;
    vi.spyOn(worktree, "deleteAllTaskUploads").mockImplementation(
      async (_db, _id, beforeCleanup) => {
        if (first) {
          first = false;
          entered.release();
          await release.wait;
        }
        await beforeCleanup?.();
      },
    );
    await armForTest(seed.db, taskDataRetentionColumns, a.taskId);
    const claimA = await claimRetention(seed.db, taskDataRetentionColumns, a.taskId);
    const old = await env.session("expired group runner"),
      recovered = await env.session("recovered group runner");
    const pending = runTaskDataRetention(old.db, claimA, now);
    try {
      await entered.wait;
      await seed.db
        .update(tasks)
        .set({ taskDataRetentionClaimUntil: shifted(-1) })
        .where(eq(tasks.id, a.taskId));
      await armForTest(seed.db, taskDataRetentionColumns, b.taskId);
      const claimB = await claimRetention(seed.db, taskDataRetentionColumns, b.taskId);
      expect(await runTaskDataRetention(recovered.db, claimB, now)).toBeNull();
    } finally {
      release.release();
      await pending;
    }
    expect(await pending).toBeNull();
    expect(await seed.db.select().from(tasks)).toEqual([]);
    expect(await seed.db.select().from(taskRetentionClaims)).toEqual([]);
  });

  async function waitForRetentionPause(
    pause: { entered: ReturnType<typeof barrier> },
    retaining: ReturnType<typeof runTaskDataRetention>,
  ) {
    await Promise.race([
      pause.entered.wait,
      retaining.then(() => {
        throw new Error("Retention finished before the requested transaction pause");
      }),
    ]);
  }

  async function aggregateFixture() {
    const task = await seedArchivedRetentionTask(seed.db);
    const slack = await seedSlackIntegration(seed.db, task);
    const source = await scaffoldTask(seed.db, {
      accountId: task.accountId,
      userId: task.userId,
      withWorker: false,
    });
    const documentId = ulid();
    // A reserved document and retired provider copy retain the real discovery
    // edges without requiring remote cleanup or a live Canvas permission grant.
    await seed.db.insert(documents).values({
      id: documentId,
      projectId: task.projectId,
      taskId: task.taskId,
      placement: "library",
      state: "reserved",
      seq: 1,
    });
    await seedProviderDocumentBinding(seed.db, {
      integration: slack.integration,
      projectId: task.projectId,
      projectIntegrationId: slack.binding.id,
      documentId,
      externalId: "F_RETIRED",
      binding: { state: "removed", origin: "imported", removedAt: now },
    });
    const link = {
      id: ulid(),
      accountId: task.accountId,
      sourceProjectId: source.projectId,
      targetProjectId: task.projectId,
    };
    await seed.db.insert(projectLinks).values(link);
    await seed.db.insert(taskHandoffs).values({
      id: ulid(),
      accountId: task.accountId,
      sourceProjectId: source.projectId,
      targetProjectId: task.projectId,
      sourceProjectIdentity: source.projectId,
      targetProjectIdentity: task.projectId,
      sourceTaskId: source.taskId,
      targetTaskId: task.taskId,
      sourceTaskIdentity: source.taskId,
      targetTaskIdentity: task.taskId,
      sourceCoordinatorAgentId: source.coordinator.id,
      principalUserId: task.userId,
      principalAdmission: { sourceTaskId: source.taskId, loopRevisionId: null },
      callerKey: ulid(),
      targetNumber: task.taskNumber,
      targetProjectSlug: task.projectSlug,
      targetTitle: task.taskTitle,
      queued: false,
      returnState: "exempted",
      noticeDueAt: null,
    });
    await armForTest(seed.db, taskDataRetentionColumns, task.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, task.taskId);
    vi.spyOn(worktree, "deleteAllTaskUploads").mockResolvedValue(undefined);
    return { task, slack, source, link, claim };
  }

  function pauseRootCheck(at: number) {
    const entered = barrier(),
      release = barrier();
    const failures: { code: string | undefined; elapsed: number }[] = [];
    let attempts = 0;
    const register = rootFinalization.registerRootFinalCheck;
    vi.spyOn(rootFinalization, "registerRootFinalCheck").mockImplementation((tx, check) => {
      register(tx, async (root) => {
        attempts += 1;
        if (attempts === at) {
          entered.release();
          await release.wait;
        }
        const started = performance.now();
        try {
          await check(root);
        } catch (error) {
          failures.push({
            code: describeDbError(error)?.code,
            elapsed: performance.now() - started,
          });
          throw error;
        }
      });
    });
    return { entered, release, failures, attempts: () => attempts };
  }

  function pauseAfterGroupLock(at: number) {
    const entered = barrier(),
      release = barrier();
    const lock = retentionGroup.lockTaskRetentionGroup;
    let calls = 0;
    vi.spyOn(retentionGroup, "lockTaskRetentionGroup").mockImplementation(async (...args) => {
      const members = await lock(...args);
      calls += 1;
      if (calls === at) {
        entered.release();
        await release.wait;
      }
      return members;
    });
    return { entered, release };
  }

  function pauseFinalPrefix() {
    const entered = barrier(),
      release = barrier();
    const prelock = handoffDeletion.prelockTaskHandoffDeletion;
    let paused = false;
    vi.spyOn(handoffDeletion, "prelockTaskHandoffDeletion").mockImplementation(async (...args) => {
      const prelocked = await prelock(...args);
      if (!paused) {
        paused = true;
        entered.release();
        await release.wait;
      }
      return prelocked;
    });
    return { entered, release };
  }

  function pauseBeforeDelete() {
    const entered = barrier(),
      release = barrier();
    const archive = analyticsArchive.archiveTaskAnalytics;
    let paused = false;
    vi.spyOn(analyticsArchive, "archiveTaskAnalytics").mockImplementation(async (...args) => {
      await archive(...args);
      if (!paused) {
        paused = true;
        const setting = await args[0].execute<{ value: string }>(
          sql`SELECT current_setting('statement_timeout') AS value`,
        );
        expect(setting.rows[0]?.value).toBe("5min");
        entered.release();
        await release.wait;
      }
    });
    return { entered, release };
  }

  it.each(["claim", "final"] as const)(
    "admits non-key aggregate writers, Slack lifecycle changes and handoff SHARE during a parked %s transaction",
    async (phase) => {
      const f = await aggregateFixture();
      const worker = await env.session(`parked ${phase}`),
        writer = await env.session("aggregate writers");
      await writer.query("SET lock_timeout='750ms'");
      const pause = phase === "claim" ? pauseAfterGroupLock(1) : pauseFinalPrefix();
      const retaining = runTaskDataRetention(worker.db, f.claim, now);
      const done = Promise.allSettled([retaining]);
      try {
        await waitForRetentionPause(pause, retaining);
        await writer.db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT id FROM projects WHERE id=${f.task.projectId} FOR NO KEY UPDATE`,
          );
          await tx
            .update(projects)
            .set({ nudgeOnMergeConflict: false })
            .where(eq(projects.id, f.task.projectId));
        });
        await writer.db
          .update(projects)
          .set({ taskDataRetentionDays: 29 })
          .where(eq(projects.id, f.task.projectId));
        await writer.db.transaction(async (tx) => {
          expect(await lockSlackAccountIntegration(tx, f.slack.integration.id)).not.toBeNull();
          await tx
            .update(accountIntegrations)
            .set({ updatedAt: new Date() })
            .where(eq(accountIntegrations.id, f.slack.integration.id));
          await tx
            .update(slackInstallationSecrets)
            .set({ healthCheckedAt: new Date() })
            .where(eq(slackInstallationSecrets.accountIntegrationId, f.slack.integration.id));
        });
        await writer.db.transaction(async (tx) => {
          expect(
            await lockSlackChannelRebindAuthority(tx, {
              accountId: f.task.accountId,
              projectId: f.task.projectId,
              bindingId: f.slack.binding.id,
              connectionKey: f.slack.integration.id,
            }),
          ).not.toBeNull();
          await tx
            .update(projectIntegrations)
            .set({ bindingRevision: f.slack.binding.bindingRevision + 1 })
            .where(eq(projectIntegrations.id, f.slack.binding.id));
        });
        const rotated = await writer.db.transaction(async (tx) => {
          await lockAccountNotDeleting(tx, f.task.accountId);
          return rotateSlackInstallationStorage(
            tx,
            {
              accountId: f.task.accountId,
              accountIntegrationId: f.slack.integration.id,
              lifecycleRevision: f.slack.integration.lifecycleRevision,
              accessRevision: f.slack.integration.accessRevision,
            },
            {
              botToken: "xoxb-rotated",
              signingSecret: "rotated",
              botUserId: "U_BOT",
              externalWorkspaceName: "Rotated",
              checkedAt: now,
            },
          );
        });
        expect(rotated?.lifecycleRevision).toBe(f.slack.integration.lifecycleRevision + 1);
        await expect(
          disconnectSlackInstallationStorage(
            writer.db,
            {
              accountId: f.task.accountId,
              accountIntegrationId: f.slack.integration.id,
              lifecycleRevision: must(rotated, "rotated installation").lifecycleRevision,
              accessRevision: must(rotated, "rotated installation").accessRevision,
            },
            now,
          ),
        ).resolves.toEqual({ accountIntegrationId: f.slack.integration.id, retryRequired: true });
        await writer.db.transaction(async (tx) => {
          const admitted = await lockHandoffAuthority(tx, {
            accountId: f.task.accountId,
            sourceProjectId: f.source.projectId,
            sourceTaskId: f.source.taskId,
            targetProjectId: f.task.projectId,
          });
          expect(admitted.principalUserId).toBe(f.task.userId);
        });
        expect(await settleState(retaining)).toBe("pending");
      } finally {
        pause.release.release();
        await done;
      }
      expect(await retaining).toBeNull();
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.task.taskId))).toEqual([]);
    },
  );

  it("keeps project-link withdrawal waiting while the task-deletion prefix permits handoff admission", async () => {
    const f = await aggregateFixture();
    const worker = await env.session("link retention"),
      unlinker = await env.session("link withdrawal");
    const pause = pauseFinalPrefix();
    const retaining = runTaskDataRetention(worker.db, f.claim, now);
    const retained = Promise.allSettled([retaining]);
    let removing: Promise<object[]> | undefined;
    let removed: Promise<PromiseSettledResult<object[]>[]> | undefined;
    try {
      await waitForRetentionPause(pause, retaining);
      removing = unlinker.query("DELETE FROM project_links WHERE id=$1 RETURNING id", [f.link.id]);
      removed = Promise.allSettled([removing]);
      expect(await env.waitUntilBlocked(unlinker, { operation: removing })).toContain(worker.pid);
      expect(await settleState(removing)).toBe("pending");
      pause.release.release();
      expect(await retaining).toBeNull();
      expect(await removing).toEqual([{ id: f.link.id }]);
    } finally {
      pause.release.release();
      await retained;
      if (removed) await removed;
    }
  });

  it.each(["installation revision"] as const)(
    "rolls back the final group delete and retries after a committed %s change",
    async () => {
      const f = await aggregateFixture();
      const worker = await env.session("authority-changing retention"),
        writer = await env.session("external authority change");
      const pause = pauseBeforeDelete();
      const checks = pauseRootCheck(Number.POSITIVE_INFINITY);
      const trace = instrumentPostgresPool(worker.db.$client);
      trace.start();
      const retaining = runTaskDataRetention(worker.db, f.claim, now);
      const done = Promise.allSettled([retaining]);
      try {
        await waitForRetentionPause(pause, retaining);
        await writer.db
          .update(accountIntegrations)
          .set({ lifecycleRevision: f.slack.integration.lifecycleRevision + 1 })
          .where(eq(accountIntegrations.id, f.slack.integration.id));
        pause.release.release();
        expect(await retaining).toBeNull();
        expect(checks.failures.map((failure) => failure.code)).toContain("55P03");
        const deletes = trace.queries.filter((query) =>
          query.sql.startsWith('delete from "tasks"'),
        );
        expect(deletes.length).toBe(2);
        expect(
          trace.queries.filter((query) => query.sql.includes("'statement_timeout', '300000'"))
            .length,
        ).toBeGreaterThanOrEqual(2);
        expect(trace.queries.some((query) => query.kind === "rollback")).toBe(true);
        expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.task.taskId))).toEqual([]);
        expect(
          await seed.db
            .select()
            .from(taskCardChanges)
            .where(
              and(eq(taskCardChanges.taskId, f.task.taskId), eq(taskCardChanges.kind, "delete")),
            ),
        ).toHaveLength(1);
      } finally {
        pause.release.release();
        await done;
        trace.restore();
      }
    },
  );

  it("bounds a real final-phase aggregate wait with 55P03, rolls back and retries the complete final transaction", async () => {
    const f = await aggregateFixture();
    const worker = await env.session("aggregate timeout retention"),
      writer = await env.session("aggregate row holder");
    const pause = pauseRootCheck(1);
    const trace = instrumentPostgresPool(worker.db.$client);
    trace.start();
    const retaining = runTaskDataRetention(worker.db, f.claim, now);
    const done = Promise.allSettled([retaining]);
    try {
      await waitForRetentionPause(pause, retaining);
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM accounts WHERE id=$1 FOR NO KEY UPDATE", [
        f.task.accountId,
      ]);
      pause.release.release();
      expect(await env.waitUntilBlocked(worker, { operation: retaining })).toContain(writer.pid);
      await waitFor(() => pause.failures.length > 0, { timeout: 2500 });
      expect(pause.failures[0]?.code).toBe("55P03");
      expect(pause.failures[0]?.elapsed).toBeLessThan(2500);
      // The first DELETE is uncommitted/rolled back while the external owner is held.
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.task.taskId))).toHaveLength(1);
      await writer.query("COMMIT");
      expect(await retaining).toBeNull();
      expect(
        trace.queries.filter((query) => query.sql.startsWith('delete from "tasks"')),
      ).toHaveLength(2);
      expect(
        trace.queries.filter((query) => query.sql.includes("'statement_timeout', '300000'")),
      ).toHaveLength(2);
      expect(trace.queries.filter((query) => query.kind === "rollback")).toHaveLength(1);
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.task.taskId))).toEqual([]);
    } finally {
      pause.release.release();
      await writer.query("ROLLBACK");
      await done;
      trace.restore();
    }
  });

  it("lets another task stamp the same project's card counter while final deletion is parked before its tail", async () => {
    const f = await aggregateFixture();
    const surviving = await sibling(f.task, 2, 0, "running");
    const worker = await env.session("card-compatible retention"),
      writer = await env.session("surviving card writer");
    await writer.query("SET lock_timeout='750ms'");
    const before = must(
      (await seed.db.select().from(tasks).where(eq(tasks.id, surviving.taskId)))[0],
      "surviving task",
    ).cardChangeSeq;
    const pause = pauseBeforeDelete();
    const retaining = runTaskDataRetention(worker.db, f.claim, now);
    const done = Promise.allSettled([retaining]);
    try {
      await waitForRetentionPause(pause, retaining);
      const cursor = await writer.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id=${surviving.taskId} FOR NO KEY UPDATE`);
        return registerTaskCardUpsert(tx, {
          projectId: f.task.projectId,
          taskId: surviving.taskId,
        });
      });
      expect(
        (await seed.db.select().from(tasks).where(eq(tasks.id, surviving.taskId)))[0]
          ?.cardChangeSeq,
      ).toBe(cursor.value);
      expect(cursor.value).toBeGreaterThan(before ?? 0);
      expect(await settleState(retaining)).toBe("pending");
      pause.release.release();
      expect(await retaining).toBeNull();
      const journal = await seed.db
        .select()
        .from(taskCardChanges)
        .where(eq(taskCardChanges.projectId, f.task.projectId));
      const stamped = must(
        journal.find(
          (entry) =>
            entry.taskId === surviving.taskId &&
            entry.kind === "upsert" &&
            entry.cardChangeSeq === cursor.value,
        ),
        "surviving stamp",
      );
      const deleted = must(
        journal.find((entry) => entry.taskId === f.task.taskId && entry.kind === "delete"),
        "retention delete stamp",
      );
      expect(deleted.cardChangeSeq).toBeGreaterThan(stamped.cardChangeSeq);
      expect((await worker.query("SHOW statement_timeout"))[0]?.statement_timeout).toBe("0");
    } finally {
      pause.release.release();
      await done;
    }
  });

  it("lets a project writer queue on a parked group member without a project lock cycle", async () => {
    const f = await aggregateFixture();
    const worker = await env.session("parked group retention"),
      writer = await env.session("project then member writer");
    const before = await deadlockCount(env, [worker, writer]);
    const pause = pauseAfterGroupLock(1);
    const retaining = runTaskDataRetention(worker.db, f.claim, now);
    const done = Promise.allSettled([retaining]);
    let writing: Promise<object[]> | undefined;
    try {
      await waitForRetentionPause(pause, retaining);
      await writer.query("BEGIN");
      await writer.query("SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE", [
        f.task.projectId,
      ]);
      writing = writer.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.task.taskId]);
      expect(await env.waitUntilBlocked(writer, { operation: writing })).toContain(worker.pid);
      pause.release.release();
      await writing;
      await writer.query("COMMIT");
      expect(await retaining).toBeNull();
    } finally {
      pause.release.release();
      await writing?.catch(() => null);
      await writer.query("ROLLBACK");
      await done;
    }
    expect(await deadlockCount(env, [worker, writer])).toBe(before);
    expect(await seed.db.select().from(tasks).where(eq(tasks.id, f.task.taskId))).toEqual([]);
  });

  it.each(["card stamp", "due work"] as const)(
    "lets a child writer finish its %s rewrite while retention waits on the child after the goal",
    async (kind) => {
      const goal = await archivedGoal();
      const child = await goalChild(goal, 2);
      // Unarmed deadlines make the due-work flush rewrite the child.
      await seed.db
        .update(tasks)
        .set({ reviewNotifyDueAt: null, conditionCheckDueAt: null })
        .where(eq(tasks.id, child.taskId));
      mockCleanup();
      await armForTest(seed.db, taskDataRetentionColumns, goal.taskId, now);
      const claim = await claimRetention(seed.db, taskDataRetentionColumns, goal.taskId, now);
      const worker = await env.session("goal group retention"),
        writer = await env.session("child writer");
      const before = await deadlockCount(env, [worker, writer]);
      const wrote = barrier(),
        resume = barrier();
      // The second write to the child rechecks goal_task_id with KEY SHARE on the goal.
      const writing = writer.db.transaction(async (tx) => {
        await tx.execute(
          sql`UPDATE tasks SET updated_at = date_trunc('milliseconds', now()) WHERE id = ${child.taskId}`,
        );
        wrote.release();
        await resume.wait;
        if (kind === "card stamp")
          registerTaskCardUpsert(
            tx,
            { projectId: child.projectId, taskId: child.taskId },
            { armDueWork: false },
          );
        else await armTaskDueWork(tx, child.taskId);
      });
      const written = Promise.allSettled([writing]);
      let retaining: ReturnType<typeof runTaskDataRetention> | undefined;
      try {
        await wrote.wait;
        retaining = runTaskDataRetention(worker.db, claim, now);
        expect(await env.waitUntilBlocked(worker, { operation: retaining })).toContain(writer.pid);
        resume.release();
        await writing;
        expect(await retaining).toBeNull();
      } finally {
        resume.release();
        await written;
        await retaining?.catch(() => null);
      }
      expect(await deadlockCount(env, [worker, writer])).toBe(before);
      expect(await seed.db.select().from(tasks)).toEqual([]);
    },
  );

  it.each(["due work", "card stamp"] as const)(
    "%s locks an unheld goal before its child",
    async (kind) => {
      const child = await seedArchivedRetentionTask(seed.db);
      const goal = await sibling(child, 2, 30, "completed", "ffffffff-0000-4000-8000-000000000001");
      await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
      await seed.db
        .update(tasks)
        .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
        .where(eq(tasks.id, child.taskId));
      expect(goal.taskId > child.taskId).toBe(true);
      const holder = await env.session("goal holder"),
        actor = await env.session(`${kind} writer`),
        probe = await env.session("child probe");
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.taskId]);
      const running = actor.db.transaction(async (tx) => {
        for (const taskId of [child.taskId, goal.taskId])
          if (kind === "due work") await armTaskDueWork(tx, taskId);
          else
            registerTaskCardUpsert(
              tx,
              { projectId: child.projectId, taskId },
              { armDueWork: false },
            );
      });
      const settled = Promise.allSettled([running]);
      try {
        expect(await env.waitUntilBlocked(actor, { operation: running })).toContain(holder.pid);
        await probe.query("BEGIN");
        expect(
          await nowaitProbe(probe, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
            child.taskId,
          ]),
        ).toBe("acquired");
      } finally {
        await probe.query("ROLLBACK");
        await holder.query("COMMIT");
        await settled;
      }
      await running;
    },
  );

  it("evaluates a retention policy committed between its project read and its member locks", async () => {
    const s = await seedArchivedRetentionTask(seed.db);
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const worker = await env.session("policy-reading retention"),
      editor = await env.session("retention policy editor");
    const entered = barrier(),
      release = barrier();
    const discover = retentionGroup.discoverTaskRetentionGroup;
    let paused = false;
    vi.spyOn(retentionGroup, "discoverTaskRetentionGroup").mockImplementation(async (...args) => {
      if (!paused) {
        paused = true;
        entered.release();
        await release.wait;
      }
      return discover(...args);
    });
    const retaining = runTaskDataRetention(worker.db, claim, now);
    const done = Promise.allSettled([retaining]);
    try {
      await entered.wait;
      await editor.db.transaction(async (tx) => {
        await tx
          .update(projects)
          .set({ taskDataRetentionDays: 60 })
          .where(eq(projects.id, s.projectId));
        await armProjectRetentionPolicyChange(tx, s.projectId, {
          taskData: true,
          conversation: false,
        });
      });
      release.release();
      expect(await retaining).toEqual(shifted(30 * DAY_MS));
    } finally {
      release.release();
      await done;
    }
    expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toHaveLength(1);
  });

  it("queues a retention-policy change behind a parked final deletion", async () => {
    const s = await seedArchivedRetentionTask(seed.db);
    mockCleanup();
    await armForTest(seed.db, taskDataRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, s.taskId);
    const worker = await env.session("parked final retention"),
      editor = await env.session("retention policy editor");
    const before = await deadlockCount(env, [worker, editor]);
    const pause = pauseBeforeDelete();
    const retaining = runTaskDataRetention(worker.db, claim, now);
    const done = Promise.allSettled([retaining]);
    let editing: Promise<void> | undefined;
    try {
      await waitForRetentionPause(pause, retaining);
      editing = editor.db.transaction(async (tx) => {
        await tx
          .update(projects)
          .set({ taskDataRetentionDays: null })
          .where(eq(projects.id, s.projectId));
        await armProjectRetentionPolicyChange(tx, s.projectId, {
          taskData: true,
          conversation: false,
        });
      });
      expect(await env.waitUntilBlocked(editor, { operation: editing })).toContain(worker.pid);
      pause.release.release();
      expect(await retaining).toBeNull();
      await editing;
    } finally {
      pause.release.release();
      await done;
      await editing?.catch(() => null);
    }
    expect(await deadlockCount(env, [worker, editor])).toBe(before);
    expect(await seed.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual([]);
  });

  it("fences an orphaned task document sweep at the project before its document locks", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const documentId = ulid();
    await seed.db.insert(documents).values({
      id: documentId,
      projectId: s.projectId,
      placement: "task",
      taskId: null,
      sourceTaskId: null,
      sourceTaskNumber: s.taskNumber,
      sourceTaskTitle: "Expired source",
      seq: 1,
      currentRevisionId: `${documentId}-revision`,
      kind: "general",
      title: "Orphan",
      body: "Orphan",
      version: 1,
    });
    await seed.db.insert(documentRevisions).values({
      id: `${documentId}-revision`,
      projectId: s.projectId,
      documentId,
      version: 1,
      canonicalMarkdown: "Orphan",
      contentHash: "orphan",
      title: "Orphan",
      kind: "general",
      rationale: "Orphan fixture",
      sourceKind: "backfill",
    });
    const deleter = await env.session("project deletion holder"),
      sweeper = await env.session("orphan document sweep");
    const before = await deadlockCount(env, [deleter, sweeper]);
    await deleter.query("BEGIN");
    let sweeping: Promise<number> | undefined;
    try {
      await deleter.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [s.projectId]);
      sweeping = sweepReleasedDocuments(sweeper.db);
      void Promise.allSettled([sweeping]);
      expect(await env.waitUntilBlocked(sweeper, { operation: sweeping })).toContain(deleter.pid);
      // Project deletion reaches its document deletes without waiting on the sweep.
      await deleter.query("DELETE FROM documents WHERE id=$1", [documentId]);
      await deleter.query("COMMIT");
      expect(await sweeping).toBe(0);
    } finally {
      await deleter.query("ROLLBACK");
      await sweeping?.catch(() => null);
    }
    expect(await deadlockCount(env, [deleter, sweeper])).toBe(before);
  });

  it("closes a parked goal child without a project lock after the goal", async () => {
    const s = await seedParkedRetentionTask(seed.db);
    const goal = await sibling(s, 2, 0, "running");
    await seed.db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    await seed.db
      .update(tasks)
      .set({ goalTaskId: goal.taskId, parentTaskId: goal.taskId })
      .where(eq(tasks.id, s.taskId));
    await armForTest(seed.db, conversationRetentionColumns, s.taskId);
    const claim = await claimRetention(seed.db, conversationRetentionColumns, s.taskId);
    const holder = await env.session("project then goal writer"),
      worker = await env.session("conversation retention");
    const before = await deadlockCount(env, [holder, worker]);
    await holder.query("BEGIN");
    let retaining: ReturnType<typeof runConversationRetention> | undefined;
    try {
      await holder.query("SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE", [s.projectId]);
      retaining = runConversationRetention(worker.db, claim, now);
      void Promise.allSettled([retaining]);
      // Whether or not retention queued behind the project, the writer now takes the goal.
      await env.waitUntilBlocked(worker, { operation: retaining }).catch(() => null);
      await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [goal.taskId]);
      await holder.query("COMMIT");
      expect(await retaining).toBeNull();
    } finally {
      await holder.query("ROLLBACK");
      await retaining?.catch(() => null);
    }
    expect(await deadlockCount(env, [holder, worker])).toBe(before);
    expect((await loadRetentionState(seed.db, s.taskId)).phase).toBe("closed");
  });

  it("concurrent memory-call prunes skip each other's rows instead of waiting", async () => {
    const s = await scaffoldTask(seed.db, { withWorker: false });
    await seed.query("UPDATE projects SET task_data_retention_days = 30 WHERE id = $1", [
      s.projectId,
    ]);
    const batch = analyticsArchive.MEMORY_CALL_PRUNE_BATCH;
    const cutoff = shifted(-analyticsArchive.MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
    // More expired rows than one batch, plus in-window rows down to the exact cutoff.
    await seed.query(
      `INSERT INTO memory_calls (event_id, project_id, task_id, tool, created_at)
       SELECT 'expired-' || g, $1, $2, 'get_memory', $3::timestamptz - g * interval '1 second'
       FROM generate_series(1, $4::int) g
       UNION ALL
       SELECT 'kept-' || g, $1, $2, 'get_memory', $3::timestamptz + g * interval '1 second'
       FROM generate_series(0, 99) g`,
      [s.projectId, s.taskId, cutoff.toISOString(), batch + 2_000],
    );
    const remaining = async () =>
      (
        await env.readCommitted<{ expired: string; kept: string }>(
          `SELECT count(*) FILTER (WHERE event_id LIKE 'expired-%') AS expired,
                  count(*) FILTER (WHERE event_id LIKE 'kept-%') AS kept
           FROM memory_calls WHERE project_id = $1`,
          [s.projectId],
        )
      )[0];

    const first = await env.session("prune holder"),
      second = await env.session("prune skipper");
    // A wait on the holder's rows fails the test instead of hanging it.
    await second.query("SET lock_timeout = '5s'");
    const held = barrier(),
      release = barrier();
    const holding = first.db.transaction(async (tx) => {
      await analyticsArchive.pruneMemoryCalls(tx, now);
      held.release();
      await release.wait;
    });
    const holdingSettled = Promise.allSettled([holding]);
    try {
      await held.wait;
      await second.db.transaction((tx) => analyticsArchive.pruneMemoryCalls(tx, now));
      await env.assertNotBlocked(second);
      // The holder's uncommitted batch is still visible; the skipper deleted the rest.
      expect(await remaining()).toEqual({ expired: String(batch), kept: "100" });
    } finally {
      release.release();
    }
    expect(await holdingSettled).toMatchObject([{ status: "fulfilled" }]);
    expect(await remaining()).toEqual({ expired: "0", kept: "100" });
  });

  it("prunes one project's row of an event and keeps its sibling in another project", async () => {
    const a = await scaffoldTask(seed.db, { withWorker: false });
    const b = await scaffoldTask(seed.db, { withWorker: false });
    await seed.query("UPDATE projects SET task_data_retention_days = 30 WHERE id = $1", [
      a.projectId,
    ]);
    await seed.query("UPDATE projects SET task_data_retention_days = 365 WHERE id = $1", [
      b.projectId,
    ]);
    const expired = shifted(-analyticsArchive.MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS - 1);
    await seed.query(
      `INSERT INTO memory_calls (event_id, project_id, task_id, tool, result_seqs, created_at)
       VALUES ('shared-event', $1, $3, 'memory_search', '{1}', $4),
              ('shared-event', $2, $3, 'memory_search', '{2}', $4)`,
      [a.projectId, b.projectId, a.taskId, expired.toISOString()],
    );
    await seed.db.transaction((tx) => analyticsArchive.pruneMemoryCalls(tx, now));
    expect(
      await env.readCommitted("SELECT event_id, project_id FROM memory_calls ORDER BY project_id"),
    ).toEqual([{ event_id: "shared-event", project_id: b.projectId }]);
  });

  it("a retention run in one project prunes a task-less linked project's expired calls", async () => {
    const a = await seedArchivedRetentionTask(seed.db);
    const b = await scaffoldTask(seed.db, {
      accountId: a.accountId,
      userId: a.userId,
      withWorker: false,
    });
    await seed.query("UPDATE projects SET task_data_retention_days = 30 WHERE id IN ($1, $2)", [
      a.projectId,
      b.projectId,
    ]);
    // B runs no task retention of its own: its only task is gone.
    await seed.query("DELETE FROM tasks WHERE project_id = $1", [b.projectId]);
    const cutoff = shifted(-analyticsArchive.MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
    await seed.query(
      `INSERT INTO memory_calls (event_id, project_id, task_id, tool, memory_seq, created_at)
       VALUES ('b-expired', $1, $2, 'get_memory', 1, $3), ('b-kept', $1, $2, 'get_memory', 1, $4)`,
      [b.projectId, a.taskId, new Date(cutoff.getTime() - 1).toISOString(), cutoff.toISOString()],
    );
    await armForTest(seed.db, taskDataRetentionColumns, a.taskId);
    const claim = await claimRetention(seed.db, taskDataRetentionColumns, a.taskId);
    expect(await runTaskDataRetention(seed.db, claim, now)).toBeNull();
    expect(await env.readCommitted("SELECT event_id FROM memory_calls")).toEqual([
      { event_id: "b-kept" },
    ]);
  });

  it("bounds the prune's memory_calls reads by project count, not stored volume", async () => {
    const a = await scaffoldTask(seed.db, { withWorker: false });
    const b = await scaffoldTask(seed.db, { withWorker: false });
    await seed.query("UPDATE projects SET task_data_retention_days = 30 WHERE id IN ($1, $2)", [
      a.projectId,
      b.projectId,
    ]);
    const cutoff = shifted(-analyticsArchive.MEMORY_CALL_RETENTION_FACTOR * 30 * DAY_MS);
    const volume = 20_000;
    let seeded = 0;
    const grow = async (total: number) => {
      // Unrelated in-window calls, split across both projects.
      await seed.query(
        `INSERT INTO memory_calls (event_id, project_id, task_id, tool, memory_seq, created_at)
         SELECT 'fresh-' || g, CASE WHEN g % 2 = 0 THEN $1 ELSE $2 END, $3, 'get_memory', g % 50,
           $4::timestamptz + g * interval '1 second'
         FROM generate_series($5::int, $6::int) g`,
        [a.projectId, b.projectId, a.taskId, cutoff.toISOString(), seeded + 1, total],
      );
      seeded = total;
      await seed.query("ANALYZE memory_calls");
    };
    const query = new PgDialect().sqlToQuery(analyticsArchive.memoryCallPruneSql(now));
    const [{ projects: retentionProjects } = { projects: "0" }] = await env.readCommitted<{
      projects: string;
    }>("SELECT count(*) AS projects FROM projects WHERE task_data_retention_days IS NOT NULL");
    // EXPLAIN ANALYZE executes the DELETE, so each probe runs in a rolled-back transaction.
    const prober = await env.session("prune plan probe");
    const probe = async (expiredRow: boolean) => {
      await prober.query("BEGIN");
      try {
        if (expiredRow)
          await prober.query(
            `INSERT INTO memory_calls (event_id, project_id, task_id, tool, created_at)
             VALUES ('expired-one', $1, $2, 'get_memory', $3)`,
            [a.projectId, a.taskId, new Date(cutoff.getTime() - 1).toISOString()],
          );
        const count = async () =>
          Number(
            (await prober.query<{ n: string }>("SELECT count(*) AS n FROM memory_calls"))[0]?.n,
          );
        const before = await count();
        const [explained] = await prober.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`,
          query.params as QueryParam[],
        );
        const nodes = planNodes(must(explained?.["QUERY PLAN"][0], "plan").Plan);
        expect(before - (await count())).toBe(expiredRow ? 1 : 0);
        const calls = nodes.filter(
          (n) => n["Relation Name"] === "memory_calls" && n["Node Type"] !== "ModifyTable",
        );
        // The per-project range reads the created_at index (plain or bitmap); the
        // DELETE fetches its batch by ctid.
        const kinds = new Set(calls.map((n) => n["Node Type"]));
        expect(kinds.has("Tid Scan")).toBe(true);
        expect(
          [...kinds].filter(
            (k) => !["Tid Scan", "Index Scan", "Bitmap Heap Scan"].includes(k ?? ""),
          ),
        ).toEqual([]);
        const indexes = nodes.flatMap((n) =>
          n["Index Name"]?.startsWith("memory_calls") ? [n["Index Name"]] : [],
        );
        expect(new Set(indexes)).toEqual(new Set(["memory_calls_project_created_idx"]));
        expect(nodes.some((n) => n["Node Type"]?.startsWith("Hash"))).toBe(false);
        return calls.reduce(
          (sum, n) => sum + (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0),
          0,
        );
      } finally {
        await prober.query("ROLLBACK");
      }
    };
    await grow(volume);
    const small = { none: await probe(false), one: await probe(true) };
    await grow(volume * 4);
    const large = { none: await probe(false), one: await probe(true) };
    expect(small.one).toBeGreaterThan(0);
    const bound = Number(retentionProjects);
    expect(large.none - small.none).toBeLessThanOrEqual(bound);
    expect(large.one - small.one).toBeLessThanOrEqual(bound);
  });
});
