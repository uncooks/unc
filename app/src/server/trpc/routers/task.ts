import { commitGitSync } from "@/server/engine/git-sync-action";
import { repositorySetup, repositorySetupInput } from "@/server/trpc/task-repository-read";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import {
  readPinnedRepositoryReadiness,
  readTaskExecutionRepository,
  taskRepositoryMode,
  setupRepositoryPatch,
  type TaskExecutionRepositoryInput,
} from "@/server/git/task-repository";
import { revokeGoalBaseProvisionIntent } from "@/server/task-state/goal-base-provision-intent";
import { isMemberValidationCancellation } from "@/lib/lifecycle-events";
import { documentRefsInputSchema } from "@/server/trpc/input-bounds";
import { detachTaskChannel } from "@/server/integrations/routing/manual-attachment";
import { listHumanTaskChannels } from "@/server/integrations/routing/channel-roster";
import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { slugFromBrief } from "@/lib/quick-create-brief";
import { assertTrpcMarkdownDiagrams } from "@/server/trpc/markdown-diagrams";
import { isChildConfigKey } from "@/lib/child-workflow-keys";
import { managerKindSql } from "@/lib/manager-task";
import { not } from "drizzle-orm";
import { branchUrlFor, commitUrlFor } from "@/lib/git-urls";
import { isDeepStrictEqual } from "node:util";
import {
  currentHistoricalRepositorySource,
  historicalCommitEvidence,
  currentHistoricalBranchArtifactSource,
} from "@/server/git/source-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { taskParticipantUserIdsSql } from "@/server/task-state/entity-recompute";
import * as invalidationModule from "@/server/engine/results/invalidation";
import {
  loadSlackTaskContext,
  loadSlackOriginBindingContext,
  readSlackChannelMentionNames,
} from "@/server/integrations/slack/participants";
import type { Tx } from "@/server/task-state/tx";
import { projectHandoffEvents } from "@/server/engine/handoff-authority";
import { projectHandoffArtifact } from "@/server/engine/handoff-authority";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { deleteUploads } from "@/server/storage/uploads";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import {
  aliasedTable,
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  notInArray,
  isNull,
  isNotNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { TASK_SOURCES, taskSourceSchema } from "@/lib/task-source";
import { ulid } from "ulid";
import {
  artifacts,
  events,
  members,
  plans,
  projectTaskCardCounters,
  projectLoops,
  projectSubscriptions,
  projects,
  resultAttempts,
  taskParticipants,
  taskPlanCycleClaims,
  taskResults,
  taskStates,
  tasks,
  uploads,
  validations,
  workflows,
} from "@/server/db/schema";
import { excludeInternalTaskEventsWhere, uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { verbosityWhere } from "@/server/ui/verbosity-sql";
import { loadCollapsedReplayFilter } from "@/server/ui/event-collapse";
import { loadGoalBacklog } from "@/server/engine/goal-blockers";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { slugFieldSchema } from "@/lib/slug-regex";
import { taskCreationPolicy, taskPolicyForKindChange } from "@/lib/task-policy";
import { canEditTaskIdentity } from "@/lib/task-identity-options";
import { preferredValidationEffort } from "@/server/engine/preferred-validation-effort";
import { requestArmedChildStart } from "@/server/engine/routed-task-start-request";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { readEntityNamesForIds } from "@/server/integrations/entity-names";
import { SLACK_MENTION_LOOKUP_MAX } from "@/lib/slack-mentions";
import { SlackApiError } from "@/server/integrations/slack/client";
import {
  taskContentSchema,
  taskNumberSchema,
  taskTitleSchema,
  taskUpdateContentSchema,
} from "@/lib/task-schemas";
import {
  getTaskForUser,
  getMetadataProject,
  getProjectForUser,
  withProjectReadSnapshot,
} from "@/server/trpc/access";
import { taskDeliverableEnum } from "@/server/engine/repo";
import {
  lockWorkflowForKind,
  resolveGeneralTaskKindForWorkflow,
} from "@/server/engine/workflow-kind";
import { router } from "@/server/trpc/init";
import { taskProtectedProcedure as protectedProcedure } from "@/server/trpc/task-procedure";
import { executeInteractiveTaskClone, TaskCloneRejectedError } from "@/server/engine/task-clone";
import {
  collabNestedElsewhereIds,
  resolveAgents,
  resolvePendingPlan,
  resolvePendingUserQuestion,
  resolvePreviousPlan,
  resolveSidebarContext,
  resolveTaskSnapshot,
  resolveTodos,
  projectClientTask,
  taskDetailSelect,
  taskAcceptsFindingOwnerActions,
} from "@/server/engine/task-views";
import { taskMutationResponse, taskOrchestrationRouter } from "./task-orchestration";
import { taskHeavySlicesRouter } from "./task-heavy-slices";
import { taskLabelingRouter } from "./task-labeling";
import { markTaskSeen } from "./task-seen";
import {
  createTaskWithLifecycle,
  deriveCreateReplayIdentity,
  DuplicateCreateClaim,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import { OwnerContext } from "@/server/task-state/owner-context";
import {
  compositeTaskEntitySelect,
  materializeSelectedTaskEntity,
} from "@/server/task-state/card-projection";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  materializeStoredTaskPresentation,
  storedTaskPresentationSelect,
} from "@/server/task-state/presentation-read";
import {
  taskActionsEnvelopeSchema,
  toTaskAvailableAction,
} from "@/lib/task-state/presentation-dto";
import { formatPlanRef, formatResultRef } from "@/lib/unc-ref";
import {
  applyDirectHumanTaskRefsInTransaction,
  discoverDirectHumanTaskRefsInTransaction,
  prelockDirectHumanTaskRefsInTransaction,
  type PreparedDirectHumanTaskRefs,
} from "@/server/engine/document-ref-ingress";
import { setupMarkdownFields } from "@/lib/task-setup-markdown";
import { reconcileSetupTaskUploadsInTransaction } from "@/server/engine/upload-detach";
import { extractUploadIds } from "@/lib/upload-refs";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import {
  dispatchDocumentAttachmentNotices,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import { findingViews, type FindingView } from "@/server/engine/findings";
import { InvalidTaskStateProjectionError } from "@/server/task-state/query";
import {
  commitSetupTaskEditReport,
  SetupTaskMutationRejectedError,
} from "@/server/task-state/setup-owner-mutation";
import { captureTaskCardVersion } from "@/server/task-state/card-cursor";

const taskDeliverableSchema = z.enum(taskDeliverableEnum);
const taskSlugSchema = slugFieldSchema(31);

async function assertTaskSetupRepositoryReady(tx: Tx, task: TaskExecutionRepositoryInput) {
  if (task.remoteId === null) return;
  const selected = await readTaskExecutionRepository(tx, task);
  if (selected.kind !== "pinned") throw new Error("Missing pinned setup repository");
  if (!(await readPinnedRepositoryReadiness(tx, selected))?.ready) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The selected repository connection is not ready",
    });
  }
}

async function taskRowWithCompositeState(
  db: AppDb,
  row: Omit<Parameters<typeof projectClientTask>[0], "participantUserIds">,
) {
  const [projection] = await db
    .select({ ...storedTaskPresentationSelect, participantUserIds: taskParticipantUserIdsSql })
    .from(tasks)
    .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(eq(tasks.id, row.id))
    .limit(1);
  if (!projection) throw new Error("task disappeared while projecting state");
  return {
    ...projectClientTask({ ...row, participantUserIds: projection.participantUserIds }),
    state: materializeStoredTaskPresentation(row, projection),
  };
}

/**
 * A task is addressable two ways, and `get` accepts either: by its internal
 * ULID (what every in-app surface holding a row already has), or by its
 * human-facing per-project `number` from the canonical task ref. Mirrors
 * `document.get`'s `documentId | seq` input rather than inventing a third
 * identity shape. Exactly one selector, always under a `projectId`: `number` is
 * unique per project only.
 */
const taskGetInputSchema = z
  .object({
    projectId: z.string().min(1),
    id: z.string().min(1).optional(),
    number: taskNumberSchema.optional(),
  })
  .refine((input) => (input.id === undefined) !== (input.number === undefined), {
    message: "Provide exactly one of id or number",
    path: ["id"],
  });

/** Listable workflow kinds. Sidebar sources explicitly request every kind;
 * manager rows additionally require viewer ownership and a workflow. The default is mirrored by
 * DEFAULT_TASK_LIST_KINDS in lib/task-card-patch.ts. */
const listableTaskKindSchema = z.enum(["regular", "goal", "collab", "manager"]);
const taskKindsInput = z
  .array(listableTaskKindSchema)
  .min(1)
  .max(listableTaskKindSchema.options.length)
  .optional()
  .default(["regular", "goal", "collab"]);

/** User-source archive rows, excluding children owned by a goal. */
const tasksPaneOnlyInput = z.boolean().optional().default(false);

function tasksPaneOnlyFilter(tasksPaneOnly: boolean) {
  return tasksPaneOnly ? and(isNull(tasks.goalTaskId), eq(tasks.source, "user")) : undefined;
}

async function withDonePaneRead<T>(
  db: AppDb,
  viewerUserId: string,
  input: { projectId: string; tasksPaneOnly: boolean },
  read: (db: AppDb | Tx, excluded: string[]) => Promise<T>,
): Promise<T> {
  if (!input.tasksPaneOnly) {
    await getMetadataProject(db, viewerUserId, input.projectId);
    return read(db, []);
  }
  return withDbRetry(
    () =>
      withProjectReadSnapshot(db, viewerUserId, input.projectId, async (tx) => {
        const excluded = await collabNestedElsewhereIds(tx, input.projectId, viewerUserId);
        return read(tx, excluded);
      }),
    LOCK_TIMEOUT_CONTENTION_RETRY,
  );
}

