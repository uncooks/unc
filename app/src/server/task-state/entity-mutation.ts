import type { TaskEntityAgentReadRows } from "./entity-agent-read";
import type { LockedLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import { lockTaskBatch } from "./task-batch-locks";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  collectPostcommitPublication,
  collectPrecommitPreparation,
  takeTaskEntitySources,
} from "@/server/scheduler/dispatch-collection";
import { armTaskDueWork } from "@/server/scheduler/due-work-producers";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { withDbRetry, type DbRetryOptions } from "@/server/db/retry";
import { tasks } from "@/server/db/schema";
import {
  registerTaskCardUpsert,
  bindCardCursor,
  type CursorRef,
} from "@/server/task-state/card-cursor";
import { latestTaskCardCursor, taskCardTransactionState } from "./card-cursor-intents";
import {
  TASK_ENTITY_FIELDS,
  TASK_ENTITY_INTERNAL_FIELDS,
  taskEntityImpactForSources,
  TASK_ENTITY_AGENT_PARTS,
  type TaskEntityActionTarget,
  type TaskEntityDependencyImpact,
  type TaskEntityDependencySource,
  type TaskEntityField,
  type TaskEntityInternalRecomputeFields,
  type TaskEntityLazySlice,
  type TaskEntityRecomputeFields,
} from "@/server/task-state/entity-dependencies";
import {
  recomputeTaskEntityFields,
  recomputeTaskEntityFieldsBatch,
  type TaskEntityRecomputeResult,
  type TaskEntityRecomputeSelection,
} from "@/server/task-state/entity-recompute";
import type { TaskEntitySnapshot, TaskEntityStore } from "@/server/task-state/entity-store";
import {
  nextTaskEntityAgentPart,
  type TaskEntityAgentPartSnapshot,
} from "@/server/task-state/entity-agent-part";
import {
  taskEntityActionTargetEnum,
  taskEntityLazySliceEnum,
  type TaskEntityAgentPatch,
} from "@/lib/task-entity-frame";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";
import { reconcileTaskNotificationConditions } from "@/server/notifications/task-condition-reconciliation";
import {
  publishNotificationSnapshots,
  notificationPublicationKeys,
  collectNotificationPublicationKeys,
  type NotificationPublicationKey,
} from "@/server/notifications/notifications";

/** Exact task/state prefix and task row held by the caller of a single-task mutation. */
export interface TaskEntityLockedOwner {
  prefix: LockedLifecycleTaskPrefix;
  task: Pick<typeof tasks.$inferSelect, "id" | "projectId" | "cardChangeSeq" | "redNotifiedAt">;
}

/** Only row ownership, not a snapshot of task fields. Scoped to one mutation callback. */
const taskEntityMutationTaskLocks = Symbol("TaskEntityMutationTaskLocks");
export interface TaskEntityMutationTaskLocks {
  readonly [taskEntityMutationTaskLocks]: true;
  holds(tx: Tx, taskId: string, projectId?: string): boolean;
}

export interface TaskEntityMutationFrame {
  taskId: string;
  projectId: string;
  fromVersion: number | null;
  toVersion: number;
  entity: Readonly<Partial<TaskEntityRecomputeFields>>;
  lazySlices: readonly TaskEntityLazySlice[];
  actions: readonly TaskEntityActionTarget[];
  /** In-place `task.agentSlice` update for subscribers that opted in. */
  agentPatch?: TaskEntityAgentPatch;
}

export interface TaskEntityMutationTarget {
  taskId: string;
  sources: Iterable<TaskEntityDependencySource>;
  /**
   * Arm task due work for this target. A changed target merges the deadlines
   * into its cursor write, so the task row is written once in the transaction.
   */
  armDueWork?: boolean;
  /**
   * The owner writes behind these sources committed before this mutation. A
   * pre-image filled from the database here already contains them, so the
   * mutation publishes every impacted field under a new version instead of
   * trusting an empty diff.
   */
  committed?: boolean;
}

export interface TaskEntityBatchMutation<T> {
  value: T;
  targets: Iterable<TaskEntityMutationTarget>;
}

export interface TaskEntitySingleMutation<T> {
  value: T;
  sources: Iterable<TaskEntityDependencySource>;
  armDueWork?: boolean;
}

export interface TaskEntityMutationCommit<T> {
  value: T;
  installs: readonly TaskEntityMutationInstall[];
}

const TASK_ENTITY_MUTATION_SETTLEMENT = Symbol("task-entity-mutation-settlement");

/** Proof that a caller awaited both its owner transaction and entity-frame publication. */
export interface TaskEntityMutationSettlementProof {
  readonly taskIds: readonly string[];
  readonly [TASK_ENTITY_MUTATION_SETTLEMENT]: true;
}

export interface TaskEntityMutationSettlement<T> extends TaskEntityMutationSettlementProof {
  readonly value: T;
}

export function taskEntityMutationSettlementIncludes(
  settlement: TaskEntityMutationSettlementProof,
  taskId: string,
): boolean {
  return settlement.taskIds.includes(taskId);
}

export interface TaskEntityMutationInstall {
  cursorRef?: CursorRef;
  suppressed?: boolean;
  dropped?: boolean;
  snapshot: TaskEntitySnapshot;
  frame: TaskEntityMutationFrame | null;
  notificationKeys?: readonly NotificationPublicationKey[];
  notificationDb?: AppDb;
}

type PreparedVersion = number | CursorRef | null;
export interface PreparedTaskEntityStage {
  sources: readonly TaskEntityDependencySource[];
  ownerEpoch: number;
  snapshot: TaskEntitySnapshot;
  version: PreparedVersion;
  before: TaskEntitySnapshot | null;
  fromVersion: PreparedVersion;
  gap: boolean;
}

