import { observeClientWork } from "@/lib/client-work-observer";
import { taskEntityEnvelopeKind, type TaskEntityEnvelopeKind } from "@/lib/task-entity-envelope";
import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import {
  taskEntityCacheCheckpointSchema,
  type TaskEntityCacheCheckpoint,
  type TaskEntityCheckpointEnvelope,
} from "@/lib/task-entity-cache-checkpoint";
import { getAppliedCardCursors, registerCardCursorCache } from "@/lib/client-cache/card-cursors";
import { compareDoneTasks } from "@/lib/task-status";
import { taskEntitySchema, type TaskEntity } from "@/lib/task-state/entity";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";
import {
  DEFAULT_TASK_LIST_KINDS,
  taskMatchesListInput,
  type ListableTaskKind,
  type TaskListFilterInput,
} from "@/lib/task-card-patch";

type EnvelopeKind = TaskEntityEnvelopeKind;

const VERSIONED_TASK_SLICE_PATHS = new Set([
  "task.actions",
  "task.planSlice",
  "task.todoSlice",
  "task.resultSlice",
  "task.artifactSlice",
  "task.agentSlice",
  "task.validationSlice",
  "task.taskMetaSlice",
  "task.runtimeSlice",
  "task.goalSlice",
  "task.documentsSlice",
  "task.uncoverSlice",
  "task.getValidationTarget",
  "task.projectSetupSlice",
  "task.childrenSlice",
  "task.joinableRolesSlice",
]);

export type TaskCacheValue =
  | TaskCacheRecord
  | readonly TaskCacheValue[]
  | string
  | number
  | boolean
  | Date
  | null
  | undefined;

export interface TaskCacheRecord {
  [key: string]: TaskCacheValue;
}

interface NormalizedEnvelope {
  kind: EnvelopeKind;
  input: TaskCacheRecord;
  slots: Record<string, string[]>;
  meta: Map<string, TaskCacheRecord>;
  base: TaskCacheValue;
  materialized?: MaterializedEnvelope;
  coveredCursor?: number;
  /** A snapshot record whose task does not parse as an entity: served raw. */
  rawOnly?: boolean;
}

interface MaterializedRow {
  entity: TaskEntity;
  meta: TaskCacheRecord | undefined;
  row: TaskCacheRecord;
}

/**
 * The last `materialize` answer and the inputs it was built from. A cache
 * change marks it `stale` instead of dropping it: the next read rebuilds from
 * the current inputs and hands back the previous rows, and the previous value
 * itself, wherever their inputs are unchanged. An envelope whose base, slot
 * membership and order, entity objects and row metadata are all unchanged
 * keeps its value; one whose inputs changed keeps every unchanged row object.
 */
interface MaterializedEnvelope {
  value: TaskCacheValue;
  stale: boolean;
  base: TaskCacheValue;
  /** Each slot's ordered ids, as they were when `value` was built. */
  slotIds: Record<string, readonly string[]>;
  /** Keyed by `${slot}:${taskId}`; only resident tasks have a row. */
  rows: Map<string, MaterializedRow>;
  snapshotEntity?: TaskEntity;
}

function sameRecord(a: TaskCacheRecord | undefined, b: TaskCacheRecord | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
  );
}

/** `previous` when it holds exactly `next`'s rows, so an unchanged list keeps
 *  its identity. */
function shareRows(
  next: readonly TaskCacheRecord[],
  previous: TaskCacheValue,
): readonly TaskCacheRecord[] {
  return Array.isArray(previous) &&
    previous.length === next.length &&
    next.every((row, index) => previous[index] === row)
    ? (previous as readonly TaskCacheRecord[])
    : next;
}

interface SliceVersionHeal {
  observedVersion: number;
  requestedVersion: number;
}

const VERSION_MEMORY_LIMIT = 256;

export type TaskEntityUpdate = Partial<Omit<TaskEntity, "id">> & { id?: string };
/**
 * `ignored` is a frame this cache already processed — the same frame reaches
 * `/ws/ui` and `/ws/user`, so every frame arrives twice. `superseded` is a
 * frame processed for the first time whose task has already been carried past
 * it by a snapshot, list or card read: the entity needs nothing, but the
 * frame's lazy slices and actions still do.
 */
export type TaskEntityFrameResult = "applied" | "ignored" | "superseded" | "mismatch" | "invalid";

const ENTITY_KEYS = [
  "id",
  "projectId",
  "number",
  "slug",
  "kind",
  "source",
  "loopId",
  "title",
  "briefExcerpt",
  "deliveryCode",
  "createdBy",
  "participantUserIds",
  "relatedTaskId",
  "labelId",
  "textSeq",
  "goalTaskId",
  "parentTaskId",
  "userManaged",
  "errorArchived",
  "promotedToBacklogAt",
  "progressPct",
  "progressNote",
  "cycle",
  "phase",
  "outcome",
  "closure",
  "planGate",
  "assessMode",
  "phaseChangedAt",
  "finishedAt",
  "pausedAt",
  "pausedBy",
  "agentWorking",
  "agentDreaming",
  "agentSlotWaiting",
  "degraded",
  "openUserQuestion",
  "findingDecisionNeeded",
  "ciRunning",
  "hasAmbiguousRuntimeInputEffect",
  "codeTargetPushRefused",
  "planValidationRunning",
  "codeValidationRunning",
  "quotaPausedUntil",
  "followup",
  "reviewTargetId",
  "agentInputPending",
  "resultValidationOwed",
  "reviewChecksPending",
  "ciReportDueBy",
  "ciOutcomeHandoff",
  "version",
  "updatedAt",
] as const satisfies readonly (keyof TaskEntity)[];
/** Fails the build when a `TaskEntity` field is missing above: `splitEntity`
 * would drop every card, since the schema requires each field. */
const ENTITY_KEYS_COMPLETE: [Exclude<keyof TaskEntity, (typeof ENTITY_KEYS)[number]>] extends [
  never,
]
  ? true
  : never = true;
void ENTITY_KEYS_COMPLETE;

