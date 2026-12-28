import { seedPublicationMemo } from "@/server/scheduler/dispatch-collection";
import { lockTaskBatch } from "@/server/task-state/task-batch-locks";
import { browserPublications } from "@/server/replica/browser";
import {
  memoizeInPublicationBatch,
  appendPublicationTail,
  currentPublicationBatch,
  joinPublicationTail,
} from "@/server/replica/publication-batch";
import { taskEntitySchema, type TaskEntity } from "@/lib/task-state/entity";
import type { TaskEntitySnapshot } from "@/server/task-state/entity-store";
import { publishUserSignalLocal } from "@/server/ui/user-hub";
import { asc, and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { dbCauseSuffix } from "@/server/db/error";
import { members, projects, runtimes, taskChildAdmissions, tasks } from "@/server/db/schema";
import {
  hasAnyUserSubscribers,
  listConnectedUserAccounts,
  listConnectedUserIds,
  notifyFormerMembers,
  publishUserSignal,
  publishRuntimeUsageSignal,
  publishUserSignalInTransaction,
  publishUserSignalToUser,
} from "@/server/ui/user-hub";
import { collectNotices } from "@/server/notices/collect";
import { resolveTaskCard, type TaskSlice } from "@/server/engine/task-views";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx, SessionAuthority } from "@/server/runtime/session-authority";
import type { UserSignal } from "@/lib/user-event-wire";
import { taskCardWireFromProjection } from "@/server/task-state/card-projection";
import {
  createTaskEntityMutationBoundary,
  type TaskEntityMutationBoundary,
  type TaskEntityMutationCommit,
  type TaskEntityMutationSettlementProof,
  taskEntityMutationSettlementIncludes,
} from "@/server/task-state/entity-mutation";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  getProjectAndAccountForTask,
  publishTaskEntityMutationFrame,
  publishTaskEntityReread,
} from "@/server/task-state/entity-publication";

export { getProjectAndAccountForTask };
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";

// ---------------------------------------------------------------------------
// Signal template — variant tag only; projectId/taskId stamped at publish time
// ---------------------------------------------------------------------------

export type UserSignalTag =
  | "taskListChanged"
  | "taskChanged"
  | "todoChanged"
  | "agentChanged"
  | "planChanged"
  | "userQuestionChanged"
  | "validationChanged"
  | "taskStateChanged";

export interface UserSignalTemplate {
  tag: UserSignalTag;
}

/** Tags whose change can affect a left-nav task card
 *  (status / pending plan / pending user question / agent asking_user / title). */
const CARD_TAGS = new Set<UserSignalTag>([
  "taskChanged",
  "agentChanged",
  "planChanged",
  "todoChanged",
  "userQuestionChanged",
  "taskStateChanged",
]);