function resolveVersion(version: PreparedVersion): number | null {
  return typeof version === "object" && version !== null ? version.value : version;
}

function registerEntityVersion(
  tx: Tx,
  target: { taskId: string; projectId: string },
  options?: { armDueWork: boolean },
): Promise<CursorRef> {
  return Promise.resolve(
    registerTaskCardUpsert(tx, target, { touchUpdatedAt: false, boundaryFrame: true, ...options }),
  );
}

let preparedPublicationId = 0;

const NOTIFICATION_CONDITION_FIELDS = [
  "degraded",
  "phase",
  "outcome",
  "errorArchived",
  "assessMode",
  "createdBy",
  "title",
] as const;
function notificationConditionsChanged(
  before: TaskEntitySnapshot | null,
  entity: TaskEntityRecomputeFields,
): boolean {
  return (
    before === null ||
    NOTIFICATION_CONDITION_FIELDS.some(
      (field) => !sameEntityValue(before.entity[field], entity[field]),
    )
  );
}

function notificationRepairNeeded(
  entity: TaskEntityRecomputeFields,
  markers: { redNotifiedAt: Date | null },
): boolean {
  const red =
    entity.degraded ||
    (entity.phase === "closed" && entity.outcome === "error" && !entity.errorArchived);
  return red ? markers.redNotifiedAt === null : markers.redNotifiedAt !== null;
}

interface LockedTaskEntity {
  taskId: string;
  projectId: string;
  cardChangeSeq: number | null;
  /** Null while `deferred`. */
  before: TaskEntitySnapshot | null;
  /** The pre-image was read from the database in this transaction, not the resident. */
  filled: boolean;
  /**
   * The resident is behind the locked version. Its pre-image is read after
   * `mutate`, and only when the mutation touched the task.
   */
  deferred: boolean;
  preparedVersion: PreparedVersion;
}

export interface TaskEntityMutationBoundaryDependencies {
  /** Database that owns ordinary post-commit notification reads. Fences supply their root at drain. */
  db?: AppDb;
  /** Production passes the process-wide store, so every module copy shares resident pre-images. */
  store: TaskEntityStore;
  recompute?: (
    tx: Tx,
    taskId: string,
    selection: TaskEntityRecomputeSelection,
  ) => Promise<TaskEntityRecomputeResult | null>;
  recomputeBatch?: typeof recomputeTaskEntityFieldsBatch;
  allocateVersion?: (
    tx: Tx,
    target: { taskId: string; projectId: string },
    options?: { armDueWork: boolean },
  ) => Promise<number | CursorRef>;
  /** `root` is the committed handle when the frame went through a deferred drain. */
  publish: (frame: TaskEntityMutationFrame, root?: AppDb) => void | Promise<void>;
}

function assertCompleteRecompute(
  taskId: string,
  result: TaskEntityRecomputeResult,
): asserts result is TaskEntityRecomputeResult & {
  entity: TaskEntityRecomputeFields;
  internal: TaskEntityInternalRecomputeFields;
} {
  for (const field of TASK_ENTITY_FIELDS) {
    if (!(field in result.entity)) {
      throw new Error(`cold task entity recompute omitted ${field} for ${taskId}`);
    }
  }
  for (const field of TASK_ENTITY_INTERNAL_FIELDS) {
    if (!(field in result.internal)) {
      throw new Error(`cold task entity recompute omitted internal ${field} for ${taskId}`);
    }
  }
}

function sameEntityValue(
  left: TaskEntityRecomputeFields[TaskEntityField],
  right: TaskEntityRecomputeFields[TaskEntityField],
): boolean {
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
  }
  if (typeof left === "object" || typeof right === "object") {
    return JSON.stringify(left) === JSON.stringify(right);
  }
  return left === right;
}

function sortedTaskIds(taskIds: Iterable<string>): string[] {
  return [...new Set(taskIds)].sort((left, right) => left.localeCompare(right));
}

function snapshotOf(
  entity: TaskEntitySnapshot["entity"],
  internal: TaskEntitySnapshot["internal"],
  agentPart: TaskEntityAgentPartSnapshot | undefined,
): TaskEntitySnapshot {
  return agentPart === undefined ? { entity, internal } : { entity, internal, agentPart };
}

/**
 * The agent parts after a mutation and the patch that carries them. A frame
 * that names the whole `agents` slice drops the parts: subscribers refetch it,
 * and the next part change replaces from a fresh read.
 */
/** The lazy slices a frame names once its agent patch carries the usage rows. */
function frameLazySlices(
  impact: TaskEntityDependencyImpact,
  sources: readonly TaskEntityDependencySource[],
  changes: Partial<TaskEntityRecomputeFields>,
): readonly TaskEntityLazySlice[] {
  return impact.lazySlices.filter((slice) => {
    if (slice === "usage") return impact.lazySlices.includes("agents");
    // taskMeta already covers the warning. Other reducer changes (e.g.
    // pausing) cannot change which cycle's refusal is visible.
    if (slice === "rollover")
      return (
        !impact.lazySlices.includes("taskMeta") &&
        (sources.includes("task_effects.rollover") || "phase" in changes || "cycle" in changes)
      );
    return true;
  });
}

/** A cursor covers changes whose dependency sources are not known here. */
function gapFrame(entity: TaskEntityRecomputeFields, toVersion: number): TaskEntityMutationFrame {
  return {
    taskId: entity.id,
    projectId: entity.projectId,
    fromVersion: null,
    toVersion,
    entity,
    lazySlices: taskEntityLazySliceEnum,
    actions: taskEntityActionTargetEnum,
  };
}

function needsPreparedAgentParts(
  impact: TaskEntityDependencyImpact,
  before: TaskEntityAgentPartSnapshot | undefined,
): boolean {
  return (
    !impact.lazySlices.includes("agents") &&
    impact.agentParts.length > 0 &&
    (impact.agentParts.includes("status") || before === undefined)
  );
}