function isRecord(value: TaskCacheValue): value is TaskCacheRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function splitEntity(value: TaskCacheValue): { entity: TaskEntity; meta: TaskCacheRecord } | null {
  if (!isRecord(value)) return null;
  const picked: TaskCacheRecord = {};
  const entityKeySet = new Set<string>(ENTITY_KEYS);
  const meta = Object.fromEntries(Object.entries(value).filter(([key]) => !entityKeySet.has(key)));
  for (const key of ENTITY_KEYS) {
    picked[key] = value[key];
  }
  const parsed = taskEntitySchema.safeParse(picked);
  return parsed.success ? { entity: parsed.data, meta } : null;
}

/** Read the canonical entity seed from the detail envelope. */
export function taskEntityFromSnapshot(snapshot: TaskCacheValue): TaskEntity | null {
  if (!isRecord(snapshot) || !isRecord(snapshot.task)) return null;
  const task = snapshot.task;
  const candidate = Object.fromEntries(ENTITY_KEYS.map((key) => [key, task[key]]));
  const parsed = taskEntitySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * The task a snapshot envelope reads. The slot names it while the entity is
 * resident; the query input names it always, so a stripped slot still points
 * at its task.
 */
function snapshotTaskId(envelope: Pick<NormalizedEnvelope, "slots" | "input">): string | undefined {
  const slotted = envelope.slots.task?.[0];
  if (slotted) return slotted;
  return typeof envelope.input.taskId === "string" ? envelope.input.taskId : undefined;
}

function pathOf(queryKey: QueryKey): string | null {
  const head = queryKey[0];
  return Array.isArray(head) ? (head as readonly string[]).join(".") : null;
}

function inputOf(queryKey: QueryKey): TaskCacheRecord {
  const second = queryKey[1] as TaskCacheValue;
  if (!isRecord(second)) return {};
  const input = second.input;
  return isRecord(input) ? input : {};
}

function isArchived(entity: TaskEntity): boolean {
  if (entity.phase !== "closed") return false;
  return (
    entity.outcome === "success" ||
    entity.outcome === "abandoned" ||
    (entity.outcome === "error" && entity.errorArchived)
  );
}

/** Which envelopes a membership update revisits. */
interface MembershipScope {
  /** Envelope keys whose membership is already decided. */
  skipKeys: ReadonlySet<string>;
  /** Skip envelopes of projects the entity neither is nor was in. */
  ownProjectOnly: boolean;
}

function entityVersionWins(current: TaskEntity | undefined, incoming: TaskEntity): boolean {
  if (!current) return true;
  if (incoming.version === null) return current.version === null;
  if (current.version === null) return true;
  return incoming.version > current.version;
}

/** Insertion-ordered, bounded: the oldest task falls out at the cap. */
function rememberVersion(versions: Map<string, number>, taskId: string, version: number): void {
  versions.delete(taskId);
  versions.set(taskId, version);
  while (versions.size > VERSION_MEMORY_LIMIT) {
    const oldest = versions.keys().next().value;
    if (oldest === undefined) break;
    versions.delete(oldest);
  }
}

function sameEntity(a: TaskEntity, b: TaskEntity): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function changedEntityKeys(before: TaskEntity, after: TaskEntity): Set<keyof TaskEntity> {
  const changed = new Set<keyof TaskEntity>();
  for (const key of ENTITY_KEYS) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.add(key);
  }
  return changed;
}

/**
 * Canonical client-side task storage. Query caches keep transport envelopes;
 * every task-shaped consumer resolves its rows through this map.
 */
export class TaskEntityCache {
  private readonly entities = new Map<string, TaskEntity>();
  private readonly tombstoneVersions = new Map<string, number>();
  /**
   * Version of an entity garbage-collected because no envelope held it. A heal
   * for a task outside every list installs it and the next collection drops it;
   * this keeps "carried to version N" so the heal terminates and a repeated
   * frame at or below N is superseded instead of healing again.
   */
  private readonly releasedVersions = new Map<string, number>();
  /** Highest frame `toVersion` handed to `applyFrame`, per task. */
  private readonly processedFrameVersions = new Map<string, number>();
  private readonly envelopes = new Map<string, NormalizedEnvelope>();
  private readonly canonicalReadCursors = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private emitQueued = false;
  private revision = 0;
  private invalidate: ((queryKey: QueryKey) => void) | null = null;
  private queryKeys = new Map<string, QueryKey>();
  private queryClient: QueryClient | null = null;
  private readonly sliceVersionHeals = new Map<string, SliceVersionHeal>();
  /**
   * Snapshot envelopes whose task is not resident and whose query was asked to
   * refetch. One request per miss: the latch clears when the task is resident
   * again or the envelope is released.
   */
  private readonly snapshotRefetches = new Set<string>();
  /** Requested refetches not yet handed to a query client. */
  private readonly pendingSnapshotRefetches = new Set<string>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getRevision = (): number => this.revision;

  get(id: string): TaskEntity | undefined {
    return this.entities.get(id);
  }

  /**
   * Id of the resident task numbered `number` in `projectId`. `tasks.number`
   * is unique per project and never changes, so a resident row answers the
   * task route without asking the server.
   */
  findTaskId(projectId: string, number: number): string | undefined {
    for (const entity of this.entities.values()) {
      if (entity.projectId === projectId && entity.number === number) return entity.id;
    }
    return undefined;
  }

  /**
   * How far this cache has been carried for a task: the resident entity's
   * version, or the version it was deleted at. Every heal decision compares
   * against this rather than against the entity alone, so a deleted task does
   * not read as "infinitely behind".
   */
  effectiveVersion(id: string): number | undefined {
    const version = this.entities.get(id)?.version;
    if (version !== null && version !== undefined) return version;
    return this.tombstoneVersions.get(id) ?? this.releasedVersions.get(id);
  }

  /**
   * What this cache knows of a task, kept apart by cause: a resident entity, a
   * deletion (tombstone), a collection no envelope asked for (released), or
   * nothing (a live `card: null` removal clears every trace).
   */
  knownTask(
    id: string,
  ):
    | { state: "resident"; entity: TaskEntity }
    | { state: "deleted" | "released"; version: number }
    | { state: "unknown" } {
    const entity = this.entities.get(id);
    if (entity) return { state: "resident", entity };
    const deleted = this.tombstoneVersions.get(id);
    if (deleted !== undefined) return { state: "deleted", version: deleted };
    const released = this.releasedVersions.get(id);
    if (released !== undefined) return { state: "released", version: released };
    return { state: "unknown" };
  }

