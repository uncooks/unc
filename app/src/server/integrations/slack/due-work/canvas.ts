import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import type { AppDb } from "@/server/db/client";
import { documentSyncDrains } from "@/server/db/schema";
import {
  claimDueRows,
  defineDueClaim,
  completeDueRow,
  releaseDueRow,
  registerDueWorkJob,
  executeDueWorkItem,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import {
  claimCanvasImportRequests,
  claimCanvasImportRequestsSql,
  canvasImportCandidatesSql,
  runClaimedCanvasImport,
  releaseUnstartedCanvasImport,
  type CanvasImportRequestRow,
  type CanvasImportDeps,
} from "../canvas-import";
import {
  claimCanvasBindingWork,
  canvasBindingWorkCandidatesQuery,
  leaseCanvasBindingWorkCandidateQuery,
  runClaimedCanvasBindingWork,
  type CanvasMirrorDeps,
} from "../canvas-mirror";
import { drainClaimedCanvasSyncRequests } from "../canvas-sync-drain";
import {
  claimEditableCanvasPulls,
  editableCanvasPullCandidatesQuery,
  leaseEditableCanvasPullCandidatesQuery,
  executeClaimedCanvasPull,
  releaseUnstartedCanvasPull,
  type ClaimedCanvasPull,
  type CanvasPullDeps,
} from "../canvas-round-trip-service";
import {
  releaseBindingWork,
  type BindingWorkRow,
} from "@/server/integrations/provider-sync-storage";
import { canvasLeaseAttempt, CANVAS_JOB_LEASE_MS } from "./canvas-lease";

export const canvasSyncDrainColumns = {
  table: documentSyncDrains,
  idColumn: documentSyncDrains.documentId,
  dueColumn: documentSyncDrains.dueAt,
  retryAttemptsColumn: documentSyncDrains.retryAttempts,
  retryNotBeforeColumn: documentSyncDrains.retryNotBefore,
  retryLastErrorColumn: documentSyncDrains.retryLastError,
  retryFirstFailedAtColumn: documentSyncDrains.retryFirstFailedAt,
  retryGaveUpAtColumn: documentSyncDrains.retryGaveUpAt,
  claimTokenColumn: documentSyncDrains.claimToken,
  rowLock: "update" as const,
  claimUntilColumn: documentSyncDrains.claimUntil,
};

async function settledByHandler(): Promise<void> {
  /* Custom Canvas handlers settle their existing lease, dirty state and failure policy. */
}

export function canvasImportJob(
  db: AppDb,
  deps: CanvasImportDeps = {},
): DueWorkJob<CanvasImportRequestRow> {
  return {
    planCases: () => [
      {
        key: "slack-canvas-import:claim",
        selectiveOn: ["state", "next_attempt_at"],
        build: () => claimCanvasImportRequestsSql({ limit: 4, now: new Date() }),
      },
      {
        key: "slack-canvas-import:candidate",
        selectiveOn: ["state", "next_attempt_at"],
        build: () => canvasImportCandidatesSql({ limit: 1, now: new Date() }, false),
      },
    ],
    name: "slack-canvas-import",
    pollMs: 1000,
    concurrency: 20,
    claim: claimCanvasImportRequests,
    release: (row) => [(tx) => releaseUnstartedCanvasImport(tx, row)],
    run: async (row) => {
      await runClaimedCanvasImport(db, row, deps);
      return { next: null };
    },
    complete: settledByHandler,
  };
}

export function canvasBindingWorkJob(
  db: AppDb,
  deps: CanvasMirrorDeps = {},
): DueWorkJob<BindingWorkRow> {
  return {
    planCases: () => [
      {
        key: "slack-canvas-binding-work:claim",
        selectiveOn: ["next_attempt_at", "written_at", "dirty_since"],
        build: (db) => canvasBindingWorkCandidatesQuery(db, new Date(), [], []).getSQL(),
      },
      {
        key: "slack-canvas-binding-work:candidate",
        selectiveOn: ["next_attempt_at", "written_at", "dirty_since"],
        build: (db) => canvasBindingWorkCandidatesQuery(db, new Date(), [], [], false).getSQL(),
      },
      {
        key: "slack-canvas-binding-work:work-exclusion",
        selectiveOn: ["next_attempt_at", "written_at", "dirty_since"],
        build: (db) =>
          canvasBindingWorkCandidatesQuery(
            db,
            new Date(),
            ["00000000-0000-4000-8000-000000000001"],
            [],
          ).getSQL(),
      },
      {
        key: "slack-canvas-binding-work:document-exclusion",
        selectiveOn: ["next_attempt_at", "written_at", "dirty_since"],
        build: (db) => canvasBindingWorkCandidatesQuery(db, new Date(), [], ["plan-doc"]).getSQL(),
      },
      {
        key: "slack-canvas-binding-work:both-exclusions",
        selectiveOn: ["next_attempt_at", "written_at", "dirty_since"],
        build: (db) =>
          canvasBindingWorkCandidatesQuery(
            db,
            new Date(),
            ["00000000-0000-4000-8000-000000000001"],
            ["plan-doc"],
          ).getSQL(),
      },
      {
        key: "slack-canvas-binding-work:lease-recheck",
        selectiveOn: ["id"],
        build: (db) =>
          leaseCanvasBindingWorkCandidateQuery(db, "00000000-0000-4000-8000-000000000001").getSQL(),
      },
    ],
    name: "slack-canvas-binding-work",
    pollMs: 1000,
    concurrency: 5,
    claim: claimCanvasBindingWork,
    release: (row) => [
      async (tx) => {
        if (!row.leaseToken) return;
        await releaseBindingWork(
          tx,
          { workId: row.id, token: row.leaseToken },
          {
            preserveFailure: true,
            nextAttemptAt: await dueWorkTime(tx),
          },
        );
        wakeDueWorkJobs(["slack-canvas-binding-work"]);
      },
    ],
    run: async (row) => {
      await runClaimedCanvasBindingWork(db, row, deps);
      return { next: null };
    },
    complete: settledByHandler,
  };
}

export function canvasSyncDrainJob(db: AppDb): DueWorkJob<typeof documentSyncDrains.$inferSelect> {
  const claim = defineDueClaim({ ...canvasSyncDrainColumns, name: "slack-canvas-sync-drain" });
  return {
    planCases: () => claim.planCases(),
    name: "slack-canvas-sync-drain",
    pollMs: 1000,
    concurrency: 20,
    claim: (database, options, signal) =>
      claimDueRows(database, claim, { ...options, signal, leaseMs: CANVAS_JOB_LEASE_MS }),
    release: (row) => releaseDueRow(canvasSyncDrainColumns, row.documentId, row.claimToken),
    run: async (row) => {
      await canvasLeaseAttempt(db, canvasSyncDrainColumns, row.documentId, row.claimToken ?? "")();
      await drainClaimedCanvasSyncRequests(db, row.documentId, row.claimToken ?? "");
      return { next: null };
    },
    complete: async (row, outcome) => {
      await completeDueRow(db, {
        ...canvasSyncDrainColumns,
        id: row.documentId,
        token: row.claimToken ?? "",
        outcome,
      });
    },
  };
}

export function canvasPullJob(db: AppDb, deps: CanvasPullDeps = {}): DueWorkJob<ClaimedCanvasPull> {
  return {
    planCases: () => [
      {
        key: "slack-canvas-pull:claim",
        selectiveOn: ["next_pull_at", "pull_lease_expires_at"],
        build: (db) => editableCanvasPullCandidatesQuery(db, new Date(), 4).getSQL(),
      },
      {
        key: "slack-canvas-pull:candidate",
        selectiveOn: ["next_pull_at", "pull_lease_expires_at"],
        build: (db) => editableCanvasPullCandidatesQuery(db, new Date(), 1, false).getSQL(),
      },
      {
        key: "slack-canvas-pull:lease-recheck",
        selectiveOn: ["id"],
        build: (db) =>
          leaseEditableCanvasPullCandidatesQuery(
            db,
            ["00000000-0000-4000-8000-000000000001"],
            new Date(),
            "plan-token",
          ).getSQL(),
      },
    ],
    name: "slack-canvas-pull",
    pollMs: 1000,
    concurrency: 20,
    claim: claimEditableCanvasPulls,
    release: (row) => [(tx) => releaseUnstartedCanvasPull(tx, row)],
    run: async (row) => {
      await executeClaimedCanvasPull(
        db,
        {
          projectId: row.document.projectId,
          documentId: row.document.id,
          actor: { kind: "system" },
        },
        deps,
        row.binding.pullLeaseToken ?? "",
        row.claimedAt ?? new Date(),
        row,
      );
      return { next: null };
    },
    complete: settledByHandler,
  };
}

export function registerCanvasJobs(db: AppDb, register = registerDueWorkJob): () => void {
  const unregister = [
    register(canvasImportJob(db)),
    register(canvasSyncDrainJob(db)),
    register(canvasBindingWorkJob(db)),
    register(canvasPullJob(db)),
  ];
  return () => {
    for (const stop of unregister) stop();
  };
}

/** The e2e fixture endpoint advances the same bounded claims used by the registered lanes. */
export async function runCanvasDueWorkOnce(
  db: AppDb,
  deps: CanvasMirrorDeps = {},
): Promise<{ processed: number }> {
  if (!e2eFixturesEnabled() || process.env.UNC_SLACK_FAKE !== "1")
    throw new Error("Canvas fixture lane driver requires the Slack e2e fake");
  await runFixtureLane(db, canvasImportJob(db, deps), 20);
  await runFixtureLane(db, canvasSyncDrainJob(db), 100);
  return { processed: await runFixtureLane(db, canvasBindingWorkJob(db, deps), 20, deps.now?.()) };
}
async function runFixtureLane<T>(
  db: AppDb,
  job: DueWorkJob<T>,
  limit: number,
  now?: Date,
): Promise<number> {
  const rows = await job.claim(db, { limit, now });
  for (const row of rows) {
    await executeDueWorkItem(job, row);
  }
  return rows.length;
}