/** Whether these signals publish the task's left-nav card. */
export function publishesTaskCard(signals: readonly { tag: UserSignalTag }[]): boolean {
  return signals.some((signal) => CARD_TAGS.has(signal.tag));
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Fan-out helpers
// ---------------------------------------------------------------------------

export interface TaskMutationPublicationArgs {
  taskId: string;
  projectId?: string;
  signals: UserSignalTemplate[];
  /** Extra lazy slices that the coarse tags do not identify. */
  slices?: TaskSlice[];
  /** Exact owner sources override the compatibility mapping from legacy signal tags. */
  entitySources?: readonly TaskEntityDependencySource[];
}

const productionTaskEntityBoundaries = new WeakMap<object, TaskEntityMutationBoundary>();

/**
 * One production boundary per database handle in this module copy, with the real
 * frame publisher bound once. The store is process-wide; the boundary stays per
 * copy because its deferred-publication scope is this copy's AsyncLocalStorage.
 */
export function productionTaskEntityMutationBoundary(db?: AppDb): TaskEntityMutationBoundary {
  if (!db)
    return createTaskEntityMutationBoundary({
      store: getTaskEntityStore(),
      publish: (frame, root) => {
        if (!root) throw new Error("transaction boundary publication requires a committed root");
        return publishTaskEntityMutationFrame(root, frame);
      },
    });
  const key = db as object;
  const resident = productionTaskEntityBoundaries.get(key);
  if (resident !== undefined) return resident;
  const boundary = createTaskEntityMutationBoundary({
    db,
    store: getTaskEntityStore(),
    publish: (frame, root) => publishTaskEntityMutationFrame(root ?? db, frame),
  });
  productionTaskEntityBoundaries.set(key, boundary);
  return boundary;
}

export function entitySourcesForPublication(
  args: TaskMutationPublicationArgs,
): Set<TaskEntityDependencySource> {
  if (args.entitySources !== undefined) return new Set(args.entitySources);
  const sources = new Set<TaskEntityDependencySource>();
  let taskChanged = false;
  for (const signal of args.signals) {
    switch (signal.tag) {
      case "taskChanged":
        taskChanged = true;
        break;
      case "taskStateChanged":
        sources.add("reducer");
        break;
      case "agentChanged":
        sources.add("agents.live");
        sources.add("agents.detail");
        sources.add("agents.status");
        break;
      case "planChanged":
        sources.add("plans");
        break;
      case "todoChanged":
        sources.add("todos");
        break;
      case "userQuestionChanged":
        sources.add("todos.questions");
        break;
      case "validationChanged":
        sources.add("validations");
        break;
      case "taskListChanged":
        break;
    }
  }
  if (taskChanged && sources.size === 0) sources.add("tasks");
  for (const slice of args.slices ?? []) {
    switch (slice) {
      case "task":
        sources.add("tasks");
        break;
      case "taskState":
        sources.add("reducer");
        break;
      case "agents":
        sources.add("agents.detail");
        sources.add("agents.status");
        break;
      case "artifacts":
        sources.add("artifacts");
        break;
      case "plans":
        sources.add("plans.detail");
        break;
      case "todos":
        sources.add("todos.detail");
        break;
      case "usage":
        sources.add("agents.usage");
        break;
      case "runtime":
        sources.add("agents.detail");
        break;
      case "prStatuses":
        sources.add("artifacts.detail");
        break;
      case "validations":
        sources.add("validations.detail");
        break;
      case "results":
        sources.add("task_results");
        break;
      case "uncover":
        sources.add("journal.uncover");
        break;
      case "children":
        sources.add("tasks.goal_task");
        break;
    }
  }
  return sources;
}

/**
 * The collab task whose Children section lists this task: its `parent_task_id`
 * parent in the same project, or in another project through the child's
 * admission.
 */
async function orchestratingCollabParentId(
  tx: AppDbOrTx,
  childId: string,
  child: { parentTaskId: string | null; projectId: string },
): Promise<string | null> {
  if (child.parentTaskId === null) return null;
  const [parent] = await tx
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(and(eq(tasks.id, child.parentTaskId), eq(tasks.kind, "collab")))
    .limit(1);
  if (!parent) return null;
  if (parent.projectId === child.projectId) return parent.id;
  const [admission] = await tx
    .select({ id: taskChildAdmissions.id })
    .from(taskChildAdmissions)
    .where(
      and(
        eq(taskChildAdmissions.parentTaskIdentity, parent.id),
        eq(taskChildAdmissions.childTaskIdentity, childId),
        eq(taskChildAdmissions.sourceProjectIdentity, parent.projectId),
        eq(taskChildAdmissions.targetProjectIdentity, child.projectId),
      ),
    )
    .limit(1);
  return admission ? parent.id : null;
}

/**
 * Returns the task's captured post-image, when the capture produced one. A
 * capture that fails has no frame to send, so the open pages of every task it
 * already knows are told to read their entity again.
 */
async function settlePublishedTaskEntity(
  db: AppDb,
  taskId: string,
  sources: ReadonlySet<TaskEntityDependencySource>,
  authority: SessionAuthority | undefined,
): Promise<TaskEntitySnapshot["entity"] | undefined> {
  if (sources.size === 0) return undefined;
  const affectedTaskIds = new Set([taskId]);
  try {
    return await captureAndSettleTaskEntity(db, taskId, sources, authority, affectedTaskIds);
  } catch (error) {
    await publishTaskEntityReread(db, [...affectedTaskIds]);
    throw error;
  }
}

/** Adds each parent it publishes for to `affectedTaskIds` as soon as it is known. */
async function captureAndSettleTaskEntity(
  db: AppDb,
  taskId: string,
  sources: ReadonlySet<TaskEntityDependencySource>,
  authority: SessionAuthority | undefined,
  affectedTaskIds: Set<string>,
): Promise<TaskEntitySnapshot["entity"] | undefined> {
  const boundary = productionTaskEntityMutationBoundary(db);
  // Inside a committed group the settle below publishes the frames in it.
  const collect = currentPublicationBatch() === undefined;
  let commit: TaskEntityMutationCommit<null> | undefined;
  await runAuthorityBoundEffect(db, authority, async (authorityTx) => {
    const mutate = async (tx: Tx): Promise<TaskEntityMutationCommit<null>> => {
      const [child] = await tx
        .select({
          goalTaskId: tasks.goalTaskId,
          parentTaskId: tasks.parentTaskId,
          projectId: tasks.projectId,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1);
      if (child === undefined) return { value: null, installs: [] };

      const parentIds: string[] = [];
      if (sources.has("tasks") || sources.has("tasks.goal_task")) {
        const candidate = child.goalTaskId;
        if (candidate !== null) {
          const [goal] = await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, candidate),
                eq(tasks.projectId, child.projectId),
                eq(tasks.kind, "goal"),
              ),
            )
            .limit(1);
          if (goal) parentIds.push(goal.id);
        }
        // A parent already resolved as the goal above is not a collab.
        const collabParentId =
          child.parentTaskId !== null && parentIds.includes(child.parentTaskId)
            ? null
            : await orchestratingCollabParentId(tx, taskId, child);
        if (collabParentId !== null) parentIds.push(collabParentId);
      }
      for (const parentId of parentIds) affectedTaskIds.add(parentId);
      return boundary.captureCommittedBatchInTransaction(
        tx,
        [
          { taskId, sources },
          ...parentIds.map((parentId) => ({
            taskId: parentId,
            sources: ["tasks.goal_task" as const],
          })),
        ],
        { collect },
      );
    };
    commit = authorityTx === null ? await db.transaction(mutate) : await mutate(authorityTx as Tx);
  });
  if (commit === undefined) return undefined;
  const committed: TaskEntityMutationCommit<null> = commit;
  await boundary.settle(Promise.resolve(committed), [...affectedTaskIds]);
  return committed.installs.find((install) => install.snapshot.entity.id === taskId)?.snapshot
    .entity;
}