  retainEntities(ownerKey: string, entities: readonly TaskEntity[]): void {
    this.hydrate(`references:${ownerKey}`, "references", {}, entities);
  }

  releaseEntities(ownerKey: string): void {
    this.release(`references:${ownerKey}`);
  }

  entityCount(): number {
    return this.entities.size;
  }

  hasEnvelope(key: string): boolean {
    return this.envelopes.has(key);
  }

  attach(queryClient: QueryClient): () => void {
    this.queryClient = queryClient;
    registerCardCursorCache(queryClient, this);
    this.invalidate = (queryKey) => {
      void observeClientWork(queryClient.invalidateQueries({ queryKey, exact: true }));
    };
    for (const query of queryClient.getQueryCache().getAll()) {
      if (query.state.data !== undefined) {
        this.hydrateQuery(query.queryKey, query.state.data as TaskCacheValue, false);
      }
    }
    for (const query of queryClient.getQueryCache().getAll()) {
      if (query.state.data !== undefined) {
        this.observeSliceVersion(query.queryKey, query.state.data as TaskCacheValue);
      }
    }
    this.flushSnapshotRefetches();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      const query = event.query;
      const queryKey = query.queryKey as QueryKey;
      const key = hashKey(queryKey);
      if (event.type === "removed") {
        this.canonicalReadCursors.delete(key);
        this.release(key);
      } else {
        if (
          event.type === "updated" &&
          event.action.type === "fetch" &&
          pathOf(queryKey) === "task.list"
        ) {
          const projectId = inputOf(queryKey).projectId;
          this.captureCanonicalReadCursor(
            queryKey,
            typeof projectId === "string"
              ? (getAppliedCardCursors(queryClient).get(projectId) ?? 0)
              : 0,
          );
        }
        if (query.state.data === undefined) return;
        // Only `added` and `updated` carry a data change. The observer events
        // carry the data the query already had, and React Query fires one of
        // them INSIDE a render: `useQuery` builds its `QueryObserver` in a
        // state initializer, and the constructor reports its first result as
        // `observerResultsUpdated`. Filling the envelope there is a read-side
        // fill, the same one `useNormalizedData` does in render; notifying is
        // not — a subscriber's setState mid-render is React's "Cannot update a
        // component while rendering a different component". So the fill
        // happens now and the notification once the render is over.
        if (event.type === "added" || event.type === "updated") {
          this.hydrateQuery(queryKey, query.state.data as TaskCacheValue);
        } else if (this.hydrateQuery(queryKey, query.state.data as TaskCacheValue, false)) {
          this.emitAfterRender();
        }
        if (
          event.type === "updated" &&
          event.action.type === "success" &&
          !event.action.manual &&
          pathOf(queryKey) === "task.list"
        ) {
          this.setCoveredCursor(queryKey, this.canonicalReadCursor(queryKey), true);
        }
        if (event.type === "updated") {
          this.observeSliceVersion(queryKey, query.state.data as TaskCacheValue);
        }
      }
    });
    return () => {
      unsubscribe();
      if (this.queryClient === queryClient) {
        this.queryClient = null;
        this.invalidate = null;
        this.sliceVersionHeals.clear();
      }
    };
  }

  /** Fills the query's envelope. False when there was nothing to fill. */
  hydrateQuery(queryKey: QueryKey, data: TaskCacheValue, notify = true): boolean {
    if (this.envelopes.get(hashKey(queryKey))?.base === data) return false;
    return this.fillQuery(queryKey, data, notify);
  }

  /**
   * Rebuild an envelope from data that decides its membership outright (an
   * exact list read), even when it is the envelope's current base: structural
   * sharing keeps the old reference for an equal response, while resident rows
   * may have been inserted since.
   */
  rehydrateQuery(queryKey: QueryKey, data: TaskCacheValue): void {
    this.fillQuery(queryKey, data, true);
  }

  private fillQuery(queryKey: QueryKey, data: TaskCacheValue, notify: boolean): boolean {
    const key = hashKey(queryKey);
    const path = pathOf(queryKey);
    const kind = taskEntityEnvelopeKind(path);
    if (kind === null) return false;
    const rows = kind === "references" && isRecord(data) ? data.taskEntities : data;
    this.hydrate(
      key,
      kind,
      inputOf(queryKey),
      rows,
      queryKey,
      kind === "references" ? false : notify,
    );
    if (kind === "references") {
      const envelope = this.envelopes.get(key);
      if (envelope) envelope.base = data;
      if (notify) this.emit();
    }
    return true;
  }

  hydrate(
    key: string,
    kind: EnvelopeKind,
    input: TaskCacheRecord,
    data: TaskCacheValue,
    queryKey?: QueryKey,
    notify = true,
  ): void {
    this.invalidateMaterialized();
    const slots: Record<string, string[]> = {};
    const meta = new Map<string, TaskCacheRecord>();
    let stale = false;
    let snapshotMiss = false;
    let rawOnly = false;
    const addRows = (slot: string, rows: TaskCacheValue): void => {
      if (!Array.isArray(rows)) return;
      const ids: string[] = [];
      for (const row of rows as readonly TaskCacheValue[]) {
        const split = splitEntity(row);
        if (!split) continue;
        if (!this.install(split.entity)) stale = true;
        ids.push(split.entity.id);
        meta.set(`${slot}:${split.entity.id}`, split.meta);
      }
      slots[slot] = ids;
    };

    if (kind === "search" && isRecord(data)) {
      addRows("backlog", data.backlog);
      addRows("archive", data.archive);
    } else if (kind === "snapshot") {
      const entity = taskEntityFromSnapshot(data);
      if (entity) {
        if (!this.install(entity)) stale = true;
        slots.task = [entity.id];
        snapshotMiss = !stale && !this.entities.has(entity.id);
      } else {
        rawOnly = isRecord(data);
      }
    } else {
      addRows("items", data);
    }
    const previous = this.envelopes.get(key);
    const coveredCursor = kind === "list" ? (previous?.coveredCursor ?? 0) : undefined;
    // A refill of the same membership keeps the rows whose entity and row
    // fields it did not change.
    const materialized = previous?.kind === kind ? previous.materialized : undefined;
    this.envelopes.set(key, {
      kind,
      input,
      slots,
      meta,
      base: data,
      coveredCursor,
      rawOnly,
      materialized,
    });
    if (queryKey) this.queryKeys.set(key, queryKey);
    if (kind === "snapshot") {
      // A tombstoned task answered by this read is a local miss: the server
      // decides whether the task still exists.
      if (snapshotMiss) this.requestSnapshotRefetch(key);
      else this.snapshotRefetches.delete(key);
    }
    this.collectGarbage();
    // A row older than a released version stays out of the envelope until a
    // fresh read supplies a baseline at or above it.
    if (stale && queryKey) this.invalidate?.(queryKey);
    if (notify) this.emit();
  }

  release(key: string): void {
    if (!this.envelopes.delete(key)) return;
    this.queryKeys.delete(key);
    this.snapshotRefetches.delete(key);
    this.pendingSnapshotRefetches.delete(key);
    this.collectGarbage();
    this.emit();
  }

  captureCanonicalReadCursor(queryKey: QueryKey, cursor: number): void {
    this.canonicalReadCursors.set(hashKey(queryKey), cursor);
  }

  canonicalReadCursor(queryKey: QueryKey): number {
    return this.canonicalReadCursors.get(hashKey(queryKey)) ?? 0;
  }

  getCoveredCursor(queryKey: QueryKey): number | undefined {
    return this.envelopes.get(hashKey(queryKey))?.coveredCursor;
  }

  setCoveredCursor(queryKey: QueryKey, cursor: number, canonical = false): void {
    const envelope = this.envelopes.get(hashKey(queryKey));
    if (envelope?.kind !== "list") return;
    envelope.coveredCursor = canonical ? cursor : Math.max(envelope.coveredCursor ?? 0, cursor);
  }

  /** Lowest coverage across imported list variants in each project. */
  getProjectCoveredCursors(): ReadonlyMap<string, number> {
    const cursors = new Map<string, number>();
    for (const envelope of this.envelopes.values()) {
      const projectId = envelope.input.projectId;
      if (
        envelope.kind !== "list" ||
        typeof projectId !== "string" ||
        envelope.coveredCursor === undefined
      )
        continue;
      cursors.set(
        projectId,
        Math.min(cursors.get(projectId) ?? envelope.coveredCursor, envelope.coveredCursor),
      );
    }
    return cursors;
  }

  exportCheckpoint(): TaskEntityCacheCheckpoint {
    const envelopes: TaskEntityCheckpointEnvelope[] = [];
    for (const [key, envelope] of this.envelopes) {
      if (envelope.kind === "references") continue;
      const queryKey = this.queryKeys.get(key);
      if (!queryKey) continue;
      const query = this.queryClient?.getQueryCache().get(key);
      if (
        envelope.kind === "list" &&
        (envelope.coveredCursor === undefined ||
          (this.queryClient && (!query?.isActive() || query.state.isInvalidated)))
      )
        continue;
      let base: TaskCacheValue = [];
      let slots = envelope.slots;
      if (envelope.kind === "search" && isRecord(envelope.base)) {
        base = { ...envelope.base, backlog: [], archive: [] };
      } else if (envelope.kind === "snapshot") {
        // Only a snapshot with its resident task persists: a restored envelope
        // must materialize the task, never a stand-in for "not found".
        const taskId = snapshotTaskId(envelope);
        if (!isRecord(envelope.base) || !taskId || !this.entities.has(taskId)) continue;
        slots = { ...envelope.slots, task: [taskId] };
        const task = isRecord(envelope.base.task) ? envelope.base.task : {};
        base = {
          ...envelope.base,
          task: Object.fromEntries(
            Object.entries(task).filter(
              ([field]) => !ENTITY_KEYS.some((entityKey) => entityKey === field),
            ),
          ),
        };
      }
      envelopes.push({
        key,
        kind: envelope.kind,
        input: envelope.input,
        queryKey: queryKey as TaskCacheValue[],
        slots,
        meta: [...envelope.meta],
        base,
        coveredCursor: envelope.coveredCursor,
      });
    }
    const retained = new Set(envelopes.flatMap((envelope) => Object.values(envelope.slots).flat()));
    return taskEntityCacheCheckpointSchema.parse({
      entities: [...this.entities.values()].filter((entity) => retained.has(entity.id)),
      envelopes,
      tombstoneVersions: [...this.tombstoneVersions],
      releasedVersions: [...this.releasedVersions],
    });
  }

  /** Install rows and memberships together before collecting unretained entities. */
  importCheckpoint(value: TaskEntityCacheCheckpoint): void {
    const checkpoint = taskEntityCacheCheckpointSchema.parse(value);
    for (const [id, version] of checkpoint.tombstoneVersions) {
      rememberVersion(
        this.tombstoneVersions,
        id,
        Math.max(this.tombstoneVersions.get(id) ?? 0, version),
      );
      const resident = this.entities.get(id);
      if (resident?.version != null && resident.version <= version) this.remove(id);
    }
    for (const [id, version] of checkpoint.releasedVersions) {
      rememberVersion(
        this.releasedVersions,
        id,
        Math.max(this.releasedVersions.get(id) ?? 0, version),
      );
    }
    for (const entity of checkpoint.entities) this.install(entity);
    for (const envelope of checkpoint.envelopes) {
      let slots = envelope.slots;
      if (envelope.kind === "snapshot") {
        // Heal a snapshot whose task slot was stripped while its entity stayed
        // resident; drop one whose task is gone, so the next read refetches.
        const taskId = snapshotTaskId(envelope);
        if (!taskId || !this.entities.has(taskId) || !isRecord(envelope.base)) continue;
        slots = { ...slots, task: [taskId] };
      }
      this.envelopes.set(envelope.key, { ...envelope, slots, meta: new Map(envelope.meta) });
      this.queryKeys.set(envelope.key, envelope.queryKey);
    }
    this.collectGarbage();
    this.emit();
  }

  materialize(key: string): TaskCacheValue {
    const envelope = this.envelopes.get(key);
    if (!envelope) return undefined;
    const previous = envelope.materialized;
    if (previous && !previous.stale) return previous.value;
    if (previous && envelope.kind !== "snapshot" && this.sameRowInputs(envelope, previous)) {
      // An unrelated change: no rebuild, no sort.
      previous.stale = false;
      return previous.value;
    }
    const builtRows = new Map<string, MaterializedRow>();
    const rows = (slot: string, compare?: (a: TaskEntity, b: TaskEntity) => number) => {
      const entities = (envelope.slots[slot] ?? []).flatMap((id) => {
        const entity = this.entities.get(id);
        return entity ? [entity] : [];
      });
      if (compare) entities.sort(compare);
      return entities.map((entity): TaskCacheRecord => {
        const rowKey = `${slot}:${entity.id}`;
        const meta = envelope.meta.get(rowKey);
        const prior = previous?.rows.get(rowKey);
        const row =
          prior?.entity === entity && sameRecord(prior.meta, meta)
            ? prior.row
            : { ...(meta ?? {}), ...entity };
        builtRows.set(rowKey, { entity, meta, row });
        return row;
      });
    };
    const sameBase = previous !== undefined && previous.base === envelope.base;
    let value: TaskCacheValue;
    let snapshotEntity: TaskEntity | undefined;
    if (envelope.kind === "search" && isRecord(envelope.base)) {
      const prior = previous && isRecord(previous.value) ? previous.value : undefined;
      const backlog = shareRows(rows("backlog"), prior?.backlog);
      const archive = shareRows(rows("archive"), prior?.archive);
      value =
        sameBase && prior?.backlog === backlog && prior.archive === archive
          ? prior
          : { ...envelope.base, backlog, archive };
    } else if (envelope.kind === "snapshot") {
      const id = isRecord(envelope.base) ? snapshotTaskId(envelope) : undefined;
      snapshotEntity = id ? this.entities.get(id) : undefined;
      if (sameBase && previous.snapshotEntity === snapshotEntity) {
        value = previous.value;
      } else if (!isRecord(envelope.base)) {
        // The server's own answer (`null` for a task outside the project).
        value = envelope.base;
      } else if (!snapshotEntity) {
        // A task missing from this cache is a miss, not "not found": the
        // query refetches and the server's answer decides.
        value = envelope.rawOnly ? envelope.base : undefined;
      } else if (!isRecord(envelope.base.task)) {
        value = envelope.base;
      } else {
        value = {
          ...envelope.base,
          viewVersion: snapshotEntity.version,
          task: { ...envelope.base.task, ...snapshotEntity },
          taskState: taskPresentationStateFromEntity(snapshotEntity),
        };
      }
    } else if (envelope.kind === "references" && isRecord(envelope.base)) {
      const prior = previous && isRecord(previous.value) ? previous.value : undefined;
      const taskEntities = shareRows(rows("items"), prior?.taskEntities);
      value =
        sameBase && prior?.taskEntities === taskEntities
          ? prior
          : { ...envelope.base, taskEntities };
    } else if (envelope.kind === "done") {
      // Sorted against resident entities: an HTTP install (another query's
      // read, or a stale `listDone` response) replaces a row's `finishedAt`
      // without passing through `updateMembership`.
      value = shareRows(rows("items", compareDoneTasks), previous?.value);
    } else {
      value = shareRows(rows("items"), previous?.value);
    }
    envelope.materialized = {
      value,
      stale: false,
      base: envelope.base,
      slotIds: Object.fromEntries(
        Object.entries(envelope.slots).map(([slot, ids]) => [slot, [...ids]]),
      ),
      rows: builtRows,
      snapshotEntity,
    };
    return value;
  }

  /** Whether `previous` was built from exactly the envelope's current base,
   *  slot order, resident entity objects and row fields. */
  private sameRowInputs(envelope: NormalizedEnvelope, previous: MaterializedEnvelope): boolean {
    if (previous.base !== envelope.base) return false;
    const slots = Object.keys(envelope.slots);
    if (slots.length !== Object.keys(previous.slotIds).length) return false;
    for (const slot of slots) {
      const ids = envelope.slots[slot] ?? [];
      const priorIds = previous.slotIds[slot];
      if (priorIds?.length !== ids.length) return false;
      for (let index = 0; index < ids.length; index += 1) {
        const id = ids[index];
        if (id === undefined || priorIds[index] !== id) return false;
        const rowKey = `${slot}:${id}`;
        const prior = previous.rows.get(rowKey);
        const entity = this.entities.get(id);
        if (entity === undefined ? prior !== undefined : prior?.entity !== entity) return false;
        if (prior && prior.meta !== envelope.meta.get(rowKey)) return false;
      }
    }
    return true;
  }

  apply(
    taskId: string,
    update: TaskEntity | TaskEntityUpdate | null,
  ): "applied" | "ignored" | "invalid" {
    if (update === null) {
      this.tombstoneVersions.delete(taskId);
      const changed = this.remove(taskId);
      if (changed) this.emit();
      return changed ? "applied" : "ignored";
    }

    const current = this.entities.get(taskId);
    const candidate = taskEntitySchema.safeParse({ ...current, ...update, id: taskId });
    if (!candidate.success) return "invalid";
    if (!this.accept(candidate.data)) return "ignored";
    this.collectGarbage();
    this.emit();
    return "applied";
  }

  /**
   * Apply one reconnect page (`task.listCardChanges`) as the live frames it
   * replays: each card goes through `apply`'s guards, and each deletion leaves
   * a tombstone. A card the page names is newer than anything a read started
   * before it can carry, so recording it here, even for a task no envelope
   * keeps (collection then remembers its version), refuses that older read.
   *
   * `reconciledKeys` are the lists the page itself just merged or read exactly;
   * their membership is already decided through this page, so they are neither
   * rebuilt nor sent to an exact fetch. Only envelopes of a card's own project
   * are revisited.
   */
  applyReplayedPage(page: {
    cards: readonly TaskEntity[];
    deletions: readonly { taskId: string; cardChangeSeq: number }[];
    reconciledKeys: ReadonlySet<string>;
  }): void {
    let changed = false;
    for (const { taskId, cardChangeSeq } of page.deletions) {
      const resident = this.entities.get(taskId);
      if (resident && (resident.version === null || resident.version <= cardChangeSeq)) {
        changed = this.remove(taskId) || changed;
      }
      this.rememberTombstone(
        taskId,
        Math.max(this.tombstoneVersions.get(taskId) ?? 0, cardChangeSeq),
      );
    }
    for (const card of page.cards) {
      const parsed = taskEntitySchema.safeParse(card);
      if (!parsed.success) continue;
      changed =
        this.accept(parsed.data, { skipKeys: page.reconciledKeys, ownProjectOnly: true }) ||
        changed;
    }
    if (!changed) return;
    this.collectGarbage();
    this.emit();
  }

  /** Install a full entity that wins over the resident one; false when refused. */
  private accept(entity: TaskEntity, membership?: MembershipScope): boolean {
    const taskId = entity.id;
    const current = this.entities.get(taskId);
    const tombstoneVersion = this.tombstoneVersions.get(taskId);
    if (
      tombstoneVersion !== undefined &&
      entity.version !== null &&
      entity.version <= tombstoneVersion
    )
      return false;
    if (this.olderThanReleased(entity)) return false;
    if (!entityVersionWins(current, entity)) return false;
    if (current && sameEntity(current, entity)) return false;
    const changed = current ? changedEntityKeys(current, entity) : new Set(ENTITY_KEYS);
    this.entities.set(taskId, entity);
    this.tombstoneVersions.delete(taskId);
    this.releasedVersions.delete(taskId);
    if (!current) this.restoreSnapshotSlots(taskId);
    this.updateMembership(entity, current, changed, membership);
    return true;
  }

  /**
   * Apply one wire frame only when its predecessor is the resident baseline.
   * Project-global versions may jump, so contiguity is defined by the explicit
   * `fromVersion`, not by `toVersion - 1`.
   *
   * A frame the cache cannot apply leaves the resident entity in place. The
   * heal that follows refills it; deleting it first would blank every view
   * reading through this cache for the length of an HTTP round trip.
   */
  applyFrame(frame: TaskEntityChangeFrame): TaskEntityFrameResult {
    const processedVersion = this.processedFrameVersions.get(frame.taskId);
    if (processedVersion !== undefined && frame.toVersion <= processedVersion) return "ignored";
    rememberVersion(this.processedFrameVersions, frame.taskId, frame.toVersion);

    const current = this.entities.get(frame.taskId);
    const residentVersion = this.effectiveVersion(frame.taskId);
    if (residentVersion !== undefined && frame.toVersion <= residentVersion) return "superseded";
    if (
      current === undefined ||
      current.projectId !== frame.projectId ||
      current.version !== frame.fromVersion
    ) {
      return "mismatch";
    }

    if (frame.entity === null) {
      const changed = this.remove(frame.taskId);
      this.rememberTombstone(frame.taskId, frame.toVersion);
      if (changed) this.emit();
      return "applied";
    }

    const candidate = taskEntitySchema.safeParse({
      ...current,
      ...frame.entity,
      id: frame.taskId,
      projectId: frame.projectId,
      version: frame.toVersion,
    });
    if (!candidate.success) return "invalid";
    const changed = changedEntityKeys(current, candidate.data);
    this.entities.set(frame.taskId, candidate.data);
    this.tombstoneVersions.delete(frame.taskId);
    this.releasedVersions.delete(frame.taskId);
    this.updateMembership(candidate.data, current, changed);
    this.collectGarbage();
    this.emit();
    return "applied";
  }

  /**
   * Install the authoritative entity returned by a full HTTP heal.
   *
   * `atVersion` is the frame version the heal was chasing. A heal that comes
   * back empty records the tombstone there, so the task reads as "carried to
   * that version" instead of as unknown, and the heal loop terminates.
   */
  hydrateEntity(taskId: string, entity: TaskEntity | null, atVersion?: number): void {
    if (entity === null) {
      const removed = this.remove(taskId);
      // A not-found read never weakens a deletion already known at a later
      // version (a replayed page's tombstone, for one).
      const known = this.tombstoneVersions.get(taskId);
      const fence = atVersion === undefined ? known : Math.max(known ?? atVersion, atVersion);
      if (fence !== undefined) this.rememberTombstone(taskId, fence);
      if (removed) this.emit();
      return;
    }
    if (entity.id !== taskId) return;
    const current = this.entities.get(taskId);
    const tombstoneVersion = this.tombstoneVersions.get(taskId);
    if (
      tombstoneVersion !== undefined &&
      entity.version !== null &&
      entity.version <= tombstoneVersion
    ) {
      return;
    }
    if (this.olderThanReleased(entity)) return;
    if (!entityVersionWins(current, entity)) return;
    const changed = current ? changedEntityKeys(current, entity) : new Set(ENTITY_KEYS);
    this.entities.set(taskId, entity);
    this.tombstoneVersions.delete(taskId);
    this.releasedVersions.delete(taskId);
    if (!current) this.restoreSnapshotSlots(taskId);
    this.updateMembership(entity, current, changed);
    this.collectGarbage();
    this.emit();
  }

  /**
   * Lazy slices carry the task version they read. Compare that version with
   * the normalized resident once, at query-cache ingress. A slice ahead of the
   * resident requests one snapshot heal for the task, regardless of how many
   * components observe that slice.
   */
  private observeSliceVersion(queryKey: QueryKey, data: TaskCacheValue): void {
    if (!VERSIONED_TASK_SLICE_PATHS.has(pathOf(queryKey) ?? "") || !isRecord(data)) return;
    const input = inputOf(queryKey);
    const taskId = input.taskId;
    const projectId = input.projectId;
    const observedVersion = data.viewVersion;
    if (
      typeof taskId !== "string" ||
      typeof projectId !== "string" ||
      typeof observedVersion !== "number" ||
      !Number.isSafeInteger(observedVersion)
    ) {
      return;
    }
    const resident = this.entities.get(taskId);
    if (
      resident?.projectId !== projectId ||
      resident.version === null ||
      observedVersion <= resident.version
    ) {
      return;
    }

    const pending = this.sliceVersionHeals.get(taskId);
    if (pending) {
      pending.observedVersion = Math.max(pending.observedVersion, observedVersion);
      return;
    }
    const heal = { observedVersion, requestedVersion: observedVersion };
    this.sliceVersionHeals.set(taskId, heal);
    this.startSliceVersionHeal(taskId, projectId, heal);
  }

  private startSliceVersionHeal(taskId: string, projectId: string, heal: SliceVersionHeal): void {
    void observeClientWork(this.healSliceVersion(taskId, projectId, heal)).catch(() => {
      if (this.sliceVersionHeals.get(taskId) === heal) this.sliceVersionHeals.delete(taskId);
    });
  }

  private async healSliceVersion(
    taskId: string,
    projectId: string,
    heal: SliceVersionHeal,
  ): Promise<void> {
    const queryClient = this.queryClient;
    if (!queryClient) {
      this.sliceVersionHeals.delete(taskId);
      return;
    }
    await queryClient.invalidateQueries({
      predicate: (query) => {
        if (pathOf(query.queryKey) !== "task.snapshot") return false;
        const input = inputOf(query.queryKey);
        return input.taskId === taskId && input.projectId === projectId;
      },
    });
    if (this.sliceVersionHeals.get(taskId) !== heal) return;
    const residentVersion = this.entities.get(taskId)?.version;
    if (
      residentVersion !== null &&
      residentVersion !== undefined &&
      residentVersion >= heal.observedVersion
    ) {
      this.sliceVersionHeals.delete(taskId);
      return;
    }
    if (heal.observedVersion > heal.requestedVersion) {
      heal.requestedVersion = heal.observedVersion;
      this.startSliceVersionHeal(taskId, projectId, heal);
      return;
    }
    this.sliceVersionHeals.delete(taskId);
  }

  /**
   * Install an entity read from an envelope response. Returns false when the
   * response is older than the version a collected entity was carried to: the
   * caller refetches that envelope instead of resurrecting the older row.
   */
  private install(entity: TaskEntity): boolean {
    const current = this.entities.get(entity.id);
    const tombstoneVersion = this.tombstoneVersions.get(entity.id);
    if (
      tombstoneVersion !== undefined &&
      entity.version !== null &&
      entity.version <= tombstoneVersion
    ) {
      return true;
    }
    if (this.olderThanReleased(entity)) return false;
    if (entityVersionWins(current, entity) && (!current || !sameEntity(current, entity))) {
      this.entities.set(entity.id, entity);
      this.tombstoneVersions.delete(entity.id);
      this.releasedVersions.delete(entity.id);
      if (!current) this.restoreSnapshotSlots(entity.id);
      // HTTP slices can discover a task before its creation-frame heal. Keep
      // resident list membership in sync with every accepted entity baseline.
      const changed = current ? changedEntityKeys(current, entity) : new Set(ENTITY_KEYS);
      this.updateMembership(entity, current, changed);
    }
    return true;
  }

  /** A full entity older than the version its collected predecessor reached. */
  private olderThanReleased(entity: TaskEntity): boolean {
    if (this.entities.has(entity.id)) return false;
    const released = this.releasedVersions.get(entity.id);
    return released !== undefined && entity.version !== null && entity.version < released;
  }

  private remove(taskId: string): boolean {
    this.sliceVersionHeals.delete(taskId);
    this.releasedVersions.delete(taskId);
    const existed = this.entities.delete(taskId);
    let changed = existed;
    for (const [key, envelope] of this.envelopes) {
      for (const [slot, ids] of Object.entries(envelope.slots)) {
        const next = ids.filter((id) => id !== taskId);
        if (next.length !== ids.length) {
          envelope.slots[slot] = next;
          changed = true;
          if (envelope.kind === "snapshot") this.requestSnapshotRefetch(key);
        }
      }
    }
    return changed;
  }

  /**
   * A task installed again reclaims its own snapshot envelopes. `remove`
   * strips every slot, and membership updates skip snapshots, so without this
   * the snapshot would stay a miss while its entity is resident.
   */
  private restoreSnapshotSlots(taskId: string): void {
    for (const [key, envelope] of this.envelopes) {
      if (
        envelope.kind !== "snapshot" ||
        envelope.input.taskId !== taskId ||
        !isRecord(envelope.base)
      ) {
        continue;
      }
      this.snapshotRefetches.delete(key);
      if (envelope.slots.task?.[0] !== taskId) envelope.slots.task = [taskId];
    }
  }

  private requestSnapshotRefetch(key: string): void {
    if (this.snapshotRefetches.has(key)) return;
    this.snapshotRefetches.add(key);
    this.pendingSnapshotRefetches.add(key);
    // Hydration also runs inside render; the invalidation waits for it.
    queueMicrotask(() => {
      this.flushSnapshotRefetches();
    });
  }

  /** Hand requested refetches to the attached client; `attach` flushes the rest. */
  private flushSnapshotRefetches(): void {
    const invalidate = this.invalidate;
    if (!invalidate) return;
    for (const key of this.pendingSnapshotRefetches) {
      const queryKey = this.queryKeys.get(key);
      if (queryKey && this.envelopes.has(key)) invalidate(queryKey);
    }
    this.pendingSnapshotRefetches.clear();
  }

  private rememberTombstone(taskId: string, version: number): void {
    rememberVersion(this.tombstoneVersions, taskId, version);
  }

  private updateMembership(
    entity: TaskEntity,
    previous: TaskEntity | undefined,
    changed: ReadonlySet<keyof TaskEntity>,
    scope?: MembershipScope,
  ): void {
    for (const [key, envelope] of this.envelopes) {
      if (
        envelope.kind === "search" ||
        envelope.kind === "snapshot" ||
        envelope.kind === "references"
      ) {
        continue;
      }
      if (scope?.skipKeys.has(key)) continue;
      if (
        scope?.ownProjectOnly &&
        envelope.input.projectId !== entity.projectId &&
        envelope.input.projectId !== previous?.projectId
      ) {
        continue;
      }
      const ids = envelope.slots.items ?? [];
      const wasPresent = ids.includes(entity.id);
      if (envelope.kind === "list") {
        const filter = envelope.input as TaskListFilterInput & { projectId?: string };
        const membershipChanged = [
          "projectId",
          "kind",
          "phase",
          "outcome",
          "errorArchived",
          "relatedTaskId",
          ...(filter.state
            ? [
                "planGate",
                "assessMode",
                "agentWorking",
                "agentDreaming",
                "agentSlotWaiting",
                "degraded",
                "openUserQuestion",
                "findingDecisionNeeded",
                "ciRunning",
                "hasAmbiguousRuntimeInputEffect",
                "codeTargetPushRefused",
                "planValidationRunning",
                "codeValidationRunning",
                "quotaPausedUntil",
                "followup",
                "reviewTargetId",
              ]
            : []),
        ].some((field) => changed.has(field as keyof TaskEntity));
        if (!membershipChanged && !changed.has("number")) continue;
        const kinds = filter.kinds ?? DEFAULT_TASK_LIST_KINDS;
        const referenced = (candidate: TaskEntity): boolean =>
          [...this.entities.values()].some(
            (referencer) =>
              referencer.projectId === candidate.projectId &&
              (kinds as readonly TaskEntity["kind"][]).includes(referencer.kind) &&
              !isArchived(referencer) &&
              referencer.relatedTaskId === candidate.id,
          );
        envelope.slots.items = [...this.entities.values()]
          .filter(
            (candidate) =>
              filter.projectId === candidate.projectId &&
              (taskMatchesListInput(candidate, filter) ||
                (!filter.includeArchived && isArchived(candidate) && referenced(candidate))),
          )
          .sort((left, right) => right.number - left.number)
          .map((candidate) => candidate.id);
        if (this.listNeedsExactFetch(filter, kinds, entity, previous)) {
          const queryKey = this.queryKeys.get(key);
          if (queryKey) this.invalidate?.(queryKey);
        }
        continue;
      }
      const membershipChanged = [
        "projectId",
        "kind",
        "phase",
        "outcome",
        "errorArchived",
        "source",
        "loopId",
        "goalTaskId",
        "parentTaskId",
        "userManaged",
      ].some((field) => changed.has(field as keyof TaskEntity));
      if (!membershipChanged && !changed.has("number")) continue;
      const kinds = (envelope.input.kinds ?? DEFAULT_TASK_LIST_KINDS) as ListableTaskKind[];
      const matches =
        envelope.input.projectId === entity.projectId &&
        kinds.includes(entity.kind) &&
        isArchived(entity) &&
        (!envelope.input.source || envelope.input.source === entity.source) &&
        (!envelope.input.tasksPaneOnly || (entity.goalTaskId === null && entity.source === "user"));

      // Tasks Done excludes a child whose tree is drawn in another project; that
      // depends on a remote parent's authority and lifecycle this frame doesn't
      // carry, so the server decides.
      if (envelope.input.tasksPaneOnly && matches) {
        if (!wasPresent && entity.parentTaskId !== null) {
          const queryKey = this.queryKeys.get(key);
          if (queryKey) this.invalidate?.(queryKey);
          continue;
        }
      }

      let next = ids;
      if (matches && !wasPresent) next = [...ids, entity.id];
      if (!matches && wasPresent) next = ids.filter((id) => id !== entity.id);
      if (matches) {
        next = [...next].sort((a, b) => {
          const left = this.entities.get(a);
          const right = this.entities.get(b);
          return left && right ? compareDoneTasks(left, right) : 0;
        });
      }
      envelope.slots.items = next;
    }
  }

  /**
   * Whether a non-archived list can no longer be placed from resident rows.
   * `task.list` keeps an archived task while a live listable task of the same
   * project points at it; that cross-row rule is decided locally when the
   * referencers are resident, and by an exact fetch when they may not be.
   *
   * Only the list's own project is affected. A cold install (no previous
   * entity) is not a relation change: a task healed from outside every list
   * would otherwise refetch every list on each frame.
   */
  private listNeedsExactFetch(
    filter: TaskListFilterInput & { projectId?: string },
    kinds: readonly ListableTaskKind[],
    entity: TaskEntity,
    previous: TaskEntity | undefined,
  ): boolean {
    if (filter.includeArchived) return false;
    if (filter.projectId !== entity.projectId && filter.projectId !== previous?.projectId) {
      return false;
    }
    const archivedChanged = previous !== undefined && isArchived(previous) !== isArchived(entity);
    const relationChanged =
      previous !== undefined && previous.relatedTaskId !== entity.relatedTaskId;
    if (archivedChanged || relationChanged) return true;
    // A live referencer whose target is not resident: only the server can say
    // whether that archived target joins the list.
    const target = entity.relatedTaskId;
    if (
      previous === undefined &&
      target !== null &&
      !isArchived(entity) &&
      kinds.includes(entity.kind) &&
      !this.entities.has(target)
    ) {
      return true;
    }
    // A narrowed list may omit the live referencer that keeps a cold archived
    // row visible, so the client cannot decide its membership.
    const hidesReferencers = filter.state !== undefined;
    return previous === undefined && hidesReferencers && isArchived(entity);
  }

  private collectGarbage(): void {
    const retained = new Set<string>();
    for (const envelope of this.envelopes.values()) {
      for (const ids of Object.values(envelope.slots)) for (const id of ids) retained.add(id);
    }
    for (const [id, entity] of this.entities) {
      if (retained.has(id)) continue;
      this.entities.delete(id);
      if (entity.version !== null) rememberVersion(this.releasedVersions, id, entity.version);
    }
  }

  private invalidateMaterialized(): void {
    for (const envelope of this.envelopes.values()) {
      if (envelope.materialized) envelope.materialized.stale = true;
    }
  }

  private emit(): void {
    this.invalidateMaterialized();
    this.revision += 1;
    for (const listener of this.listeners) listener();
  }

  /** `emit` after the current render, once however many fills ask for it. */
  private emitAfterRender(): void {
    if (this.emitQueued) return;
    this.emitQueued = true;
    queueMicrotask(() => {
      this.emitQueued = false;
      this.emit();
    });
  }
}