const taskCrudRouter = router({
  actions: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(
        async (tx) => {
          const [task] = await tx
            .select({ id: tasks.id, viewVersion: tasks.cardChangeSeq })
            .from(tasks)
            .where(
              and(
                taskVisibleToUserSql(ctx.session.user.id),
                eq(tasks.id, input.taskId),
                eq(tasks.projectId, input.projectId),
              ),
            )
            .limit(1);
          if (task === undefined) return null;
          if (task.viewVersion === null) {
            throw new InvalidTaskStateProjectionError(task.id);
          }
          const state = await resolveTaskState(tx, task.id, { lockRows: false });
          if (state === null) return null;
          return taskActionsEnvelopeSchema.parse({
            viewVersion: task.viewVersion,
            availableActions: state.availableActions.map(toTaskAvailableAction),
          });
        },
        { isolationLevel: "repeatable read" },
      );
    }),

  /**
   * Bounded durable reconnect feed. The first page captures a project-local
   * high-water mark; every later page carries that same `throughCursor`, so
   * concurrent mutations belong to the next reconciliation instead of moving
   * the end of this one. Candidate keys are selected before the expensive card
   * projection, which limits composite-state materialization to at most 128 rows.
   * A cursor below the journal floor may have missed a pruned delete marker:
   * `resyncCapable` callers get `resync`, older callers a PRECONDITION_FAILED
   * that stops them advancing their cursor past the pruned delete.
   */
  listCardChanges: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        afterCursor: z.number().int().nonnegative(),
        throughCursor: z.number().int().nonnegative().optional(),
        limit: z.number().int().positive().max(128).optional().default(128),
        resyncCapable: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return ctx.db.transaction(async (tx) => {
        await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`);

        // The floor and the markers come from this one snapshot, and a prune
        // commits both together, so a page sees each pruned marker or its floor.
        const [counter] = await tx
          .select({
            seq: projectTaskCardCounters.seq,
            floor: projectTaskCardCounters.journalFloorSeq,
          })
          .from(projectTaskCardCounters)
          .where(eq(projectTaskCardCounters.projectId, input.projectId))
          .limit(1);
        const resync = input.afterCursor < (counter?.floor ?? 0);
        if (resync && input.resyncCapable !== true) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "card cursor below journal floor",
          });
        }
        const throughCursor = input.throughCursor ?? counter?.seq ?? 0;
        // A caller cannot use a later page to expand the captured range.
        if (throughCursor < input.afterCursor) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "throughCursor precedes afterCursor",
          });
        }

        const keyResult = await tx.execute(sql`
          SELECT task_id, card_change_seq, kind
          FROM (
            SELECT c.task_id, c.card_change_seq, c.kind
              FROM task_card_changes c
             WHERE c.project_id = ${input.projectId}
               AND c.kind = 'delete'
               AND c.card_change_seq > ${input.afterCursor}
               AND c.card_change_seq <= ${throughCursor}
            UNION ALL
            SELECT t.id AS task_id, t.card_change_seq, 'upsert' AS kind
              FROM tasks t
             WHERE t.project_id = ${input.projectId}
               AND ${taskVisibleToUserSql(ctx.session.user.id, { kind: sql`t.kind`, workflowId: sql`t.workflow_id`, createdBy: sql`t.created_by` })}
               AND t.card_change_seq > ${input.afterCursor}
               AND t.card_change_seq <= ${throughCursor}
          ) changes
          ORDER BY card_change_seq ASC
          LIMIT ${input.limit + 1}
        `);
        const keys = keyResult.rows.map((row) => ({
          id: String(row.task_id),
          cardChangeSeq: Number(row.card_change_seq),
          kind: row.kind === "delete" ? ("delete" as const) : ("upsert" as const),
        }));
        const pageKeys = keys.slice(0, input.limit);
        const hasMore = keys.length > input.limit;
        const pageIds = pageKeys.filter((row) => row.kind === "upsert").map((row) => row.id);
        const cardRows =
          pageIds.length === 0
            ? []
            : await tx
                .select(compositeTaskEntitySelect)
                .from(tasks)
                .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
                .where(inArray(tasks.id, pageIds));
        const cards = cardRows.map(materializeSelectedTaskEntity);
        const cardsById = new Map(cards.map((card) => [card.id, card]));
        const items = pageKeys.flatMap((key) => {
          if (key.kind === "delete") return [];
          const card = cardsById.get(key.id);
          return card ? [card] : [];
        });
        const deletedItems = pageKeys
          .filter((key) => key.kind === "delete")
          .map((key) => ({ taskId: key.id, cardChangeSeq: key.cardChangeSeq }));
        const lastKey = pageKeys.at(-1)?.cardChangeSeq;
        const nextCursor = hasMore && lastKey !== undefined ? lastKey : throughCursor;
        return { items, deletedItems, nextCursor, throughCursor, hasMore, resync };
      });
    }),

  /** Lightweight provenance groups; task cards keep their shared normalized load. */
  sidebarSources: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [sources, loops] = await Promise.all([
        ctx.db
          .selectDistinct({ source: tasks.source })
          .from(tasks)
          .where(
            and(eq(tasks.projectId, input.projectId), taskVisibleToUserSql(ctx.session.user.id)),
          ),
        ctx.db
          .select({
            id: projectLoops.id,
            name: projectLoops.name,
            nextFireAt: projectSubscriptions.nextFireAt,
          })
          .from(projectLoops)
          .leftJoin(projectSubscriptions, eq(projectSubscriptions.loopId, projectLoops.id))
          .where(eq(projectLoops.projectId, input.projectId))
          .orderBy(asc(projectLoops.name), asc(projectLoops.id)),
      ]);
      return {
        sources: TASK_SOURCES.filter((source) => sources.some((row) => row.source === source)),
        loops,
      };
    }),

  list: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          relatedTaskId: z.string().min(1).nullable().optional(),
          // When false (default), terminal/archived tasks are excluded. The
          // sidebar only renders archived rows behind a toggle, so fetching them
          // by default bloats this response (it returns every task in a project).
          includeArchived: z.boolean().optional().default(false),
          // Task kinds to return — see `taskKindsInput`. Goal tasks are in the
          // default set: excluding them left a childless goal invisible, and made
          // an open goal absent from the load, which wrongly tripped the sidebar's
          // "absent ⇒ archived" reveal.
          kinds: taskKindsInput,
        })
        .strict(),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const visibleKinds = input.kinds;
      const conditions = [
        eq(tasks.projectId, input.projectId),
        inArray(tasks.kind, visibleKinds),
        taskVisibleToUserSql(ctx.session.user.id),
      ];
      if (!input.includeArchived) {
        // Hide archived tasks (completed/cancelled), but keep any archived task
        // that a visible (non-archived) task still references via relatedTaskId
        // — so the sidebar's "→#N" related-task chip doesn't vanish for an
        // archived parent. A `failed` task stays visible until the user presses
        // Archive on it, which stamps `errorArchivedAt`; from then on it is
        // archived like any other closed task.
        const relSrc = aliasedTable(tasks, "rel_src");
        const relState = aliasedTable(taskStates, "rel_state");
        const referencedRelatedIds = ctx.db
          .select({ id: relSrc.relatedTaskId })
          .from(relSrc)
          .innerJoin(relState, eq(relState.taskId, relSrc.id))
          .where(
            and(
              eq(relSrc.projectId, input.projectId),
              inArray(relSrc.kind, visibleKinds),
              taskVisibleToUserSql(ctx.session.user.id, relSrc),
              isNotNull(relSrc.relatedTaskId),
              or(
                isNull(relState.outcome),
                and(eq(relState.outcome, "error"), isNull(relSrc.errorArchivedAt)),
              ),
            ),
          );
        const archivedFilter = or(
          isNull(taskStates.taskId),
          isNull(taskStates.outcome),
          and(eq(taskStates.outcome, "error"), isNull(tasks.errorArchivedAt)),
          inArray(tasks.id, referencedRelatedIds),
        );
        if (archivedFilter) conditions.push(archivedFilter);
      }
      if (input.relatedTaskId === null) {
        conditions.push(isNull(tasks.relatedTaskId));
      } else if (input.relatedTaskId !== undefined) {
        conditions.push(eq(tasks.relatedTaskId, input.relatedTaskId));
      }
      const rows = await ctx.db
        .select(compositeTaskEntitySelect)
        .from(tasks)
        .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
        .where(and(...conditions))
        .orderBy(desc(tasks.number));
      return rows.map(materializeSelectedTaskEntity);
    }),

  /**
   * The project's untriaged goal and collab backlog (`loadGoalBacklog`):
   * which active `setup` drafts belong to a goal or collab without being its
   * children. The Tasks pane leaves them out of its roots, the sidebar tree
   * nests them under their creator and the goal page under their parent.
   * Every membership change publishes `taskListChanged`, which refetches this.
   */
  goalBacklog: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      return { items: await loadGoalBacklog(ctx.db, input.projectId) };
    }),

  /**
   * Cheap count of a project's "done" (archived: completed/cancelled) tasks,
   * backing the left sidebar's project archive toggle (`AppSidebarLeft`) —
   * the toggle needs a count on every mount but the done tasks themselves only
   * once the archive is on, and fetching every archived task's full card
   * just to `.length` it would defeat the point of gating `task.list`'s
   * `includeArchived` behind opt-in (see the note on `list` above). Pass the
   * same `kinds` its archive view will list, so the number matches the rows.
   *
   * `kinds` and `source` match the archive view's rows. Participation scope
   * returns total/scoped counts together; the shared listDone pool retains
   * every task so related chains remain reconstructible client-side.
   */
  countDone: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        kinds: taskKindsInput,
        // The sidebar's person scope (`null`/absent = everyone).
        participantUserId: z.string().min(1).optional(),
        source: taskSourceSchema.optional(),
        // Restrict to the Tasks pane's own rows — see `tasksPaneOnlyInput`.
        tasksPaneOnly: tasksPaneOnlyInput,
      }),
    )
    .query(({ ctx, input }) => {
      const read = async (db: AppDb | Tx, excluded: string[]) => {
        const visibleKinds = input.kinds;
        const scopedFilter = input.participantUserId
          ? sql`FILTER (WHERE EXISTS (SELECT 1 FROM task_participants participation WHERE participation.task_id = ${tasks.id} AND participation.user_id = ${input.participantUserId}))`
          : sql``;
        const [row] = await db
          .select({
            total: count(),
            scoped: sql<number>`count(*) ${scopedFilter}`.mapWith(Number),
            missingTaskId: sql<
              string | null
            >`min(case when ${taskStates.taskId} is null then ${tasks.id}::text end)`,
          })
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(
            and(
              eq(tasks.projectId, input.projectId),
              inArray(tasks.kind, visibleKinds),
              taskVisibleToUserSql(ctx.session.user.id),
              input.source ? eq(tasks.source, input.source) : undefined,
              tasksPaneOnlyFilter(input.tasksPaneOnly),
              excluded.length ? notInArray(tasks.id, excluded) : undefined,
              or(
                isNull(taskStates.taskId),
                and(
                  eq(taskStates.phase, "closed"),
                  or(
                    inArray(taskStates.outcome, ["success", "abandoned"]),
                    // A failure joins the done group only once the user archives it.
                    and(eq(taskStates.outcome, "error"), isNotNull(tasks.errorArchivedAt)),
                  ),
                ),
              ),
            ),
          );
        if (row?.missingTaskId !== null && row?.missingTaskId !== undefined) {
          throw new InvalidTaskStateProjectionError(row.missingTaskId);
        }
        return { total: row?.total ?? 0, scoped: row?.scoped ?? 0 };
      };
      return withDonePaneRead(ctx.db, ctx.session.user.id, input, read);
    }),

  /**
   * The project's "done" (archived: completed/cancelled) tasks, backing the
   * left sidebar's project archive view (`AppSidebarLeft`) once the user
   * actually turns it on. A dedicated query (rather than reusing `list` with
   * `includeArchived: true`, which would return the non-archived rows again
   * too) so turning the archive on doesn't re-fetch what's already loaded — see
   * `countDone` above for the cheap count shown before that and for `taskCardSelect` shape parity.
   *
   * `kinds`: see `countDone`; every pane passes the same kinds to both.
   *
   * Deliberately NOT creator-scoped, unlike `countDone`: row tooltips walk the
   * `relatedTaskId` chain through these rows, and a hidden middle node would
   * cut the chain short (same reason the live `list` load is unscoped). Every
   * pane applies the person scope client-side over this load instead; the
   * scope only ever decides which rows are SHOWN, never which are reachable.
   */
  listDone: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        kinds: taskKindsInput,
        source: taskSourceSchema.optional(),
        // Restrict to the Tasks pane's own rows — see `tasksPaneOnlyInput`.
        tasksPaneOnly: tasksPaneOnlyInput,
      }),
    )
    .query(({ ctx, input }) => {
      const read = async (db: AppDb | Tx, excluded: string[]) => {
        const visibleKinds = input.kinds;
        const rows = await db
          .select(compositeTaskEntitySelect)
          .from(tasks)
          .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(
            and(
              eq(tasks.projectId, input.projectId),
              inArray(tasks.kind, visibleKinds),
              taskVisibleToUserSql(ctx.session.user.id),
              input.source ? eq(tasks.source, input.source) : undefined,
              tasksPaneOnlyFilter(input.tasksPaneOnly),
              excluded.length ? notInArray(tasks.id, excluded) : undefined,
              or(
                isNull(taskStates.taskId),
                and(
                  eq(taskStates.phase, "closed"),
                  or(
                    inArray(taskStates.outcome, ["success", "abandoned"]),
                    // A failure joins the done group only once the user archives it.
                    and(eq(taskStates.outcome, "error"), isNotNull(tasks.errorArchivedAt)),
                  ),
                ),
              ),
            ),
          )
          // Newest finish first, the order every done list renders in
          // (`compareDoneTasks` on the client keeps it after live updates).
          .orderBy(desc(taskStates.finishedAt), desc(tasks.number));
        return rows.map(materializeSelectedTaskEntity);
      };
      return withDonePaneRead(ctx.db, ctx.session.user.id, input, read);
    }),

  entity: protectedProcedure.input(taskGetInputSchema).query(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
    const selector =
      input.id !== undefined
        ? eq(tasks.id, input.id)
        : input.number !== undefined
          ? eq(tasks.number, input.number)
          : null;
    if (selector === null) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Task identifier required" });
    }
    const [row] = await ctx.db
      .select(compositeTaskEntitySelect)
      .from(tasks)
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(
          selector,
          eq(tasks.projectId, input.projectId),
          taskVisibleToUserSql(ctx.session.user.id),
        ),
      )
      .limit(1);
    return row === undefined ? null : materializeSelectedTaskEntity(row);
  }),

  get: protectedProcedure.input(taskGetInputSchema).query(async ({ ctx, input }) => {
    await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);

    let selector;
    if (input.id !== undefined) {
      selector = eq(tasks.id, input.id);
    } else if (input.number !== undefined) {
      selector = eq(tasks.number, input.number);
    } else {
      // `taskGetInputSchema` rejects this before the resolver runs; retain a
      // fail-closed branch so TypeScript does not require a non-null assertion.
      throw new TRPCError({ code: "BAD_REQUEST", message: "Task identifier required" });
    }
    const rows = await ctx.db
      .select(taskDetailSelect)
      .from(tasks)
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      // The project conjunct is NOT optional for either selector. `tasks.number`
      // is unique per project only, so an unscoped number lookup would return a
      // *different real task* from a sibling project rather than nothing — a
      // wrong-task link is far worse than a dead one.
      .where(
        and(
          selector,
          eq(tasks.projectId, input.projectId),
          taskVisibleToUserSql(ctx.session.user.id),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) return null;
    return {
      ...projectClientTask(row),
      // The text revision this read's title/brief/content belong to: a
      // cross-project move witnesses it when abandoning the source.
      textSeq: row.textSeq,
      state: materializeStoredTaskPresentation(row, row),
    };
  }),

  /** Best-effort external conversation permalink; deliberately separate from snapshots. */
  externalConversationLink: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [task] = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!task) return null;
      const target = await loadSlackTaskContext(ctx.db, task.id, undefined, ctx.session.user.id);
      if (!target) return null;
      try {
        const { permalink } = await target.client.chatGetPermalink({
          channel: target.channel,
          message_ts: target.threadTs,
          maxRetries: 1,
        });
        const url = new URL(permalink);
        if (url.protocol !== "https:")
          return {
            provider: "slack" as const,
            url: null,
            reason: `Slack returned a ${url.protocol} permalink, not https:`,
          };
        return { provider: "slack" as const, url: url.href };
      } catch (error) {
        // Only Slack's own error code is public; other failures stay in the log.
        if (!(error instanceof SlackApiError))
          console.warn("[externalConversationLink] permalink lookup failed:", error);
        return {
          provider: "slack" as const,
          url: null,
          reason:
            error instanceof SlackApiError
              ? `Slack refused the permalink lookup (${error.code})`
              : "Slack permalink lookup failed",
        };
      }
    }),

  create: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          workflowId: z.string().min(1).nullable().optional(),
          relatedTaskId: z.string().min(1).nullable().optional(),
          slug: taskSlugSchema,
          title: taskTitleSchema,
          content: taskContentSchema,
          requirePlanApproval: z.boolean().default(true),
          deliverable: taskDeliverableSchema.optional(),
          // The selected repository supplies the default base.
          remoteId: z.string().min(1).optional(),
          baseBranch: z.string().max(256).optional(),
          documentRefs: documentRefsInputSchema.optional(),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([{ field: "content", markdown: input.content }]);
      const id = crypto.randomUUID();
      const commandId = ulid();
      const urlPolicy = getExternalDocumentUrlPolicy();
      let attachmentNotices: DocumentAttachmentNoticeTrigger[] = [];
      const emitted = new EmittedSystemInputs();
      const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
        [];
      await ctx.db.transaction(async (tx) => {
        const preparedRefs = await discoverDirectHumanTaskRefsInTransaction(tx, {
          kind: "direct_human_message",
          host: { projectId: project.id, accountId: project.accountId },
          userId: ctx.session.user.id,
          origin: "setup",
          normalizedText: normalizeMarkdown(input.content),
          selectedDocumentRefs: input.documentRefs,
          urlPolicy,
          unresolvable: "throw",
        });
        await prelockDirectHumanTaskRefsInTransaction(tx, preparedRefs);
        await lockProjectInsertFence(tx, input.projectId);
        if (input.relatedTaskId !== undefined && input.relatedTaskId !== null) {
          const [related] = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, input.relatedTaskId),
                eq(tasks.projectId, input.projectId),
                not(managerKindSql(tasks.kind)),
              ),
            )
            .limit(1);
          if (related === undefined) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Related task not in project" });
          }
        }
        let kind: "regular" | "collab" = "regular";
        if (input.workflowId != null && input.workflowId.length > 0) {
          const wf = await lockWorkflowForKind(tx, input.workflowId, "share");
          if (wf?.projectId !== input.projectId) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Workflow not in project" });
          }
          if (wf.deletedAt != null) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Workflow is archived" });
          }
          const workflowKind = resolveGeneralTaskKindForWorkflow(wf);
          if (workflowKind === "goal") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Goal workflows can only be used for goal tasks",
            });
          }
          kind = workflowKind;
        }
        const mode = await taskRepositoryMode(tx, input.projectId);
        const scratchDefault =
          kind === "regular" && mode !== "attached" && !input.remoteId && !input.baseBranch?.trim();
        const deliverable =
          input.deliverable ?? (kind === "collab" || scratchDefault ? "answer" : "code");
        if (kind === "collab" && deliverable === "code") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Collab workflows require an answer deliverable",
          });
        }

        const number = await allocateProjectOwnedSerial(tx, input.projectId, "task");
        const policy = taskCreationPolicy({ product: deliverable === "code" ? "code" : "other" });
        const preferredEffort = await preferredValidationEffort(tx, {
          userId: ctx.session.user.id,
          taskId: id,
          kind,
          deliveryCode: policy.deliveryCode,
          currentEffort: "off",
          workflowId: input.workflowId ?? null,
        });
        await createTaskWithLifecycle(tx, {
          task: withTaskExecutionPolicy({
            id,
            projectId: input.projectId,
            number,
            kind,
            workflowId: input.workflowId ?? null,
            relatedTaskId: input.relatedTaskId ?? null,
            slug: input.slug,
            title: input.title,
            content: input.content,
            requirePlanApproval: kind === "collab" ? false : input.requirePlanApproval,
            ...policy,
            ...(preferredEffort !== null ? { validationEffort: preferredEffort } : {}),
            origin: "ui",
            ...(input.remoteId !== undefined ? { remoteId: input.remoteId } : {}),
            // Answer work has no branch even when a stale/hand-written client
            // submits one. This is part of the insert, not a repair mutation.
            baseBranch:
              deliverable === "code"
                ? input.baseBranch?.trim()
                  ? input.baseBranch.trim()
                  : null
                : null,
            createdBy: ctx.session.user.id,
          }),
          commandId,
          ingress: "browser",
          receipt: { scope: "project", scopeId: input.projectId },
          beforeLifecycleEvent: assertTaskSetupRepositoryReady,
          resultInvalidationPostcommit,
        });
        attachmentNotices = await applyDirectHumanTaskRefsInTransaction(tx, {
          prepared: preparedRefs,
          taskId: id,
          emitted,
        });
      });
      await emitted.publish(ctx.db);
      await dispatchDocumentAttachmentNotices(ctx.db, attachmentNotices);
      await invalidationModule.flushFrozenResultInvalidationPostcommit(
        ctx.db,
        resultInvalidationPostcommit,
      );
      const rows = await ctx.db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
      const row = rows[0];
      if (!row) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Task insert failed" });
      }
      const seenSeq = await markCreatorSeen(ctx.db, ctx.session.user.id, row);
      return { ...(await taskRowWithCompositeState(ctx.db, row)), seenSeq };
    }),

  createQuick: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        brief: z.string().min(1).max(65535),
        workflowId: z.string().min(1),
        relatedTaskId: z.string().min(1).nullable().optional(),
        // Omitted: on, except a collab, which starts without a plan unless asked.
        requirePlanApproval: z.boolean().optional(),
        deliverable: taskDeliverableSchema.optional(),
        draftId: z.uuid().optional(),
        // The selected repository supplies the default base.
        remoteId: z.string().min(1).optional(),
        baseBranch: z.string().max(256).optional(),
        // 'goal' inserts a kind='goal' task: brief is the goal seed text,
        // title/content stay empty until the goalie fills content itself —
        // there is no goal-specific fill_task_details variant (brief-as-seed
        // is the ONE path, same as a regular quick task). Never enqueued
        // here either way. A given kind must match the locked workflow's;
        // omitted, any non-goal workflow decides it.
        kind: z.enum(["regular", "goal", "collab"]).optional(),
        documentRefs: documentRefsInputSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const brief = normalizeMarkdown(input.brief);
      await assertTrpcMarkdownDiagrams([{ field: "brief", markdown: brief }]);
      const slug = slugFromBrief(brief);
      const id = crypto.randomUUID();
      const userId = ctx.session.user.id;
      const commandId = input.draftId ?? ulid();
      const urlPolicy = getExternalDocumentUrlPolicy();
      let attachmentNotices: DocumentAttachmentNoticeTrigger[] = [];
      const emitted = new EmittedSystemInputs();
      let createRequest: CreateTaskWithLifecycleInput | undefined;
      let createdTaskId = id;
      const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
        [];
      try {
        await ctx.db.transaction(async (tx) => {
          const preparedRefs = await discoverDirectHumanTaskRefsInTransaction(tx, {
            kind: "direct_human_message",
            host: { projectId: project.id, accountId: project.accountId },
            userId,
            origin: "setup",
            normalizedText: brief,
            selectedDocumentRefs: input.documentRefs,
            urlPolicy,
            unresolvable: "throw",
          });
          await prelockDirectHumanTaskRefsInTransaction(tx, preparedRefs);
          await lockProjectInsertFence(tx, input.projectId);
          if (input.relatedTaskId !== undefined && input.relatedTaskId !== null) {
            const [related] = await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(
                and(
                  eq(tasks.id, input.relatedTaskId),
                  eq(tasks.projectId, input.projectId),
                  not(managerKindSql(tasks.kind)),
                ),
              )
              .limit(1);
            if (related === undefined) {
              throw new TRPCError({ code: "BAD_REQUEST", message: "Related task not in project" });
            }
          }
          const wf = await lockWorkflowForKind(tx, input.workflowId, "share");
          if (wf?.projectId !== input.projectId) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Workflow not in project" });
          }
          if (wf.deletedAt != null) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Workflow is archived" });
          }
          const kind = resolveGeneralTaskKindForWorkflow(wf);
          if ((input.kind === "goal") !== (kind === "goal")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                input.kind === "goal"
                  ? "Workflow is not a goal workflow"
                  : "Goal workflows can only be used for goal tasks",
            });
          }
          if (input.kind !== undefined && input.kind !== kind) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Workflow ${wf.name} is a ${kind} workflow, not a ${input.kind} workflow`,
            });
          }
          const mode = await taskRepositoryMode(tx, input.projectId);
          const scratchDefault =
            kind === "regular" &&
            mode !== "attached" &&
            !input.remoteId &&
            !input.baseBranch?.trim();
          const deliverable =
            input.deliverable ?? (kind === "collab" || scratchDefault ? "answer" : "code");
          if (kind === "collab" && deliverable === "code") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Collab workflows require an answer deliverable",
            });
          }

          if (kind === "goal" && deliverable === "answer") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Goal tasks require a code deliverable",
            });
          }
          const number = await allocateProjectOwnedSerial(tx, input.projectId, "task");
          const policy = taskCreationPolicy({ product: deliverable === "code" ? "code" : "other" });
          const preferredEffort = await preferredValidationEffort(tx, {
            userId,
            taskId: id,
            kind,
            deliveryCode: policy.deliveryCode,
            currentEffort: "off",
            workflowId: input.workflowId,
          });
          createRequest = {
            task: withTaskExecutionPolicy({
              id,
              projectId: input.projectId,
              number,
              kind,
              workflowId: input.workflowId,
              relatedTaskId: input.relatedTaskId ?? null,
              slug,
              title: "",
              content: "",
              brief,
              requirePlanApproval: input.requirePlanApproval ?? kind !== "collab",
              ...policy,
              ...(preferredEffort !== null ? { validationEffort: preferredEffort } : {}),
              origin: "ui",
              ...(input.remoteId !== undefined ? { remoteId: input.remoteId } : {}),
              // Answer work has no branch even when a stale/hand-written client
              // submits one. This is part of the insert, not a repair mutation.
              baseBranch:
                deliverable === "code"
                  ? input.baseBranch?.trim()
                    ? input.baseBranch.trim()
                    : null
                  : null,
              createdBy: userId,
            }),
            commandId,
            ingress: "browser",
            receipt: { scope: "project", scopeId: input.projectId },
            beforeLifecycleEvent: assertTaskSetupRepositoryReady,
            resultInvalidationPostcommit,
          };
          const hasDocuments = (input.documentRefs?.length ?? 0) > 0;
          const repositoryDraft = input.draftId !== undefined;
          if (hasDocuments || repositoryDraft) {
            // Scalar drafts encode omitted regular deliverables as Code, even
            // when the converted project now has only retired repositories.
            const taskPayloadHash = deriveCreateReplayIdentity({
              ...createRequest,
              task:
                repositoryDraft && scratchDefault && input.deliverable === undefined
                  ? { ...createRequest.task, ...taskCreationPolicy({ product: "code" }) }
                  : createRequest.task,
            });
            const legacyHash = hasDocuments
              ? hashTaskStatePayload({
                  kind: "browser_quick_create_with_documents",
                  taskPayloadHash,
                  documentRefs: input.documentRefs,
                })
              : taskPayloadHash;
            if (repositoryDraft) {
              createRequest.receiptPayloadHash = hashTaskStatePayload({
                kind: "browser_repository_draft",
                ...input,
                brief,
                userId,
              });
              createRequest.legacyReceiptPayloadHashes = [legacyHash];
            } else {
              createRequest.receiptPayloadHash = legacyHash;
            }
          }
          await createTaskWithLifecycle(tx, createRequest);
          attachmentNotices = await applyDirectHumanTaskRefsInTransaction(tx, {
            prepared: preparedRefs,
            taskId: id,
            emitted,
          });
          // Promote the draft uploads the brief references. The rest lost
          // their pill before create; the draft persists across reopen, so
          // only this point sees every removal.
          if (input.draftId) {
            const draftScope = and(
              eq(uploads.projectId, input.projectId),
              eq(uploads.draftId, input.draftId),
              eq(uploads.uploadedBy, userId),
            );
            const referenced = extractUploadIds(brief);
            if (referenced.length > 0) {
              await tx
                .update(uploads)
                .set({ taskId: id, draftId: null })
                .where(and(draftScope, inArray(uploads.id, referenced)));
            }
            await deleteUploads(tx, draftScope);
          }
        });
      } catch (error) {
        const duplicateClaim =
          error instanceof DuplicateCreateClaim ||
          (error instanceof Error && error.name === "DuplicateCreateClaim");
        if (!duplicateClaim || createRequest === undefined) throw error;
        createdTaskId = await createTaskWithLifecycle(ctx.db, createRequest);
      }
      await emitted.publish(ctx.db);
      await dispatchDocumentAttachmentNotices(ctx.db, attachmentNotices);
      await invalidationModule.flushFrozenResultInvalidationPostcommit(
        ctx.db,
        resultInvalidationPostcommit,
      );
      // Keep the existing 24-hour draft retention boundary.
      const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await ctx.db.transaction((tx) =>
        deleteUploads(
          tx,
          and(
            eq(uploads.uploadedBy, userId),
            isNotNull(uploads.draftId),
            lt(uploads.createdAt, cutoff),
          ),
        ),
      );
      const rows = await ctx.db.select().from(tasks).where(eq(tasks.id, createdTaskId)).limit(1);
      const row = rows[0];
      if (!row) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Task insert failed" });
      }
      const seenSeq = await markCreatorSeen(ctx.db, userId, row);
      return { ...(await taskRowWithCompositeState(ctx.db, row)), seenSeq };
    }),

  /** Duplicate through the canonical clone executor. The source is never mutated. */
  duplicate: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        sourceTaskId: z.string().min(1),
        commandId: z.string().min(1).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const [source] = await ctx.db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(and(eq(tasks.id, input.sourceTaskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      if (source?.projectId !== input.projectId) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      try {
        const row = await executeInteractiveTaskClone(ctx.db, {
          sourceTaskId: input.sourceTaskId,
          actorUserId: ctx.session.user.id,
          commandId: input.commandId ?? ulid(),
        });
        const seenSeq = await markCreatorSeen(ctx.db, ctx.session.user.id, row);
        return { ...(await taskRowWithCompositeState(ctx.db, row)), seenSeq };
      } catch (error) {
        if (
          error instanceof TaskCloneRejectedError ||
          (error instanceof Error && error.name === "TaskCloneRejectedError")
        ) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        }
        throw error;
      }
    }),

  update: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          title: taskTitleSchema.optional(),
          brief: z.string().max(65535).optional(),
          // Empty content is a real edit: deleting a field's only pill saves "".
          content: taskUpdateContentSchema.optional(),
          deliverable: taskDeliverableSchema.optional(),
          remoteId: z.string().min(1).optional(),
          expectedCardChangeSeq: z.number().int().nonnegative().optional(),
          // Empty string clears the override (falls back to project.defaultBranch).
          baseBranch: z.string().max(256).optional(),
          documentRefs: documentRefsInputSchema.optional(),
          /** Uploads the setup editors created; reconciled against the saved text. */
          uploadIds: z.array(z.uuid()).max(100).optional(),
          /**
           * Consent to create a standalone goal's missing base branch from the
           * source default, for the pair saved at `expectedCardChangeSeq`.
           */
          goalBaseProvision: z
            .strictObject({
              remoteId: z.string().min(1),
              branch: z.string().min(1).max(256),
              sourceRef: z.string().min(1).max(256),
            })
            .optional(),
        })
        .refine(
          (input) =>
            input.goalBaseProvision === undefined ||
            (input.expectedCardChangeSeq !== undefined &&
              input.remoteId === undefined &&
              input.baseBranch === undefined &&
              input.deliverable === undefined),
          {
            message:
              "goalBaseProvision needs expectedCardChangeSeq and excludes remoteId, baseBranch and deliverable",
          },
        ),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      await assertTrpcMarkdownDiagrams([
        {
          field: "brief",
          markdown: input.brief === undefined ? undefined : normalizeMarkdown(input.brief),
        },
        {
          field: "content",
          markdown: input.content === undefined ? undefined : normalizeMarkdown(input.content),
        },
      ]);
      const urlPolicy = getExternalDocumentUrlPolicy();
      const editsText = input.brief !== undefined || input.content !== undefined;
      const normalizedBrief =
        input.brief === undefined ? undefined : normalizeMarkdown(input.brief);
      const normalizedContent =
        input.content === undefined ? undefined : normalizeMarkdown(input.content);
      let preparedRefs: PreparedDirectHumanTaskRefs | undefined;
      let observedText: { brief: string | null; content: string } | undefined;
      let attachmentNotices: DocumentAttachmentNoticeTrigger[] = [];
      const emitted = new EmittedSystemInputs();
      // The editor has seen their own text: marked in the edit's transaction,
      // so the frame that publishes the new `textSeq` never reads as unseen
      // to them once the response is in.
      const marked: { seenSeq: number | null } = { seenSeq: null };
      try {
        // The card revision the edit stamped, which a client that changed the
        // pair may later present as the revision it saw its own write at.
        const {
          value: { task: updated, pairChanged },
          version,
        } = await captureTaskCardVersion(input.taskId, () =>
          commitSetupTaskEditReport(
            ctx.db,
            {
              ...input,
              requireSetup: input.documentRefs !== undefined ? true : undefined,
            },
            {
              ...(input.goalBaseProvision
                ? {
                    goalBaseProvision: {
                      actor: { userId: ctx.session.user.id },
                      request: {
                        kind: "create_if_missing" as const,
                        expectedCardChangeSeq: input.expectedCardChangeSeq ?? null,
                        ...input.goalBaseProvision,
                      },
                    },
                  }
                : {}),
              rootPrelock: async (tx) => {
                if (!editsText && input.documentRefs === undefined) return;
                if (editsText) {
                  [observedText] = await tx
                    .select({ brief: tasks.brief, content: tasks.content })
                    .from(tasks)
                    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
                    .limit(1);
                  if (!observedText) return; // The owner check returns NOT_FOUND.
                }
                preparedRefs = await discoverDirectHumanTaskRefsInTransaction(tx, {
                  kind: "direct_human_message",
                  taskId: input.taskId,
                  host: { projectId: project.id, accountId: project.accountId },
                  userId: ctx.session.user.id,
                  origin: "setup",
                  normalizedText: setupMarkdownFields({
                    brief: normalizedBrief,
                    content: normalizedContent,
                  }),
                  selectedDocumentRefs: input.documentRefs,
                  urlPolicy,
                  unresolvable: "throw",
                  retainedSetupFields: observedText
                    ? setupMarkdownFields({
                        brief: normalizedBrief ?? observedText.brief,
                        content: normalizedContent ?? observedText.content,
                      })
                    : undefined,
                });
                await prelockDirectHumanTaskRefsInTransaction(tx, preparedRefs);
              },
              beforeCommit: async (tx, finalTask, previousTask) => {
                if (finalTask.remoteId !== previousTask.remoteId)
                  await assertTaskSetupRepositoryReady(tx, finalTask);
                await recordHumanTaskAction(tx, {
                  taskId: input.taskId,
                  userId: ctx.session.user.id,
                });

                if (input.baseBranch !== undefined && previousTask.codeTarget !== null)
                  throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: `Task ${String(previousTask.number)} follows PR branch ${previousTask.codeTarget.branch}, so its base branch stays ${previousTask.codeTarget.baseBranch}`,
                  });
                if (finalTask.textSeq > previousTask.textSeq) {
                  await markTaskSeen(tx, {
                    userId: ctx.session.user.id,
                    taskId: finalTask.id,
                    seq: finalTask.textSeq,
                    textSeq: finalTask.textSeq,
                  });
                  marked.seenSeq = finalTask.textSeq;
                }
                if (
                  observedText &&
                  (observedText.brief !== previousTask.brief ||
                    observedText.content !== previousTask.content)
                )
                  throw new NormalWorkPreparationChangedError();
                if (preparedRefs)
                  attachmentNotices = await applyDirectHumanTaskRefsInTransaction(tx, {
                    prepared: preparedRefs,
                    taskId: input.taskId,
                    emitted,
                  });
                if (!editsText) return;
                await reconcileSetupTaskUploadsInTransaction(tx, {
                  projectId: finalTask.projectId,
                  taskId: input.taskId,
                  previousFields: setupMarkdownFields(previousTask),
                  nextFields: setupMarkdownFields(finalTask),
                  ownedUploadIds: input.uploadIds,
                });
              },
            },
          ),
        );
        await emitted.publish(ctx.db);
        await dispatchDocumentAttachmentNotices(ctx.db, attachmentNotices);
        await requestArmedChildStart(ctx.db, updated);
        return {
          ...taskMutationResponse(updated),
          seenSeq: marked.seenSeq,
          repositoryPairRevision: pairChanged ? version : null,
        };
      } catch (error) {
        if (error instanceof NormalWorkPreparationChangedError)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Task setup changed while the edit was applied",
            cause: error,
          });
        if (
          error instanceof SetupTaskMutationRejectedError ||
          (error instanceof Error && error.name === "SetupTaskMutationRejectedError")
        ) {
          const reason =
            error instanceof SetupTaskMutationRejectedError ? error.reason : "invalid_edit";
          throw new TRPCError({
            code:
              reason === "not_found"
                ? "NOT_FOUND"
                : reason === "conflict"
                  ? "CONFLICT"
                  : reason === "immutable_code_target"
                    ? "PRECONDITION_FAILED"
                    : "BAD_REQUEST",
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    }),

  /**
   * Set a not-yet-started task's identity: kind (regular, goal or collab), its
   * workflow and its product, in one write (the setup view's Type and Workflow
   * controls). Gated to setup; Manager tasks, structural children (goal or
   * collab children), provider conversations and PR-following tasks keep
   * their identity. A goal needs Code and a collab is Other; a regular task
   * keeps its product unless `deliverable` says otherwise. Execution policy,
   * plan approval, base branch, dev server and validation effort follow the
   * new identity. Without `workflowId`, regular and goal take the first
   * workflow of that kind (null when the project has none); collab requires
   * one. Never re-creates the task; a refusal leaves the row untouched.
   */
  setTaskKind: protectedProcedure
    .input(
      z
        .object({
          projectId: z.string().min(1),
          taskId: z.string().min(1),
          kind: z.enum(["regular", "goal", "collab"]),
          // The workflow the picker chose. Must resolve to `kind`; absent, the
          // project's first workflow of that kind is used (regular/goal only).
          workflowId: z.string().min(1).optional(),
          deliverable: taskDeliverableSchema.optional(),
          expectedCardChangeSeq: z.number().int().nonnegative().optional(),
          remoteId: z.string().min(1).optional(),
          baseBranch: z.string().max(256).optional(),
        })
        .refine((input) => input.kind !== "collab" || input.workflowId !== undefined, {
          message: "A collab task needs a collab workflow",
          path: ["workflowId"],
        }),
    )
    .mutation(async ({ ctx, input }) => {
      await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const existing = await ctx.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      if (!existing[0]) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      const { value: updated } = await commitOptionalTaskCardMutation(
        ctx.db,
        {
          beforeTaskLock: (tx) => lockNormalTaskCreation(tx, input.projectId),
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
        },
        async (tx) => {
          const rows = await tx
            .select()
            .from(tasks)
            .where(
              and(
                taskVisibleToUserSql(ctx.session.user.id),
                eq(tasks.id, input.taskId),
                eq(tasks.projectId, input.projectId),
              ),
            )
            .limit(1)
            .for(TASK_ROW_LOCK);
          const task = rows[0];
          if (!task) {
            throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          }
          const state = await resolveTaskState(tx, task.id);
          if (state?.phase !== "setup") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Task is in ${state?.phase ?? "an unknown phase"}; its kind can only change during setup`,
            });
          }
          if (
            !canEditTaskIdentity({
              kind: task.kind,
              phase: state.phase,
              goalTaskId: task.goalTaskId,
              parentTaskId: task.parentTaskId,
              integrationOriginChannelKey: task.integrationOriginChannelKey,
            })
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Cannot change the kind of this ${task.kind} task`,
            });
          }
          if (task.codeTarget !== null) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Task ${String(task.number)} follows PR branch ${task.codeTarget.branch}, so it stays a Code task`,
            });
          }
          const currentDeliverable = task.deliveryCode === "required" ? "code" : "answer";
          if (
            input.kind === "goal" &&
            input.deliverable === undefined &&
            currentDeliverable === "answer"
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Answer tasks cannot be changed to goals",
            });
          }
          if (input.kind === "goal" && input.deliverable === "answer") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Goal tasks require a code deliverable",
            });
          }
          if (input.kind === "collab" && input.deliverable === "code") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Collab workflows require an answer deliverable",
            });
          }
          const deliverable =
            input.kind === "goal"
              ? "code"
              : input.kind === "collab"
                ? "answer"
                : (input.deliverable ?? currentDeliverable);
          // Readiness gates only an Other → Code change; an existing Code
          // draft may change workflow on a disconnected repository.
          const pair = await setupRepositoryPatch(
            tx,
            task,
            input,
            deliverable === "code" ? "required" : "not_required",
          );
          if (pair.remoteId !== task.remoteId)
            await assertTaskSetupRepositoryReady(tx, {
              ...task,
              ...pair,
              deliveryCode: deliverable === "code" ? "required" : "not_required",
            });
          // Resolve candidates by stored identity, not "non-goal": collab is a
          // distinct workflow kind and must never become a regular task's default.
          // Lock and revalidate each candidate before writing so an identity flip
          // cannot race this kind/workflow pairing update.
          let nextWorkflowId: string | null = null;
          if (input.workflowId !== undefined) {
            const workflow = await lockWorkflowForKind(tx, input.workflowId, "share");
            if (!workflow || workflow.projectId !== input.projectId) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Workflow ${input.workflowId} is not in this project`,
              });
            }
            if (workflow.deletedAt !== null) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Workflow ${workflow.name} is archived`,
              });
            }
            const workflowKind = resolveGeneralTaskKindForWorkflow(workflow);
            if (workflowKind !== input.kind) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Workflow ${workflow.name} is a ${workflowKind} workflow, not a ${input.kind} workflow`,
              });
            }
            nextWorkflowId = workflow.id;
          } else {
            const candidateRows = await tx
              .select({ id: workflows.id })
              .from(workflows)
              .where(
                and(
                  eq(workflows.projectId, input.projectId),
                  isNull(workflows.deletedAt),
                  eq(workflows.isGoalWorkflow, input.kind === "goal"),
                  eq(workflows.isManagerWorkflow, false),
                  eq(workflows.isCollabWorkflow, false),
                ),
              )
              .orderBy(asc(workflows.position), asc(workflows.createdAt));
            for (const candidate of candidateRows) {
              const workflow = await lockWorkflowForKind(tx, candidate.id, "share");
              if (
                workflow?.projectId === input.projectId &&
                workflow.deletedAt === null &&
                resolveGeneralTaskKindForWorkflow(workflow) === input.kind
              ) {
                nextWorkflowId = workflow.id;
                break;
              }
            }
          }
          const policy = taskPolicyForKindChange(task, {
            kind: input.kind,
            product: deliverable === "code" ? "code" : "other",
          });
          // Other lands as a regular or collab task, both of which validate,
          // so only the code-only options are cleared.
          const answerFields =
            deliverable === "answer" ? { baseBranch: null, runDevServer: false } : {};
          // The preference applies to a new kind or workflow; a product
          // toggle on the same workflow keeps the task's chosen effort.
          const preferredEffort =
            input.kind === task.kind && nextWorkflowId === task.workflowId
              ? null
              : await preferredValidationEffort(tx, {
                  userId: ctx.session.user.id,
                  taskId: task.id,
                  kind: input.kind,
                  deliveryCode: policy.deliveryCode,
                  currentEffort: task.validationEffort,
                  workflowId: nextWorkflowId,
                });
          // A collab's child-workflow keys (standard + goal, own + linked
          // projects) and a goal's (own standard only) are different policies:
          // entering or leaving collab starts from a clean policy. goal↔regular
          // keeps them.
          const resetsChildPolicy =
            input.kind !== task.kind && (input.kind === "collab" || task.kind === "collab");
          const childPolicyReset = resetsChildPolicy
            ? {
                workerAgentOverrides: (() => {
                  const kept = Object.fromEntries(
                    Object.entries(task.workerAgentOverrides ?? {}).filter(
                      ([key]) => !isChildConfigKey(key),
                    ),
                  );
                  return Object.keys(kept).length > 0 ? kept : null;
                })(),
                goalChildValidationEffort: null,
              }
            : {};
          await tx
            .update(tasks)
            .set({
              kind: input.kind,
              workflowId: nextWorkflowId,
              ...childPolicyReset,
              ...policy,
              ...answerFields,
              ...pair,
              ...(preferredEffort !== null
                ? {
                    validationEffort: preferredEffort,
                    automaticReverificationCutoffValidationNumber: null,
                  }
                : {}),
            })
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)));
          if (
            task.kind === "goal" &&
            (input.kind !== task.kind ||
              pair.remoteId !== task.remoteId ||
              pair.baseBranch !== task.baseBranch)
          )
            await revokeGoalBaseProvisionIntent(tx, task.id, ctx.session.user.id);
          await recordHumanTaskAction(tx, { taskId: input.taskId, userId: ctx.session.user.id });
          const updatedRows = await tx
            .select()
            .from(tasks)
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1);
          return { changed: true, value: updatedRows[0] ?? task };
        },
      );
      return taskMutationResponse(updated);
    }),

  /**
   * Reassign a setup task's owner: the account member it runs as. Moves
   * `tasks.created_by` and the `owner` participant row together; the previous
   * owner stays a participant. Same reach as the other setup identity edits:
   * any member who can see the task, only while it is in setup.
   *
   * Lock order is the new owner's membership (`FOR SHARE`), then the task — the
   * order `member.remove` takes — so a concurrent removal either commits first
   * and the reassignment is refused, or waits for it.
   */
  setOwner: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        userId: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actorId = ctx.session.user.id;
      const project = await getProjectForUser(ctx.db, actorId, input.projectId);
      const visible = and(
        taskVisibleToUserSql(actorId),
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
      );
      const [existing] = await ctx.db.select({ id: tasks.id }).from(tasks).where(visible).limit(1);
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      const result = await commitOptionalTaskCardMutation(
        ctx.db,
        {
          taskId: input.taskId,
          projectId: input.projectId,
          writerKind: "task",
          entitySources: ["tasks.created_by", "task_participants"],
          signals: [{ tag: "taskChanged" }, { tag: "taskListChanged" }],
          beforeTaskLock: async (tx) => {
            const [member] = await tx
              .select({ id: members.id })
              .from(members)
              .where(
                and(
                  eq(members.organizationId, project.accountId),
                  eq(members.userId, input.userId),
                ),
              )
              .limit(1)
              .for("share");
            if (!member)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "The new owner is not a member of this organization",
              });
          },
        },
        async (tx) => {
          const [task] = await tx.select().from(tasks).where(visible).limit(1).for(TASK_ROW_LOCK);
          if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
          const state = await resolveTaskState(tx, task.id);
          if (state?.phase !== "setup") {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Task is in ${state?.phase ?? "an unknown phase"}; its owner can only change during setup`,
            });
          }
          if (
            !canEditTaskIdentity({
              kind: task.kind,
              phase: state.phase,
              goalTaskId: task.goalTaskId,
              parentTaskId: task.parentTaskId,
              integrationOriginChannelKey: task.integrationOriginChannelKey,
            })
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Cannot change the owner of this ${task.kind} task`,
            });
          }
          if (task.createdBy === input.userId) return { changed: false, value: undefined };
          await tx.update(tasks).set({ createdBy: input.userId }).where(eq(tasks.id, task.id));
          OwnerContext.bound(tx)?.patch(tx, "task", task.id, { createdBy: input.userId });
          await tx
            .insert(taskParticipants)
            .values({ taskId: task.id, userId: input.userId, role: "owner" })
            .onConflictDoUpdate({
              target: [taskParticipants.taskId, taskParticipants.userId],
              set: { role: "owner" },
            });
          await tx
            .update(taskParticipants)
            .set({ role: "participant" })
            .where(
              and(
                eq(taskParticipants.taskId, task.id),
                eq(taskParticipants.userId, task.createdBy),
              ),
            );
          await recordHumanTaskAction(tx, {
            taskId: task.id,
            userId: actorId,
            task: { id: task.id, createdBy: input.userId },
          });
          return { changed: true, value: undefined };
        },
      );
      return { changed: result.changed };
    }),

  /**
   * Rebase a running goal branch onto a proposed base, then persist that base
   * after the runtime accepts the request. Unlike `update`'s `baseBranch` edit
   * (regular tasks, `created`-only), this is a post-start operation on a `goal`
   * task. Goal-only; ownership-checked. Runtime/repository/delivery failures
   * leave the persisted base untouched.
   */
  amendGoalBase: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        requestId: z.uuid().optional(),
        // Empty string clears the override (falls back to project.defaultBranch).
        baseBranch: z.string().max(256),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const project = await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(
          and(
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.id, input.taskId),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      const task = rows[0];
      if (!task) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (task.codeTarget !== null)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Task ${String(task.number)} follows PR branch ${task.codeTarget.branch}, so its base branch stays ${task.codeTarget.baseBranch}`,
        });
      if (task.kind !== "goal") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `This is a ${task.kind} task; only goal tasks can amend their base branch`,
        });
      }
      const { task: updatedTask, baseBranch } = await commitGitSync(ctx.db, {
        project,
        task,
        userId: ctx.session.user.id,
        proposedBaseBranch: input.baseBranch.trim() || null,
        requestId: input.requestId,
      });
      return { ...taskMutationResponse(updatedTask), rebaseRequested: true as const, baseBranch };
    }),

  getPendingPlan: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        return null;
      }
      return resolvePendingPlan(ctx.db, input.taskId);
    }),

  getPreviousPlan: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        return null;
      }
      return resolvePreviousPlan(ctx.db, input.taskId);
    }),

  getPendingUserQuestion: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) return null;
      // Visibility is project-wide: any user with project access sees the
      // open ask_user question. The targetUser is returned so the panel can
      // display "asking @user_<target>" — answer attribution still follows
      // whoever actually clicks Submit (see answerUserQuestion mutation).
      return resolvePendingUserQuestion(ctx.db, input.taskId);
    }),

  // POST only: current proof is for this explicit open, never a cacheable task field.
  resolveHistoricalCommitLink: protectedProcedure
    .input(
      z.strictObject({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        remoteId: z.string().min(1),
        artifactId: z.string().min(1),
        sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if ((ctx.requestCallCount ?? 1) !== 1) return null;
      const userId = ctx.session.user.id;
      const { taskId, projectId, remoteId, sha } = input;
      const { accountId, task, membershipId } = await getTaskForUser(ctx.db, userId, taskId);
      if (task.projectId !== projectId || task.remoteId !== remoteId) return null;
      const evidence = await historicalCommitEvidence(ctx.db, input);
      if (!evidence) return null;
      const source = await currentHistoricalRepositorySource(
        ctx.db,
        { accountId, projectId, taskId, userId, membershipId },
        evidence.frozen,
        async (tx) => {
          const current = await getTaskForUser(tx, userId, taskId);
          return (
            current.accountId === accountId &&
            current.membershipId === membershipId &&
            current.task.projectId === projectId &&
            current.task.remoteId === remoteId &&
            current.task.cardChangeSeq === task.cardChangeSeq &&
            isDeepStrictEqual(evidence, await historicalCommitEvidence(tx, input))
          );
        },
      );
      if (!source || /\.git$/i.test(source.repoUrl)) return null;
      return commitUrlFor(source.gitProvider, source.repoUrl, sha);
    }),

  resolveHistoricalBranchLink: protectedProcedure
    .input(
      z.union([
        z.strictObject({ taskId: z.string().min(1), artifactId: z.string().min(1) }),
        z.strictObject({ taskId: z.string().min(1), eventId: z.string().min(1) }),
      ]),
    )
    .mutation(async ({ ctx, input }) => {
      if ((ctx.requestCallCount ?? 1) !== 1) return null;
      const userId = ctx.session.user.id;
      const { taskId } = input;
      const { accountId, task, membershipId } = await getTaskForUser(ctx.db, userId, taskId);
      const source = await currentHistoricalBranchArtifactSource(
        ctx.db,
        { accountId, projectId: task.projectId, taskId, userId, membershipId },
        input,
      );
      // The proof supplies a web base. Never strip a second clone suffix
      // and accidentally route a literal repository name to its sibling.
      if (!source || /\.git$/i.test(source.repoUrl)) return null;
      const current = await getTaskForUser(ctx.db, userId, taskId);
      if (
        current.accountId !== accountId ||
        current.membershipId !== membershipId ||
        current.task.projectId !== task.projectId ||
        current.task.remoteId !== task.remoteId
      )
        return null;
      return branchUrlFor(source.gitProvider, source.repoUrl, source.branch);
    }),

  listArtifacts: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        return [];
      }
      const rows = await ctx.db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, input.taskId))
        .orderBy(desc(artifacts.createdAt));
      const projected: typeof rows = [];
      for (const row of rows)
        projected.push(await projectHandoffArtifact(ctx.db, row, ctx.session.user.id));
      return projected;
    }),

  /**
   * Fetch a single artifact by id, scoped to the project + task for access
   * control. Used by `DiffDrawerStack` to lazily load commit refData when
   * the user clicks a commit artifact in the chat transcript.
   */
  getArtifact: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        artifactId: z.string().min(1),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) return null;
      const rows = await ctx.db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.id, input.artifactId), eq(artifacts.taskId, input.taskId)))
        .limit(1);
      return rows[0] ? projectHandoffArtifact(ctx.db, rows[0], ctx.session.user.id) : null;
    }),

  /** Resolve an artifact sequence across the authorized project. */
  /**
   * One validation target — a Plan revision or a Result attempt — with every
   * pass that reviewed it and their findings, for the findings drawer's tabs.
   * Selected by a pass (the drawer opened from a chat row or a chip lands on
   * that pass's tab) or by the target itself (the sidebar summary lands on
   * `All`). `all` is the target's findings collapsed by lineage: a successor
   * reported by a re-verification hides the original it supersedes, so the
   * list reads as the target's current findings rather than every pass's.
   */
  getValidationTarget: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        selector: z.union([
          z.object({ validationId: z.string().min(1) }).strict(),
          z.object({ kind: z.literal("plan"), planId: z.string().min(1) }).strict(),
          z.object({ kind: z.literal("result"), attemptId: z.string().min(1).nullable() }).strict(),
        ]),
      }),
    )
    .query(({ ctx, input }) =>
      ctx.db.transaction(
        async (tx) => {
          const readDb = tx as typeof ctx.db & typeof tx;
          await getProjectForUser(readDb, ctx.session.user.id, input.projectId);
          const [task] = await readDb
            .select({
              projectId: tasks.projectId,
              projectSlug: projects.slug,
              viewVersion: tasks.cardChangeSeq,
            })
            .from(tasks)
            .innerJoin(projects, eq(projects.id, tasks.projectId))
            .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
            .limit(1);
          if (task?.projectId !== input.projectId || task.viewVersion === null) return null;

          let target:
            | { kind: "plan"; planId: string | null }
            | { kind: "result"; attemptId: string | null };
          let selectedValidationId: string | null = null;
          if ("validationId" in input.selector) {
            const [pass] = await readDb
              .select({
                id: validations.id,
                kind: validations.kind,
                planId: validations.planId,
                attemptId: validations.attemptId,
              })
              .from(validations)
              .where(
                and(
                  eq(validations.id, input.selector.validationId),
                  eq(validations.taskId, input.taskId),
                ),
              )
              .limit(1);
            if (!pass) return null;
            selectedValidationId = pass.id;
            target =
              pass.kind === "plan"
                ? { kind: "plan", planId: pass.planId }
                : { kind: "result", attemptId: pass.attemptId };
          } else {
            target = input.selector;
          }
          // A selector names one revision or attempt but scopes the whole PLAN
          // CYCLE or RESULT: a later revision's or attempt's pass resolves findings
          // an earlier one's pass reported, so the report of one alone would show
          // a resolution with nothing resolved.
          const planCycle =
            target.kind === "plan" && target.planId !== null
              ? await readDb
                  .select({ cycle: plans.cycle, number: taskPlanCycleClaims.number })
                  .from(plans)
                  .innerJoin(
                    taskPlanCycleClaims,
                    and(
                      eq(taskPlanCycleClaims.taskId, plans.taskId),
                      eq(taskPlanCycleClaims.cycle, plans.cycle),
                    ),
                  )
                  .where(and(eq(plans.id, target.planId), eq(plans.taskId, input.taskId)))
                  .limit(1)
                  .then((rows) => rows[0] ?? null)
              : null;
          const result =
            target.kind === "result" && target.attemptId !== null
              ? await readDb
                  .select({ id: taskResults.id, number: taskResults.number })
                  .from(resultAttempts)
                  .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
                  .where(
                    and(
                      eq(resultAttempts.id, target.attemptId),
                      eq(resultAttempts.taskId, input.taskId),
                      eq(resultAttempts.projectId, input.projectId),
                    ),
                  )
                  .limit(1)
                  .then((rows) => rows[0] ?? null)
              : null;
          if (target.kind === "result" && target.attemptId !== null && result === null) return null;

          const targetPredicate =
            target.kind === "plan"
              ? planCycle === null
                ? isNull(validations.planId)
                : inArray(
                    validations.planId,
                    readDb
                      .select({ id: plans.id })
                      .from(plans)
                      .where(and(eq(plans.taskId, input.taskId), eq(plans.cycle, planCycle.cycle))),
                  )
              : result === null
                ? isNull(validations.attemptId)
                : inArray(
                    validations.attemptId,
                    readDb
                      .select({ id: resultAttempts.id })
                      .from(resultAttempts)
                      .where(eq(resultAttempts.resultId, result.id)),
                  );
          const passRows = await readDb
            .select({
              id: validations.id,
              number: validations.number,
              attempt: validations.attempt,
              purpose: validations.purpose,
              status: validations.status,
              completedAt: validations.completedAt,
              summary: validations.result,
            })
            .from(validations)
            .where(
              and(
                eq(validations.taskId, input.taskId),
                eq(validations.kind, target.kind),
                targetPredicate,
              ),
            )
            .orderBy(asc(validations.number));
          const findings = await findingViews(readDb, {
            validationIds: passRows.map((pass) => pass.id),
          });
          // Latest finding per lineage: the views arrive in pass order, so the
          // last row seen for a root is the newest successor.
          const latestByRoot = new Map<string, FindingView>();
          for (const finding of findings) {
            latestByRoot.set(finding.lineageRootFindingId, finding);
          }
          const severityOrder = { BLOCKER: 0, MAJOR: 1, MINOR: 2 } as const;
          const all = [...latestByRoot.values()].sort(
            (a, b) =>
              Number(a.status !== "open") - Number(b.status !== "open") ||
              severityOrder[a.severity] - severityOrder[b.severity] ||
              a.ref.localeCompare(b.ref),
          );

          const label =
            target.kind === "plan"
              ? planCycle
                ? formatPlanRef(task.projectSlug, planCycle.number)
                : "Plan"
              : result
                ? formatResultRef(task.projectSlug, result.number)
                : "Result";
          const canActOnFindings = await taskAcceptsFindingOwnerActions(readDb, input.taskId);
          return {
            viewVersion: task.viewVersion,
            target: {
              kind: target.kind,
              label,
              canActOnFindings,
              // A Result's review lives in its Result drawer; these are what the
              // findings body hands over when it gets a Result target.
              resultId: result?.id ?? null,
              attemptId: target.kind === "result" ? target.attemptId : null,
            },
            passes: passRows.map((pass) => ({
              id: pass.id,
              number: pass.number,
              attempt: pass.attempt,
              purpose: pass.purpose,
              status: pass.status,
              completedAt: pass.completedAt,
              // A member's cancel stores its reason as the pass result; it is
              // no validator report, and nothing failed to explain.
              summary:
                pass.status === "cancelled" &&
                pass.summary !== null &&
                isMemberValidationCancellation({ reason: pass.summary })
                  ? null
                  : pass.summary,
              findings: findings.filter((finding) => finding.validationId === pass.id),
            })),
            all,
            selectedValidationId,
          };
        },
        { isolationLevel: "repeatable read" },
      ),
    ),

  listAgents: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        return [];
      }
      return resolveAgents(ctx.db, input.taskId);
    }),

  /**
   * Slack display names for the `<@U…>` mentions a transcript is showing.
   *
   * Read at RENDER time, never written into an event: a name baked into a
   * persisted event payload would sit in every reader's IndexedDB
   * journal and go on naming somebody by a handle they dropped months ago. Same
   * discipline `slackChannelName` follows, and the same degradation — an id with
   * no cached name is simply absent from the answer and renders encoded.
   *
   * Scoped through the viewer's accessible task channel, or the task's frozen
   * origin when no channel is specified. A project may hold bindings to two
   * Slack installations, and a name cached for `U04ABC` in one workspace is a
   * different person in the other.
   *
   * The ids come from the client, which is what makes the query lazy — a
   * transcript with no Slack mentions costs nothing. They are ids of people
   * already speaking or being spoken about in a conversation this member can
   * read, and the answer is a display name and nothing else.
   */
  slackMentionNames: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        channelId: z.string().optional(),
        ids: z
          .array(z.string().regex(/^[UW][A-Z0-9]{1,20}$/))
          .max(SLACK_MENTION_LOOKUP_MAX)
          .default([]),
      }),
    )
    .query(async ({ ctx, input }): Promise<Record<string, string>> => {
      if (input.ids.length === 0) return {};
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      if (input.channelId !== undefined) {
        if (!z.uuid().safeParse(input.channelId).success) return {};
        return readSlackChannelMentionNames(ctx.db, {
          ...input,
          channelId: input.channelId,
          viewerUserId: ctx.session.user.id,
        });
      }
      const context = await loadSlackOriginBindingContext(
        ctx.db,
        input.taskId,
        ctx.session.user.id,
      );
      if (context?.project.id !== input.projectId) return {};
      const names = await readEntityNamesForIds(ctx.db, {
        accountIntegrationId: context.integration.id,
        kind: "user",
        externalIds: input.ids,
      });
      return Object.fromEntries(names);
    }),

  sidebarContext: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const trow = (
        await ctx.db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1)
      )[0];
      if (trow?.projectId !== input.projectId) return null;
      return resolveSidebarContext(ctx.db, project, trow, ctx.session.user.id);
    }),

  snapshot: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const project = await getMetadataProject(ctx.db, ctx.session.user.id, input.projectId);
      const trow = (
        await ctx.db
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1)
      )[0];
      if (trow?.projectId !== input.projectId) return null;
      return resolveTaskSnapshot(ctx.db, project, trow, ctx.session.user.id);
    }),

  listTodos: protectedProcedure
    .input(z.object({ projectId: z.string().min(1), taskId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trow = (
        await ctx.db
          .select({ id: tasks.id, projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
          .limit(1)
      )[0];

      if (trow?.projectId !== input.projectId) return [];

      return resolveTodos(ctx.db, input.taskId);
    }),

  loadPreviousSession: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        beforeEventId: z.string().min(1),
        /** The caller's task-chat verbosity. An explicit input, not a server-side
         *  re-read, for the same reason the socket takes it from the query string:
         *  the two must agree exactly. Safe as an input here where it would not be
         *  on `task.snapshot` — this is an imperative `.fetch` with no shared
         *  react-query cache entry to fragment. */
        verbose: z.boolean(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const trows = await ctx.db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, input.taskId), taskVisibleToUserSql(ctx.session.user.id)))
        .limit(1);
      const task = trows[0];
      if (task?.projectId !== input.projectId) {
        return [];
      }

      // Find the previous ConversationReset event to scope to one session
      const prevResetRows = await ctx.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(
            eq(events.taskId, input.taskId),
            eq(events.eventType, "ConversationReset"),
            lt(events.id, input.beforeEventId),
          ),
        )
        .orderBy(desc(events.id))
        .limit(1);
      const floorId = prevResetRows[0]?.id ?? null;

      // Internal document rows are excluded here, before LIMIT, so they never
      // spend the page cap.
      const conditions = [
        eq(events.taskId, input.taskId),
        lt(events.id, input.beforeEventId),
        excludeInternalTaskEventsWhere(),
      ];
      if (floorId) {
        conditions.push(gte(events.id, floorId));
      }
      const visible = verbosityWhere(input.verbose ? "verbose" : "concise");
      if (visible) {
        conditions.push(visible);
      }

      // The same collapse `/ws/ui` applies, scoped to the SAME window. Without
      // it the 2000-row cap below is spent on machine churn — the runtime emits
      // one `working` AgentStateChanged per tool call, and they are the large
      // majority of a working session's rows — and the conversation this page
      // exists to show falls off the end of the limit.
      //
      // The window, not the whole task: `max(id)` over a wider range can name a
      // row above `beforeEventId`, which would suppress every row inside the
      // page and return nothing for that agent.
      //
      // Latest-only working retention: a finished session never feeds the live
      // status fold, so the rows catch-up keeps for it would only spend the cap.
      const collapsed = await loadCollapsedReplayFilter(ctx.db, input.taskId, and(...conditions), {
        workingRetention: "latest",
      });
      if (collapsed.where) {
        conditions.push(collapsed.where);
      }

      const rows = await ctx.db
        .select()
        .from(events)
        .where(and(...conditions))
        .orderBy(asc(events.id))
        .limit(2000);

      return (await projectHandoffEvents(ctx.db, rows, ctx.session.user.id)).flatMap(
        (r) => uiEventWireFromRowOrNull(r, PREVIOUS_SESSION_WIRE_CAPABILITIES) ?? [],
      );
    }),
});

/**
 * A draft its creator just wrote starts out seen by them. Returns the seen seq,
 * which the create mutations hand back so the creator's open sidebar can patch
 * its `taskSeen.list` cache.
 */
async function markCreatorSeen(
  db: AppDb,
  userId: string,
  task: { id: string; textSeq: number },
): Promise<number> {
  await markTaskSeen(db, { userId, taskId: task.id, seq: task.textSeq, textSeq: task.textSeq });
  return task.textSeq;
}

/**
 * Previous-session history is not schema-parsed or merged into the event
 * journal, and client code that predates a kind skips it when mapping, so
 * cross-task rows are safe for every tab.
 */
const PREVIOUS_SESSION_WIRE_CAPABILITIES = { boundFeedback: false, crossTaskKinds: true };

export const taskRouter = router({
  repositorySetup: protectedProcedure
    .input(repositorySetupInput)
    .query(({ ctx, input }) => repositorySetup(ctx.db, ctx.session.user.id, input)),
  channels: router({
    list: protectedProcedure
      .input(z.strictObject({ taskId: z.string().min(1) }))
      .query(({ ctx, input }) => listHumanTaskChannels(ctx.db, ctx.session.user.id, input.taskId)),
  }),
  detachChannel: protectedProcedure
    .input(z.strictObject({ taskId: z.string().min(1), channelId: z.uuid() }))
    .mutation(({ ctx, input }) =>
      detachTaskChannel(ctx.db, {
        ...input,
        actorUserId: ctx.session.user.id,
      }),
    ),
  ...taskCrudRouter._def.procedures,
  ...taskOrchestrationRouter._def.procedures,
  ...taskHeavySlicesRouter._def.procedures,
  ...taskLabelingRouter._def.procedures,
});