/**
 * Run an effect under the runtime's session fence when there is one.
 *
 * The effect receives the fenced transaction, or `null` when no authority was
 * passed. Anything inside that touches the database MUST use the handle it is
 * given. Reaching back to the root handle for a second transaction is the
 * starvation hazard: the fence
 * holds a connection while queueing for another. PGlite has exactly one, so it
 * waits on itself immediately; a pool wedges once `max` such blocks overlap, and
 * the fan-out escapes the fence it was supposed to run under either way.
 */
async function runAuthorityBoundEffect(
  db: AppDb,
  authority: SessionAuthority | undefined,
  effect: (tx: AppDbOrTx | null) => void | Promise<void>,
): Promise<void> {
  if (authority) {
    await authority.runFenced(db, async (tx) => {
      await effect(tx);
      return true;
    });
  } else {
    await effect(null);
  }
}

/** Publish on the fenced transaction when one is open, the root handle otherwise. */
function publishSignalBound(
  db: AppDb,
  tx: AppDbOrTx | null,
  accountId: string,
  signal: UserSignal,
): Promise<void> {
  return tx === null
    ? publishUserSignal(db, accountId, signal)
    : publishUserSignalInTransaction(tx, accountId, signal);
}

/**
 * The card wire for a committed task. A post-image the publication's own
 * capture just read (every card field, under the task lock) is used as is;
 * one that does not parse as a complete entity falls back to the card read.
 */