function wakeInputOnlyStatus(
  sources: readonly TaskEntityDependencySource[],
  impact: TaskEntityDependencyImpact,
): boolean {
  return (
    impact.agentParts.includes("status") &&
    !taskEntityImpactForSources(
      sources.filter((source) => source !== "pending_agent_inputs"),
    ).agentParts.includes("status")
  );
}

async function agentPartAfter(
  tx: Tx,
  taskId: string,
  kind: TaskEntityRecomputeFields["kind"],
  before: TaskEntityAgentPartSnapshot | undefined,
  impact: TaskEntityDependencyImpact,
  prepared?: TaskEntityAgentReadRows,
): Promise<{
  agentPart: TaskEntityAgentPartSnapshot | undefined;
  patch: TaskEntityAgentPatch | null;
}> {
  if (impact.lazySlices.includes("agents")) return { agentPart: undefined, patch: null };
  if (impact.agentParts.length === 0) return { agentPart: before, patch: null };
  return nextTaskEntityAgentPart(tx, taskId, kind, before, impact.agentParts, prepared);
}

export class TaskEntityMutationBoundary {
  readonly #notificationDb: AppDb | undefined;
  readonly #store: TaskEntityStore;
  readonly #recompute: NonNullable<TaskEntityMutationBoundaryDependencies["recompute"]>;
  readonly #recomputeBatch: typeof recomputeTaskEntityFieldsBatch;
  readonly #allocateVersion: NonNullable<TaskEntityMutationBoundaryDependencies["allocateVersion"]>;
  readonly #publish: TaskEntityMutationBoundaryDependencies["publish"];
  /** Installs whose notifications a writer-registered publication owns. */
  readonly #publicationOwned = new WeakSet<TaskEntityMutationInstall>();

  constructor(dependencies: TaskEntityMutationBoundaryDependencies) {
    this.#notificationDb = dependencies.db;
    this.#store = dependencies.store;
    this.#recompute = dependencies.recompute ?? recomputeTaskEntityFields;
    // A scalar adapter owns every recompute in its test/integration boundary.
    this.#recomputeBatch =
      dependencies.recomputeBatch ??
      (dependencies.recompute
        ? async (tx, requests) => {
            const results = new Map<string, TaskEntityRecomputeResult>();
            for (const { taskId, selection } of requests) {
              const result = await this.#recompute(tx, taskId, selection);
              if (result !== null) results.set(taskId, result);
            }
            return results;
          }
        : recomputeTaskEntityFieldsBatch);
    this.#allocateVersion = dependencies.allocateVersion ?? registerEntityVersion;
    this.#publish = dependencies.publish;
  }

  get(taskId: string): TaskEntitySnapshot | null {
    return this.#store.get(taskId);
  }

  evict(taskIds: Iterable<string>): void {
    for (const taskId of sortedTaskIds(taskIds)) this.#store.evict(taskId);
  }