export async function committedTaskCard(
  db: AppDb,
  taskId: string,
  settled?: TaskEntitySnapshot["entity"],
): Promise<TaskEntity | null> {
  if (settled !== undefined) {
    const entity = taskEntitySchema.safeParse({ ...settled });
    if (entity.success) return taskCardWireFromProjection(entity.data);
  }
  const resolvedCard = await memoizeInPublicationBatch(`task-card:${taskId}`, () =>
    resolveTaskCard(db, taskId),
  );
  return resolvedCard === null ? null : taskCardWireFromProjection(resolvedCard);
}

/** A committed group's immutable card, read while its owner transaction held the task. */
export function seedCommittedTaskCard(tx: AppDbOrTx, card: TaskEntity): void {
  seedPublicationMemo(tx, `task-card:${card.id}`, card);
}

async function publishCommittedTaskSignals(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  context?: Tx | SessionAuthority,
  settled?: TaskEntitySnapshot["entity"],
): Promise<void> {
  const authority = context && "runFenced" in context ? context : undefined;
  if (!hasAnyUserSubscribers()) return;
  if (args.signals.length === 0) return;
  if (!("$client" in db)) return writeCommittedTaskSignals(db, args, authority, settled);
  return publishCommittedTaskSignalsOnRoot(db, args, authority, settled);
}

async function publishCommittedTaskSignalsOnRoot(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  authority?: SessionAuthority,
  settled?: TaskEntitySnapshot["entity"],
): Promise<void> {
  await writeCommittedTaskSignals(db, args, authority, settled).catch((err: Error) => {
    console.error(`[user-signals] publish failed${dbCauseSuffix(err)}:`, err);
  });
}

async function writeCommittedTaskSignals(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  authority?: SessionAuthority,
  settled?: TaskEntitySnapshot["entity"],
): Promise<void> {
  const resolved = await getProjectAndAccountForTask(db, args.taskId);
  if (!resolved) return;
  const { projectId, accountId } = resolved;
  const effectiveProjectId = args.projectId ?? projectId;

  if (args.signals.some((s) => s.tag === "taskListChanged")) {
    await runAuthorityBoundEffect(db, authority, (tx) =>
      publishSignalBound(db, tx, accountId, {
        type: "taskListChanged",
        projectId: effectiveProjectId,
      }),
    );
  }
  const publishesCard = publishesTaskCard(args.signals);
  if (publishesCard) {
    const card = await committedTaskCard(db, args.taskId, settled);
    await runAuthorityBoundEffect(db, authority, async (tx) => {
      await publishSignalBound(db, tx, accountId, {
        type: "taskCardChanged",
        projectId: effectiveProjectId,
        taskId: args.taskId,
        card,
      });
    });
  }
}

/**
 * Publish compatibility card/list signals after the entity boundary committed and published its
 * frame. The settlement proof prevents a postcommit caller from silently inventing a pre-image.
 */
export async function publishCommittedTaskMutation(
  db: AppDb,
  args: TaskMutationPublicationArgs & {
    settlement: TaskEntityMutationSettlementProof;
  },
  context?: Tx | SessionAuthority,
): Promise<void> {
  if (!taskEntityMutationSettlementIncludes(args.settlement, args.taskId)) {
    throw new Error(`task entity settlement does not include ${args.taskId}`);
  }
  // Deferred entries run after the outer commit. Session authority gates
  // durable mutation, not publication of a committed fact, so they drop it.
  if (
    deferPublication(`task mutation ${args.taskId}`, (root) =>
      publishCommittedTaskSignals(root, args),
    )
  ) {
    return;
  }
  if (!isAuthority(context) && appendTaskPublicationTail(db, args, false)) return;
  return publishCommittedTaskSignals(db, args, context);
}

function isAuthority(context: Tx | SessionAuthority | undefined): context is SessionAuthority {
  return context !== undefined && "runFenced" in context;
}

/**
 * Add entity sources to the task's coalesced tail in the ambient group,
 * without signals of their own and without starting a tail: they ride the
 * group's own publication for the task (the owner refill). False outside a
 * group, or after the task's tail ran.
 */
export function joinTaskPublicationTail(
  taskId: string,
  sources: readonly TaskEntityDependencySource[],
): boolean {
  const capture = entitySourcesForPublication({ taskId, signals: [], entitySources: sources });
  return joinPublicationTail(taskTailKey(taskId), (tail: TaskPublicationTail) => {
    for (const source of capture) tail.capture.add(source);
  });
}

const taskTailKey = (taskId: string) => `task-publication:${taskId}`;

interface TaskPublicationTail {
  db: AppDb;
  taskId: string;
  projectId?: string;
  capture: Set<TaskEntityDependencySource>;
  signals: Set<UserSignalTag>;
}

/**
 * Coalesce a task's committed publication into the group's one tail for that
 * task: the entity capture for the union of sources, then the card/list
 * signals once, after the group's frames and before its marker DELETE.
 * Fenced publications are never merged (their authority is per call).
 */
function appendTaskPublicationTail(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  capture: boolean,
): boolean {
  // The tail runs later: only a root handle outlives this call.
  if (!("$client" in db)) return false;
  const sources = capture ? entitySourcesForPublication(args) : undefined;
  return appendPublicationTail<TaskPublicationTail>(
    taskTailKey(args.taskId),
    () => ({ db, taskId: args.taskId, capture: new Set(), signals: new Set() }),
    (tail) => {
      tail.projectId ??= args.projectId;
      for (const source of sources ?? []) tail.capture.add(source);
      for (const signal of args.signals) tail.signals.add(signal.tag);
    },
    async (tail) => {
      const settled = await settlePublishedTaskEntity(
        tail.db,
        tail.taskId,
        tail.capture,
        undefined,
      );
      await publishCommittedTaskSignals(
        tail.db,
        {
          taskId: tail.taskId,
          ...(tail.projectId === undefined ? {} : { projectId: tail.projectId }),
          signals: [...tail.signals].map((tag) => ({ tag })),
        },
        undefined,
        settled,
      );
    },
  );
}

/**
 * Compatibility publication for owner writes that still bypass the entity boundary.
 *
 * A post-commit refill emits a gap summary covering all slices: ownership of
 * every intervening write is unknown. Use the boundary for precise publication
 * inside the write transaction.
 */
export async function publishCommittedTaskMutationWithoutPreImage(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  context?: Tx | SessionAuthority,
): Promise<void> {
  if (
    deferPublication(`task mutation ${args.taskId} (no pre-image)`, (root) =>
      publishWithoutPreImageNow(root, args),
    )
  ) {
    return;
  }
  return publishWithoutPreImageNow(db, args, context);
}

async function publishWithoutPreImageNow(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  context?: Tx | SessionAuthority,
): Promise<void> {
  const authority = isAuthority(context) ? context : undefined;
  if (authority === undefined && appendTaskPublicationTail(db, args, true)) return;
  const settled = await settlePublishedTaskEntity(
    db,
    args.taskId,
    entitySourcesForPublication(args),
    authority,
  );
  return publishCommittedTaskSignals(db, args, context, settled);
}

/**
 * Publish a committed owner write which did not allocate a task cursor in its
 * transaction. The post-commit boundary supplies the version used to fence the
 * lazy-slice invalidations, then the compatibility card signals follow it.
 */
export async function publishPostCommitTaskMutation(
  db: AppDb,
  args: TaskMutationPublicationArgs,
  authority?: SessionAuthority,
): Promise<void> {
  if (
    deferPublication(`post-commit task mutation ${args.taskId}`, (root) =>
      publishPostCommitTaskMutation(root, args),
    )
  ) {
    return;
  }
  const sources = [...entitySourcesForPublication(args)];
  if (sources.length > 0) {
    await publishTaskEntitySources(db, [{ taskId: args.taskId, sources }], authority);
  }
  await publishCommittedTaskSignals(db, args, authority);
}

/** Publish an already committed report. Session takeover cannot undo this fact. */
export async function publishRuntimeUsage(
  db: AppDb,
  signal: Extract<UserSignal, { type: "runtimeUsageChanged" }>,
): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  await publishRuntimeUsageSignal(db, signal);
}

export async function publishForRuntime(
  db: AppDb,
  runtimeId: string,
  authority?: SessionAuthority,
): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  try {
    const rows = await db
      .select({ accountId: runtimes.accountId })
      .from(runtimes)
      .where(eq(runtimes.id, runtimeId))
      .limit(1);
    const rt = rows[0];
    if (!rt) return;

    await runAuthorityBoundEffect(db, authority, (tx) =>
      publishSignalBound(db, tx, rt.accountId, { type: "runtimeChanged" }),
    );
  } catch (err) {
    console.error("[user-signals] publishForRuntime failed:", err);
  }
}