  #stage(tx: Tx, taskId: string): PreparedTaskEntityStage | undefined {
    return taskCardTransactionState(tx)?.entityStages.get(taskId);
  }

  #prepareInstall(
    tx: Tx,
    install: TaskEntityMutationInstall,
    version: PreparedVersion,
    fromVersion: PreparedVersion,
    before: TaskEntitySnapshot | null,
    sources: readonly TaskEntityDependencySource[],
    gap = false,
  ): TaskEntityMutationInstall {
    const state = taskCardTransactionState(tx);
    if (version !== null && typeof version !== "number") {
      if (!state) throw new Error("Entity template requires a collecting transaction");
      install.cursorRef = version;
      const stagedSnapshot = { ...install.snapshot, entity: { ...install.snapshot.entity } };
      const taskId = install.snapshot.entity.id;
      state.entityStages.set(taskId, {
        sources,
        ownerEpoch: state.ownerEpochs.get(taskId) ?? 0,
        snapshot: stagedSnapshot,
        version,
        before,
        fromVersion,
        gap,
      });
      state.entityInstalls.set(version, install);
      collectPrecommitPreparation(tx, `task-entity-final:${taskId}`, async (rootTx) => {
        const finalStage = state.entityStages.get(taskId);
        if (!finalStage || finalStage.ownerEpoch === (state.ownerEpochs.get(taskId) ?? 0)) return;
        const declared = takeTaskEntitySources(rootTx, taskId) as TaskEntityDependencySource[];
        await this.captureCommittedBatchInTransaction(rootTx as Tx, [
          { taskId, sources: [...finalStage.sources, ...declared] },
        ]);
      });
      Object.defineProperty(install.snapshot.entity, "version", {
        enumerable: true,
        configurable: true,
        get: () => version.value,
      });
      if (install.frame) {
        Object.defineProperty(install.frame, "toVersion", {
          enumerable: true,
          get: () => {
            const value = version.value;
            if (value === null) throw new Error("Dropped cursor has no entity frame");
            return value;
          },
        });
        Object.defineProperty(install.frame, "fromVersion", {
          enumerable: true,
          get: () => resolveVersion(fromVersion),
        });
      }
      bindCardCursor(tx, version, (value) => {
        if (value === null || state.entityInstalls.get(version) !== install) {
          install.suppressed = true;
          install.dropped = value === null;
          install.frame = null;
        }
      });
    } else {
      install.snapshot = { ...install.snapshot, entity: { ...install.snapshot.entity, version } };
      if (install.frame && typeof version === "number") install.frame.toVersion = version;
    }
    return install;
  }

  async fillInTransaction(tx: Tx, taskId: string): Promise<TaskEntitySnapshot | null> {
    const snapshot = await this.#readSnapshot(tx, taskId);
    const ref = latestTaskCardCursor(tx, taskId);
    if (snapshot && ref)
      Object.defineProperty(snapshot.entity, "version", { enumerable: true, get: () => ref.value });
    return snapshot;
  }

  async #readSnapshot(tx: Tx, taskId: string): Promise<TaskEntitySnapshot | null> {
    const result = await this.#recompute(tx, taskId, {
      entityFields: TASK_ENTITY_FIELDS,
      internalFields: TASK_ENTITY_INTERNAL_FIELDS,
    });
    if (result === null) return null;
    assertCompleteRecompute(taskId, result);
    return { entity: result.entity, internal: result.internal };
  }

  async #readSnapshots(tx: Tx, taskIds: readonly string[]) {
    const results = await this.#recomputeBatch(
      tx,
      taskIds.map((taskId) => ({
        taskId,
        selection: {
          entityFields: TASK_ENTITY_FIELDS,
          internalFields: TASK_ENTITY_INTERNAL_FIELDS,
        },
      })),
    );
    const snapshots = new Map<string, TaskEntitySnapshot>();
    for (const taskId of taskIds) {
      const result = results.get(taskId);
      if (!result) throw new Error(`task ${taskId} has no entity owners`);
      assertCompleteRecompute(taskId, result);
      snapshots.set(taskId, { entity: result.entity, internal: result.internal });
    }
    return snapshots;
  }

  /** A cold read installs only while its database fence is newer than the resident entry. */
  installFill(snapshot: TaskEntitySnapshot): boolean {
    return this.#installIfNewer(snapshot);
  }

  /** Finish a caller-owned cold-fill transaction without exposing a pre-commit install window. */
  async settleFill(
    transaction: Promise<TaskEntitySnapshot | null>,
    taskId: string,
  ): Promise<TaskEntitySnapshot | null> {
    try {
      const snapshot = await transaction;
      if (snapshot === null) {
        this.#store.evict(taskId);
        return null;
      }
      // Inside a deferred-dispatch scope the fill read an uncommitted outer
      // transaction; install it only once that commits.
      if (
        deferPublication(`task entity fill ${taskId}`, () => {
          this.#installIfNewer(snapshot);
          return Promise.resolve();
        })
      ) {
        return snapshot;
      }
      this.#installIfNewer(snapshot);
      return this.#store.get(taskId);
    } catch (error) {
      this.#store.evict(taskId);
      throw error;
    }
  }

  async mutateInTransaction<T>(
    tx: Tx,
    taskId: string,
    mutate: (
      tx: Tx,
      taskLocks?: TaskEntityMutationTaskLocks,
    ) => Promise<TaskEntitySingleMutation<T>>,
    lockedOwner?: TaskEntityLockedOwner,
  ): Promise<TaskEntityMutationCommit<T>> {
    return this.mutateBatchInTransaction(
      tx,
      [taskId],
      async (ownerTx, taskLocks) => {
        const mutation = await mutate(ownerTx, taskLocks);
        return {
          value: mutation.value,
          targets: [{ taskId, sources: mutation.sources, armDueWork: mutation.armDueWork }],
        };
      },
      lockedOwner ? [lockedOwner] : undefined,
    );
  }

  /** Usage patches only the agent slice, while preserving the entity fence. */
  async publishUsageInTransaction(tx: Tx, taskId: string): Promise<TaskEntityMutationCommit<null>> {
    return this.#publishAgentPartInTransaction(tx, taskId, "usage");
  }

  /** A process sample only patches agent status, without running task work. */
  async publishAgentStatusInTransaction(
    tx: Tx,
    taskId: string,
  ): Promise<TaskEntityMutationCommit<null>> {
    return this.#publishAgentPartInTransaction(tx, taskId, "status");
  }

  async #publishAgentPartInTransaction(
    tx: Tx,
    taskId: string,
    part: "usage" | "status",
  ): Promise<TaskEntityMutationCommit<null>> {
    const [owner] = await tx
      .select({ projectId: tasks.projectId, cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (!owner) return { value: null, installs: [] };
    const staged = this.#stage(tx, taskId);
    let before = staged?.snapshot ?? this.#store.get(taskId);
    // Cold or gapped readers still fill every field from one committed owner snapshot.
    if (!staged && (before === null || before.entity.version !== owner.cardChangeSeq))
      before = await this.#readSnapshot(tx, taskId);
    if (before === null) return { value: null, installs: [] };
    const { agentPart, patch } = await nextTaskEntityAgentPart(
      tx,
      taskId,
      before.entity.kind,
      before.agentPart,
      [part],
    );
    // Nothing a subscriber renders moved: no version, no frame.
    if (patch === null) return { value: null, installs: [] };
    const version = registerTaskCardUpsert(
      tx,
      { projectId: owner.projectId, taskId },
      { touchUpdatedAt: false, armDueWork: false, boundaryFrame: true },
    );
    const snapshot = snapshotOf({ ...before.entity }, before.internal, agentPart);
    const installs: TaskEntityMutationInstall[] = [
      {
        snapshot,
        frame: {
          taskId,
          projectId: owner.projectId,
          fromVersion: before.entity.version,
          toVersion: 0,
          entity: {},
          lazySlices: [],
          actions: [],
          agentPatch: patch,
        },
      },
    ];
    for (const install of installs)
      this.#prepareInstall(tx, install, version, staged?.version ?? before.entity.version, before, [
        `agents.${part}`,
      ]);
    this.#collectInstalls(tx, installs);
    return { value: null, installs };
  }

  /**
   * Capture an owner mutation using its pending or committed card cursor.
   *
   * Compatibility publishers call this after commit, so a cold store has no
   * trustworthy pre-image. This path never allocates another version. It
   * adopts the owner's pending fence inside a collecting transaction, or its
   * committed cursor after commit. Without a proven predecessor, the frame
   * requests a full refresh.
   *
   * `collect: false` leaves the frames to the caller's `settle`: a capture run
   * as a continuation of a committed publication group publishes in that
   * group, so its own transaction registers nothing (and prepares no marker).
   */
  async captureCommittedBatchInTransaction(
    tx: Tx,
    targets: Iterable<TaskEntityMutationTarget>,
    options: { collect?: boolean; lockedTaskPrefix?: LockedLifecycleTaskPrefix } = {},
  ): Promise<TaskEntityMutationCommit<null>> {
    const sourcesByTask = new Map<string, Set<TaskEntityDependencySource>>();
    for (const target of targets) {
      const sources = sourcesByTask.get(target.taskId) ?? new Set<TaskEntityDependencySource>();
      for (const source of target.sources) sources.add(source);
      sourcesByTask.set(target.taskId, sources);
    }
    const taskIds = sortedTaskIds(sourcesByTask.keys());
    const installs: TaskEntityMutationInstall[] = [];
    try {
      const prefix = options.lockedTaskPrefix;
      if (
        prefix &&
        (prefix.transaction !== tx || taskIds.length !== 1 || prefix.taskId !== taskIds[0])
      )
        throw new Error("Task capture prefix does not match this transaction and task set");
      const owners = prefix ? undefined : await lockTaskBatch(tx, taskIds);
      for (const taskId of owners?.map((owner) => owner.id) ?? taskIds) {
        const staged = this.#stage(tx, taskId);
        const pendingVersion = latestTaskCardCursor(tx, taskId);
        const sameStage = pendingVersion && staged?.version === pendingVersion;
        const before = sameStage ? staged.before : (staged?.snapshot ?? this.#store.get(taskId));
        const fromVersion = sameStage
          ? staged.fromVersion
          : (staged?.version ?? before?.entity.version ?? null);
        const sources = [
          ...new Set([...(sameStage ? staged.sources : []), ...(sourcesByTask.get(taskId) ?? [])]),
        ];
        let impact = taskEntityImpactForSources(sources);
        // The prefix proves only the held lock. Every mutable value, including
        // the cursor and notification marker, comes from this final SQL read.
        const result = await this.#recompute(tx, taskId, {
          entityFields: TASK_ENTITY_FIELDS,
          internalFields: TASK_ENTITY_INTERNAL_FIELDS,
          includeAgentParts:
            pendingVersion !== undefined &&
            !(sameStage && staged.gap) &&
            needsPreparedAgentParts(impact, before?.agentPart),
          agentPartsForWakeInputOnly: wakeInputOnlyStatus(sources, impact),
        });
        if (result === null) continue;
        assertCompleteRecompute(taskId, result);
        if (
          staged &&
          (
            [
              "cycle",
              "phase",
              "outcome",
              "closure",
              "planGate",
              "assessMode",
              "phaseChangedAt",
              "finishedAt",
            ] as const
          ).some((field) => !sameEntityValue(staged.snapshot.entity[field], result.entity[field]))
        ) {
          sources.push("reducer");
          impact = taskEntityImpactForSources(sources);
        }
        if (result.agentParts === null)
          impact = { ...impact, agentParts: impact.agentParts.filter((part) => part !== "status") };
        let snapshot: TaskEntitySnapshot = { entity: result.entity, internal: result.internal };
        const owner = owners?.find((row) => row.id === taskId) ?? {
          id: taskId,
          projectId: snapshot.entity.projectId,
          cardChangeSeq: snapshot.entity.version,
          redNotifiedAt: result.redNotifiedAt,
        };
        if (
          notificationConditionsChanged(before, snapshot.entity) ||
          notificationRepairNeeded(snapshot.entity, owner)
        ) {
          collectNotificationPublicationKeys(
            tx,
            await reconcileTaskNotificationConditions(tx, {
              ...snapshot.entity,
              redNotifiedAt: owner.redNotifiedAt,
            }),
          );
        }
        const notificationKeys = notificationPublicationKeys(tx);
        const version = pendingVersion ?? owner.cardChangeSeq;
        if (
          version === null ||
          (typeof version === "number" &&
            before?.entity.version !== null &&
            before?.entity.version !== undefined &&
            before.entity.version >= version)
        ) {
          installs.push({
            snapshot,
            frame: null,
            notificationKeys,
            notificationDb: this.#notificationDb,
          });
          continue;
        }

        const gap =
          pendingVersion === undefined ||
          (sameStage
            ? staged.gap
            : !staged && before !== null && fromVersion !== owner.cardChangeSeq);
        if (gap) {
          installs.push(
            this.#prepareInstall(
              tx,
              {
                snapshot,
                notificationKeys,
                notificationDb: this.#notificationDb,
                frame: gapFrame(snapshot.entity, typeof version === "number" ? version : 0),
              },
              version,
              null,
              before,
              sources,
              true,
            ),
          );
          continue;
        }

        // A pending source set covers its own transaction. Agent patches
        // start from the same proven baseline as the entity patch.
        const { agentPart, patch: agentPatch } =
          impact.agentParts.length === 0 || impact.lazySlices.includes("agents")
            ? { agentPart: undefined, patch: null }
            : await nextTaskEntityAgentPart(
                tx,
                taskId,
                snapshot.entity.kind,
                before?.agentPart,
                TASK_ENTITY_AGENT_PARTS,
                result.agentParts ?? undefined,
              );
        snapshot = snapshotOf(snapshot.entity, snapshot.internal, agentPart);
        const entityChanges: Partial<TaskEntityRecomputeFields> = {};
        if (before === null) {
          Object.assign(entityChanges, snapshot.entity);
          delete entityChanges.version;
        } else {
          for (const field of TASK_ENTITY_FIELDS) {
            if (field === "version") continue;
            const next = snapshot.entity[field];
            if (!sameEntityValue(before.entity[field], next)) {
              Object.assign(entityChanges, { [field]: next });
            }
          }
        }
        const lazySlices = frameLazySlices(impact, sources, entityChanges);
        const actions = impact.actionsChanged ? (["task.actions"] as const) : [];
        installs.push(
          this.#prepareInstall(
            tx,
            {
              snapshot,
              notificationKeys,
              notificationDb: this.#notificationDb,
              frame:
                Object.keys(entityChanges).length === 0 &&
                lazySlices.length === 0 &&
                actions.length === 0 &&
                agentPatch === null
                  ? null
                  : {
                      taskId,
                      projectId: owner.projectId,
                      fromVersion: before?.entity.version ?? null,
                      toVersion: typeof version === "number" ? version : 0,
                      entity: entityChanges,
                      lazySlices,
                      actions,
                      ...(agentPatch === null ? {} : { agentPatch }),
                    },
            },
            version,
            fromVersion,
            before,
            sources,
          ),
        );
      }
      if (options.collect !== false) this.#collectInstalls(tx, installs);
      return { value: null, installs };
    } catch (error) {
      this.evict(taskIds);
      throw error;
    }
  }

  /**
   * Lock every affected task before owner writes, then derive their post-images
   * from those writes. The caller owns the transaction and its retry policy.
   * With `noWait` a held task raises `RowLockBusyError` instead of waiting.
   */
  async mutateBatchInTransaction<T>(
    tx: Tx,
    taskIds: Iterable<string>,
    mutate: (
      tx: Tx,
      taskLocks?: TaskEntityMutationTaskLocks,
    ) => Promise<TaskEntityBatchMutation<T>>,
    lockedOwners?: readonly TaskEntityLockedOwner[],
    options: { noWait?: boolean } = {},
  ): Promise<TaskEntityMutationCommit<T>> {
    const orderedTaskIds = sortedTaskIds(taskIds);
    if (orderedTaskIds.length === 0) throw new Error("task entity mutation requires a task");

    try {
      if (
        lockedOwners &&
        (lockedOwners.length !== orderedTaskIds.length ||
          lockedOwners.some(
            ({ prefix, task }) =>
              prefix.transaction !== tx ||
              prefix.taskId !== task.id ||
              !orderedTaskIds.includes(task.id),
          ))
      ) {
        throw new Error("Task entity owner proof does not match this transaction and task set");
      }
      const owners = lockedOwners
        ? lockedOwners.map(({ task }) => task)
        : await lockTaskBatch(tx, orderedTaskIds, { noWait: options.noWait });
      const existingIds = new Set(owners.map((owner) => owner.id));
      for (const taskId of orderedTaskIds) {
        if (!existingIds.has(taskId)) throw new Error(`task ${taskId} not found`);
      }
      const locked: LockedTaskEntity[] = [];
      for (const owner of owners) {
        const { id: taskId, ...fields } = owner;
        const row = { taskId, ...fields };
        const staged = this.#stage(tx, taskId);
        let before = staged?.snapshot ?? this.#store.get(taskId);
        const deferred = !staged && before !== null && before.entity.version !== row.cardChangeSeq;
        const filled = !staged && (before === null || deferred);
        if (deferred) before = null;
        locked.push({
          ...row,
          before,
          filled,
          deferred,
          preparedVersion: staged?.version ?? before?.entity.version ?? row.cardChangeSeq,
        });
      }

      const coldSnapshots = await this.#readSnapshots(
        tx,
        locked.filter((target) => target.filled && !target.deferred).map((target) => target.taskId),
      );
      for (const target of locked) {
        const snapshot = coldSnapshots.get(target.taskId);
        if (snapshot) {
          target.before = snapshot;
          target.preparedVersion = snapshot.entity.version;
        }
      }

      let activeMutation = true;
      let mutation: TaskEntityBatchMutation<T>;
      try {
        mutation = await mutate(tx, {
          [taskEntityMutationTaskLocks]: true,
          holds: (candidateTx, taskId, projectId) =>
            activeMutation &&
            candidateTx === tx &&
            (projectId === undefined
              ? existingIds.has(taskId)
              : owners.some((owner) => owner.id === taskId && owner.projectId === projectId)),
        });
      } finally {
        activeMutation = false;
      }
      const sourcesByTask = new Map<string, Set<TaskEntityDependencySource>>();
      const armDueWork = new Set<string>();
      const committed = new Set<string>();
      for (const target of mutation.targets) {
        if (target.armDueWork) armDueWork.add(target.taskId);
        if (target.committed) committed.add(target.taskId);
        const sources = sourcesByTask.get(target.taskId) ?? new Set<TaskEntityDependencySource>();
        for (const source of target.sources) sources.add(source);
        sourcesByTask.set(target.taskId, sources);
      }
      for (const taskId of orderedTaskIds) {
        const declared = takeTaskEntitySources(tx, taskId) as readonly TaskEntityDependencySource[];
        if (declared.length === 0) continue;
        const sources = sourcesByTask.get(taskId) ?? new Set<TaskEntityDependencySource>();
        for (const source of declared) sources.add(source);
        sourcesByTask.set(taskId, sources);
      }
      for (const taskId of sourcesByTask.keys()) {
        if (!orderedTaskIds.includes(taskId)) {
          throw new Error(`task entity mutation declared unlocked task ${taskId}`);
        }
      }

      const active = locked.filter(
        (target) =>
          !(
            target.deferred &&
            !sourcesByTask.get(target.taskId)?.size &&
            !armDueWork.has(target.taskId) &&
            !committed.has(target.taskId)
          ),
      );
      const deferredSnapshots = await this.#readSnapshots(
        tx,
        active.filter((target) => target.before === null).map((target) => target.taskId),
      );
      const prepared = active.map((target) => {
        let before = target.before;
        if (before === null) {
          const filled = deferredSnapshots.get(target.taskId);
          if (!filled) throw new Error(`task ${target.taskId} has no entity owners`);
          // Pin the synthetic pre-image to the locked cursor; the gap frame has no predecessor.
          before = { ...filled, entity: { ...filled.entity, version: target.cardChangeSeq } };
        }
        const sources = [...(sourcesByTask.get(target.taskId) ?? [])];
        const impact = taskEntityImpactForSources(sources);
        return { target, before, impact, sources };
      });
      const postImages = await this.#recomputeBatch(
        tx,
        prepared.map(({ target, before, impact, sources }) => ({
          taskId: target.taskId,
          selection: {
            ...impact,
            includeAgentParts:
              !target.deferred && needsPreparedAgentParts(impact, before.agentPart),
            agentPartsForWakeInputOnly: wakeInputOnlyStatus(sources, impact),
          },
        })),
      );
      const installs: TaskEntityMutationInstall[] = [];
      for (const { target, before, impact: initialImpact, sources } of prepared) {
        let impact = initialImpact;
        const recomputed = postImages.get(target.taskId) ?? null;
        if (recomputed === null)
          throw new Error(`task ${target.taskId} disappeared during mutation`);

        if (recomputed.agentParts === null)
          impact = { ...impact, agentParts: impact.agentParts.filter((part) => part !== "status") };
        // A committed write filled into the pre-image, or a pre-image read
        // after the mutation, leaves no diff to trust.
        const untrustedPreImage =
          target.deferred || (target.filled && committed.has(target.taskId));
        const entityChanges: Partial<TaskEntityRecomputeFields> = {};
        for (const field of impact.entityFields) {
          if (field === "version") continue;
          const next = recomputed.entity[field];
          if (next === undefined) {
            throw new Error(`task entity recompute omitted ${field} for ${target.taskId}`);
          }
          if (untrustedPreImage || !sameEntityValue(before.entity[field], next)) {
            Object.assign(entityChanges, { [field]: next });
          }
        }

        const entity = { ...before.entity, ...recomputed.entity };
        const internal = { ...before.internal, ...recomputed.internal };
        // A deferred gap invalidates agents without preparing an incremental patch.
        const { agentPart, patch: agentPatch } = target.deferred
          ? { agentPart: undefined, patch: null }
          : await agentPartAfter(
              tx,
              target.taskId,
              entity.kind,
              before.agentPart,
              impact,
              recomputed.agentParts ?? undefined,
            );
        const lazySlices = frameLazySlices(impact, sources, entityChanges);
        const nonLazyChange =
          (target.deferred && initialImpact.agentParts.length > 0) ||
          Object.keys(entityChanges).length > 0 ||
          impact.actionsChanged ||
          agentPatch !== null;
        const changed = nonLazyChange || lazySlices.length > 0;
        const shouldArmDueWork = nonLazyChange || armDueWork.has(target.taskId);
        if (
          notificationConditionsChanged(target.deferred ? null : before, entity) ||
          notificationRepairNeeded(entity, recomputed) ||
          armDueWork.has(target.taskId)
        ) {
          collectNotificationPublicationKeys(
            tx,
            await reconcileTaskNotificationConditions(tx, {
              ...entity,
              redNotifiedAt: recomputed.redNotifiedAt,
            }),
          );
        }
        const notificationKeys = notificationPublicationKeys(tx);
        if (!changed) {
          if (armDueWork.has(target.taskId))
            await armTaskDueWork(tx, target.taskId, { skipIfArmed: true });
          installs.push({
            snapshot: snapshotOf(entity, internal, agentPart),
            frame: null,
            notificationKeys,
            notificationDb: this.#notificationDb,
          });
          continue;
        }

        if (shouldArmDueWork)
          await armTaskDueWork(tx, target.taskId, {
            taskRowArmed: this.#allocateVersion === registerEntityVersion,
            skipIfArmed: true,
          });
        const version = await this.#allocateVersion(
          tx,
          { taskId: target.taskId, projectId: target.projectId },
          { armDueWork: shouldArmDueWork },
        );
        installs.push(
          this.#prepareInstall(
            tx,
            {
              snapshot: snapshotOf(entity, internal, agentPart),
              notificationKeys,
              notificationDb: this.#notificationDb,
              frame: target.deferred
                ? gapFrame(entity, typeof version === "number" ? version : 0)
                : {
                    taskId: target.taskId,
                    projectId: target.projectId,
                    fromVersion: before.entity.version,
                    toVersion: typeof version === "number" ? version : 0,
                    entity: entityChanges,
                    lazySlices,
                    actions: impact.actionsChanged ? ["task.actions"] : [],
                    ...(agentPatch === null ? {} : { agentPatch }),
                  },
            },
            version,
            target.deferred ? null : target.preparedVersion,
            before,
            [...(sourcesByTask.get(target.taskId) ?? [])],
            target.deferred,
          ),
        );
      }
      this.#collectInstalls(tx, installs);
      return { value: mutation.value, installs };
    } catch (error) {
      this.evict(orderedTaskIds);
      throw error;
    }
  }

  /** Owner frames precede the drawn events that can adopt the same committed cursor. */
  #collectInstalls(tx: Tx, installs: readonly TaskEntityMutationInstall[]): void {
    for (const install of installs) {
      if (install.frame === null) continue;
      const taskId = install.frame.taskId;
      const version = `prepared:${String(++preparedPublicationId).padStart(16, "0")}`;
      collectPostcommitPublication(tx, `task-entity:${taskId}:${version}`, async (root) => {
        if (install.dropped) {
          this.#store.evict(install.snapshot.entity.id);
          return;
        }
        if (install.suppressed || install.frame === null) return;
        const frameInstall = { snapshot: install.snapshot, frame: install.frame };
        if (
          deferPublication(`task entity ${taskId}`, (db) =>
            this.#installAndPublish([frameInstall], [taskId], db),
          )
        )
          return;
        await this.#installAndPublish([frameInstall], [taskId], root);
      });
    }
  }

  /**
   * Await the caller-owned outer transaction before touching process memory.
   * Pass the same task ids used by the transaction so commit-time failures evict.
   *
   * Inside a deferred-dispatch scope (an MCP mutation fence) that transaction is
   * a savepoint. The installs and frames then wait for the scope's commit: a
   * post-image installed before a rollback holds a version the next real commit
   * reuses, and `#installIfNewer` would refuse that commit and drop its frame.
   */
  async settle<T>(
    transaction: Promise<TaskEntityMutationCommit<T>>,
    taskIds: Iterable<string>,
  ): Promise<T> {
    const orderedTaskIds = sortedTaskIds(taskIds);
    try {
      const committed = await transaction;
      if (
        deferPublication(`task entity ${orderedTaskIds.join(",")}`, (root) =>
          this.#installAndPublish(committed.installs, orderedTaskIds, root),
        )
      ) {
        return committed.value;
      }
      await this.#installAndPublish(committed.installs, orderedTaskIds);
      return committed.value;
    } catch (error) {
      this.evict(orderedTaskIds);
      throw error;
    }
  }

  async #installAndPublish(
    installs: readonly TaskEntityMutationInstall[],
    orderedTaskIds: readonly string[],
    root?: AppDb,
  ): Promise<void> {
    try {
      for (const install of installs) {
        if (install.dropped) {
          this.#store.evict(install.snapshot.entity.id);
          continue;
        }
        if (install.suppressed) continue;
        if (!this.#installIfNewer(install.snapshot) || install.frame === null) continue;
        await this.#publish(install.frame, root);
      }
      const notificationsByDb = new Map<AppDb, NotificationPublicationKey[]>();
      for (const install of installs) {
        if (!install.notificationKeys?.length || this.#publicationOwned.has(install)) continue;
        const db = root ?? install.notificationDb ?? this.#notificationDb;
        if (db === undefined)
          throw new Error("Task entity notification publication requires its mutation database");
        const keys = notificationsByDb.get(db) ?? [];
        keys.push(...install.notificationKeys);
        notificationsByDb.set(db, keys);
      }
      for (const [db, keys] of notificationsByDb) await publishNotificationSnapshots(db, keys);
    } catch (error) {
      this.evict(orderedTaskIds);
      throw error;
    }
  }

  /**
   * Register a committed mutation's publication inside its writer transaction,
   * so it joins that commit's publication group (one recovery marker) instead
   * of publishing after `settle` returns. It runs after the commit's entity
   * frames (keyed `task-entity:<id>:<version>`), publishes the commit's
   * notification snapshots, then calls `publish` with the settlement proof.
   * Returns false without a collecting transaction; the caller then settles
   * and publishes itself.
   */
  publishAfterCommit<T>(
    tx: Tx,
    commit: TaskEntityMutationCommit<T>,
    taskIds: Iterable<string>,
    label: string,
    publish: (root: AppDb, settlement: TaskEntityMutationSettlementProof) => Promise<void>,
  ): boolean {
    const orderedTaskIds = sortedTaskIds(taskIds);
    const first = orderedTaskIds[0];
    if (first === undefined) return false;
    const notifying = commit.installs.filter((install) => install.notificationKeys?.length);
    const settlement: TaskEntityMutationSettlementProof = {
      taskIds: orderedTaskIds,
      [TASK_ENTITY_MUTATION_SETTLEMENT]: true,
    };
    const registered = collectPostcommitPublication(
      tx,
      `task-entity:${first}:zz-publish:${label}`,
      async (root) => {
        const keys = notifying.flatMap((install) => install.notificationKeys ?? []);
        if (keys.length > 0) await publishNotificationSnapshots(root, keys);
        await publish(root, settlement);
      },
    );
    if (registered) for (const install of notifying) this.#publicationOwned.add(install);
    return registered;
  }

  /** Settle a mutation and return the unforgeable proof required by committed publication. */
  async settleForPublication<T>(
    transaction: Promise<TaskEntityMutationCommit<T>>,
    taskIds: Iterable<string>,
  ): Promise<TaskEntityMutationSettlement<T>> {
    const orderedTaskIds = sortedTaskIds(taskIds);
    return {
      value: await this.settle(transaction, orderedTaskIds),
      taskIds: orderedTaskIds,
      [TASK_ENTITY_MUTATION_SETTLEMENT]: true,
    };
  }

  /** Retry only by asking the caller to start a fresh outer transaction. */
  async settleWithRetry<T>(
    startTransaction: () => Promise<TaskEntityMutationCommit<T>>,
    taskIds: Iterable<string>,
    options?: DbRetryOptions,
  ): Promise<T> {
    const orderedTaskIds = sortedTaskIds(taskIds);
    const transaction = withDbRetry(async () => {
      try {
        return await startTransaction();
      } catch (error) {
        this.evict(orderedTaskIds);
        throw error;
      }
    }, options);
    return this.settle(transaction, orderedTaskIds);
  }

  #installIfNewer(snapshot: TaskEntitySnapshot): boolean {
    const version = snapshot.entity.version;
    if (version === null) return false;
    const resident = this.#store.get(snapshot.entity.id);
    if (
      resident !== null &&
      resident.entity.version !== null &&
      resident.entity.version >= version
    ) {
      return false;
    }
    return this.#store.install(snapshot);
  }
}

export function createTaskEntityMutationBoundary(
  dependencies: TaskEntityMutationBoundaryDependencies,
): TaskEntityMutationBoundary {
  return new TaskEntityMutationBoundary(dependencies);
}