/** Publish a runtime resource change after its owner row or membership was removed. */
export async function publishRuntimeChangedToAccounts(
  db: AppDb,
  accountIds: Iterable<string>,
): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  try {
    for (const accountId of [...new Set(accountIds)].sort()) {
      await publishUserSignal(db, accountId, { type: "runtimeChanged" });
    }
  } catch (err) {
    console.error("[user-signals] runtimeChanged publish failed:", err);
  }
}

/**
 * Allocate task versions for a committed owner write which has no card cursor
 * of its own. Targets are locked in task-id order by the mutation boundary.
 */
/** A committed context event changes usage, not card conditions or lifecycle state. */
export async function publishTaskUsage(db: AppDb, taskId: string): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction((tx) => boundary.publishUsageInTransaction(tx, taskId)),
    [taskId],
  );
}

/**
 * Publish dependency sources whose owner writes already committed. A cold
 * pre-image already holds those writes, so impacted fields publish under a new
 * version even when they compare equal.
 */
export async function publishTaskEntitySources(
  db: AppDb,
  targets: readonly {
    taskId: string;
    sources: readonly TaskEntityDependencySource[];
  }[],
  authority?: SessionAuthority,
): Promise<void> {
  if (targets.length === 0) return;
  const taskIds = [...new Set(targets.map((target) => target.taskId))].sort();
  const boundary = productionTaskEntityMutationBoundary(db);
  let commit: TaskEntityMutationCommit<null> | undefined;
  await runAuthorityBoundEffect(db, authority, async (authorityTx) => {
    const mutate = async (tx: Tx): Promise<TaskEntityMutationCommit<null>> => {
      const existing = await lockTaskBatch(tx, taskIds);
      if (existing.length === 0) return { value: null, installs: [] };
      const existingIds = existing.map((task) => task.id);
      const existingSet = new Set(existingIds);
      return boundary.mutateBatchInTransaction(tx, existingIds, () =>
        Promise.resolve({
          value: null,
          targets: targets
            .filter((target) => existingSet.has(target.taskId))
            .map((target) => ({ ...target, committed: true })),
        }),
      );
    };
    commit = authorityTx === null ? await db.transaction(mutate) : await mutate(authorityTx as Tx);
  });
  if (commit !== undefined) await boundary.settle(Promise.resolve(commit), taskIds);
}

export async function publishProjectListChanged(
  db: AppDb,
  accountId: string,
  deletingProjectId?: string,
): Promise<void> {
  try {
    await publishUserSignal(db, accountId, { type: "projectListChanged" });
  } catch (err) {
    console.error("[user-signals] publishProjectListChanged failed:", err);
  }

  if (!deletingProjectId) return;
  try {
    await publishUserSignal(db, accountId, {
      type: "projectDeletionChanged",
      accountId,
      projectId: deletingProjectId,
    });
  } catch (err) {
    console.error("[user-signals] publishProjectDeletionChanged failed:", err);
  }
}

/**
 * After an account is gone its own signal admission fails. Former members
 * still connected under it hear directly; each one who belongs to another
 * account also hears there, where their organization list is read.
 */
export async function publishProjectListChangedToFormerMembers(
  db: AppDb,
  accountId: string,
  userIds: readonly string[],
): Promise<void> {
  try {
    await notifyFormerMembers(db, accountId, userIds);
  } catch (err) {
    console.error("[user-signals] notify former members failed:", err);
  }
  for (const userId of userIds) {
    try {
      const [remaining] = await db
        .select({ accountId: members.organizationId })
        .from(members)
        .where(eq(members.userId, userId))
        .orderBy(asc(members.position), asc(members.organizationId))
        .limit(1);
      if (remaining)
        await publishUserSignalToUser(db, remaining.accountId, userId, {
          type: "projectListChanged",
        });
    } catch (err) {
      console.error("[user-signals] publishProjectListChangedToFormerMembers failed:", err);
    }
  }
}

/**
 * Recompute and push global notices to every connected member of an account.
 *
 * One member changing their git email can create or clear a collision for other
 * members, so a change is account-wide news even though each payload is built
 * for one viewer — hence the per-user loop rather than a broadcast.
 *
 * TWO CONSTRAINTS, both about the connection pool (`db/client.ts`, POOL_MAX 20,
 * whose comment explains that awaiting a second connection while holding one
 * wedges the process with no deadlock detection):
 *
 *  1. Iterate SEQUENTIALLY. Each iteration runs `collectNotices` (two reads) and
 *     a publish that opens its own transaction, so `Promise.all` over a 25-member
 *     org would try to check out 25 connections at once.
 *  2. NEVER call this inside a `db.transaction`. `collectNotices` takes the root
 *     handle, so it would check out a second connection under the caller's.
 *     `NoticeContext.db` is typed `AppDb` to make that hard to do by accident.
 */
export async function publishNoticesToConnectedMembers(
  db: AppDb,
  accountId: string,
): Promise<void> {
  try {
    await browserPublications().publish(db, { type: "notices", accountId });
    const userIds = listConnectedUserIds(accountId);
    const issuedAt = new Date();
    for (const userId of userIds) {
      await pushNoticesToUser(db, accountId, userId, issuedAt, true);
    }
  } catch (err) {
    console.error("[user-signals] publishNoticesToConnectedMembers failed:", err);
  }
}

/**
 * Run `publishNoticesToConnectedMembers` for every account `userId` belongs to.
 * For a change to the user row itself (its login email), which can move that
 * user's notices and, through the effective git email, their peers'.
 * Sequential and outside any transaction, for the same pool reasons.
 */
export async function publishNoticesForUserAccounts(db: AppDb, userId: string): Promise<void> {
  try {
    const rows = await db
      .select({ accountId: members.organizationId })
      .from(members)
      .where(eq(members.userId, userId));
    for (const { accountId } of rows) await publishNoticesToConnectedMembers(db, accountId);
  } catch (err) {
    console.error("[user-signals] publishNoticesForUserAccounts failed:", err);
  }
}

/**
 * Recompute and push the full notice set to every connected user of every
 * account in this process. For a long-lived instance notice (an admin broadcast,
 * an update notice) raised through `server/notices/instance.ts`, where each
 * viewer must keep their account notices beside it.
 *
 * Same pool constraints as `publishNoticesToConnectedMembers`: sequential, and
 * never inside a transaction. Shutdown does not use this; it cannot wait on the
 * pool and sends through `broadcastNoticesToAllSockets` instead.
 */
export async function publishNoticesToAllConnected(db: AppDb): Promise<void> {
  try {
    await browserPublications().publish(db, { type: "notices" });
    const pairs = listConnectedUserAccounts();
    const issuedAt = new Date();
    for (const { accountId, userId } of pairs) {
      await pushNoticesToUser(db, accountId, userId, issuedAt, true);
    }
  } catch (err) {
    console.error("[user-signals] publishNoticesToAllConnected failed:", err);
  }
}

/**
 * Recompute and push one user's notices to every tab they have open.
 *
 * For changes that affect only the acting viewer — a dismissal — where the
 * account-wide loop would recompute for members whose set cannot have changed.
 */
export async function publishNoticesToUser(
  db: AppDb,
  accountId: string,
  userId: string,
): Promise<void> {
  try {
    await pushNoticesToUser(db, accountId, userId, new Date());
  } catch (err) {
    console.error("[user-signals] publishNoticesToUser failed:", err);
  }
}

/** Shared body of the two publishers above. Callers own the try/catch. */
async function pushNoticesToUser(
  db: AppDb,
  accountId: string,
  userId: string,
  issuedAt: Date,
  local = false,
): Promise<void> {
  const notices = await collectNotices({ db, userId, accountId, now: issuedAt });
  const signal: UserSignal = {
    type: "noticesChanged",
    accountId,
    issuedAt,
    notices,
  };
  if (local) await publishUserSignalLocal(db, accountId, signal, userId);
  else await publishUserSignalToUser(db, accountId, userId, signal);
}

/** Recompute viewer-specific notices on the replica that owns each browser. */
export async function publishNoticesLocally(db: AppDb, accountId?: string): Promise<void> {
  const pairs =
    accountId === undefined
      ? listConnectedUserAccounts()
      : listConnectedUserIds(accountId).map((userId) => ({ accountId, userId }));
  const issuedAt = new Date();
  for (const pair of pairs)
    await pushNoticesToUser(db, pair.accountId, pair.userId, issuedAt, true);
}

/**
 * Project-scoped document freshness. This helper must never turn a successful
 * write into a reported failure, so both project resolution and publication are
 * best effort. Inside a deferred-dispatch scope (the runtime MCP mutation fence)
 * the signal waits for the outer commit: a rolled-back or retried attempt sends
 * nothing, and each committed attempt sends once.
 */
export async function publishDocumentChanged(db: AppDb, projectId: string): Promise<void> {
  if (
    deferPublication(`document changed ${projectId}`, (root) =>
      publishDocumentChangedNow(root, projectId),
    )
  ) {
    return;
  }
  return publishDocumentChangedNow(db, projectId);
}

async function publishDocumentChangedNow(db: AppDb, projectId: string): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  try {
    const rows = await db
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    const accountId = rows[0]?.accountId;
    if (accountId !== undefined) {
      await publishUserSignal(db, accountId, { type: "documentChanged", projectId });
    }
  } catch (err) {
    console.error("[user-signals] publishDocumentChanged failed:", err);
  }
}

async function publishProjectResourceSignal(
  db: AppDb,
  projectId: string,
  signal:
    | { type: "workflowChanged"; projectId: string }
    | { type: "roleChanged"; projectId: string }
    | { type: "taskLabelChanged"; projectId: string }
    | { type: "loopChanged"; projectId: string }
    | { type: "promptRuleChanged"; projectId: string }
    | { type: "projectModelChanged"; projectId: string }
    | { type: "projectChanged"; projectId: string; slug: string },
): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  try {
    const [project] = await db
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (project) await publishUserSignal(db, project.accountId, signal);
  } catch (error) {
    console.error(`[user-signals] ${signal.type} publish failed:`, error);
  }
}

/** Publish after the workflow owner transaction commits. */
export function publishWorkflowChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "workflowChanged", projectId });
}

/** Publish after the role owner transaction commits. */
export function publishRoleChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "roleChanged", projectId });
}

/** Publish after a task label create, update, delete or reorder commits. */
export function publishTaskLabelChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "taskLabelChanged", projectId });
}

/**
 * Publish after a loop head, its subscription or a schedule cursor commits a
 * change: the sidebar's loop groups and Schedule next-fire headers read them.
 */
export function publishLoopChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "loopChanged", projectId });
}

/** Publish after a model compaction override create, update or delete commits. */
export function publishProjectModelChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "projectModelChanged", projectId });
}

/** Publish after a prompt rule create, update, delete or reorder commits. */
export function publishPromptRuleChanged(db: AppDb, projectId: string): Promise<void> {
  return publishProjectResourceSignal(db, projectId, { type: "promptRuleChanged", projectId });
}

/** Publish after the project owner transaction commits. */
export async function publishProjectChanged(
  db: AppDb,
  projectId: string,
  repositoryConflict?: true,
): Promise<void> {
  if (
    deferPublication(`project changed ${projectId}`, (root) =>
      publishProjectChangedNow(root, projectId, repositoryConflict),
    )
  )
    return;
  if (!("$client" in db)) return;
  return publishProjectChangedNow(db, projectId, repositoryConflict);
}

async function publishProjectChangedNow(
  db: AppDb,
  projectId: string,
  repositoryConflict?: true,
): Promise<void> {
  if (!hasAnyUserSubscribers()) return;
  try {
    const [project] = await db
      .select({ accountId: projects.accountId, slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (project) {
      await publishUserSignal(db, project.accountId, {
        ...(repositoryConflict ? { repositoryConflict } : {}),
        type: "projectChanged",
        projectId,
        slug: project.slug,
      });
    }
  } catch (error) {
    console.error("[user-signals] projectChanged publish failed:", error);
  }
}
