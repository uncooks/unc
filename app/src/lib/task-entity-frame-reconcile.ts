import { onClientCacheReset } from "@/lib/client-cache/generation";
import { observeClientWork } from "@/lib/client-work-observer";
import {
  taskEntityLazySliceEnum,
  withoutAgentPatch,
  type TaskEntityChangeFrame,
  type TaskEntityLazySlice,
} from "@/lib/task-entity-frame";
import type { TaskEntityCache, TaskEntityFrameResult } from "@/lib/task-entity-cache";
import type { TaskEntity } from "@/lib/task-state/entity";

export interface TaskEntityFrameScope {
  projectId: string;
  taskId: string;
}

export interface TaskEntityFrameReconcileDependencies {
  cache: TaskEntityCache;
  /** Fence asynchronous heals on visibility, unmount and auth changes. */
  canApply?: () => boolean;
  applyFrame?: (frame: TaskEntityChangeFrame) => TaskEntityFrameResult;
  confirmEntity?: (scope: TaskEntityFrameScope) => void;
  /**
   * Patch the cached `task.agentSlice` with an applied frame's `agentPatch`.
   * False when the cache cannot take it; the frame then invalidates the slices
   * the patch stands for.
   */
  applyAgentPatch?: (frame: TaskEntityChangeFrame) => boolean;
  fetchEntity: (scope: TaskEntityFrameScope) => Promise<TaskEntity | null>;
  /** `atVersion`: a response already read at this task version needs no refetch. */
  invalidateActions: (scope: TaskEntityFrameScope, atVersion?: number) => void | Promise<void>;
  invalidateSlice: (
    scope: TaskEntityFrameScope,
    slice: TaskEntityLazySlice,
    targets?: Set<string>,
    atVersion?: number,
  ) => void | Promise<void>;
  /**
   * Children lists are keyed by the parent, not by the child a frame is about,
   * and a child's version says nothing about its parent's list. So this takes
   * no scope and no version.
   */
  invalidateChildren: () => void | Promise<void>;
  invalidateDoneReads: () => void | Promise<void>;
  trackDirectRead?: (read: Promise<void>) => void;
  whenSlicesIdle?: () => Promise<void>;
}

/**
 * Fetch rounds one heal makes while its responses come back behind the frame
 * version it is chasing. A rejected `task.entity` request ends the heal at
 * once: re-sending straight away only hammers a server that is down, and the
 * callers retry (the next frame, card recovery's backoff, the frame queue's
 * online resume).
 */
const MAX_HEAL_ROUNDS = 3;

interface EntityHealState {
  /** Highest frame version this task still has to reach. */
  outstandingVersion: number;
  inFlight: Promise<void> | null;
}

/**
 * Heal bookkeeping belongs to the cache instance, not to a hook: the same frame
 * arrives on `/ws/ui` and `/ws/user`, and other freshness paths can heal
 * concurrently with the shared frame queue.
 */
let healStatesByCache = new WeakMap<TaskEntityCache, Map<string, EntityHealState>>();
onClientCacheReset(() => {
  // Incoming sessions must not join outgoing-session HTTP reads or version targets.
  healStatesByCache = new WeakMap();
});

function healStates(cache: TaskEntityCache): Map<string, EntityHealState> {
  const existing = healStatesByCache.get(cache);
  if (existing) return existing;
  const states = new Map<string, EntityHealState>();
  healStatesByCache.set(cache, states);
  return states;
}

/** A task whose last heal never reached the version a frame named. */
export function hasOutstandingTaskEntityHeal(cache: TaskEntityCache, taskId: string): boolean {
  return healStates(cache).has(taskId);
}

function invalidateTargets(
  deps: TaskEntityFrameReconcileDependencies,
  scope: TaskEntityFrameScope,
  slices: readonly TaskEntityLazySlice[],
  actions: boolean,
  atVersion: number | undefined,
): void {
  const targets = new Set<TaskEntityLazySlice>();
  const queryTargets = new Set<string>();
  for (const slice of slices) {
    const target = slice === "usage" ? "agents" : slice;
    if (targets.has(target)) continue;
    targets.add(target);
    void observeClientWork(deps.invalidateSlice(scope, slice, queryTargets, atVersion));
  }
  if (actions) void observeClientWork(deps.invalidateActions(scope, atVersion));
}

function trackDirectRead(deps: TaskEntityFrameReconcileDependencies, work: void | Promise<void>) {
  const read = observeClientWork(work);
  if (read) {
    const completion = read.catch(() => undefined);
    deps.trackDirectRead?.(completion);
  }
}

/** A frame that adds, re-parents or deletes a task moves a parent's child list. */
function movesChildren(frame: TaskEntityChangeFrame): boolean {
  return frame.entity === null || "goalTaskId" in frame.entity || "parentTaskId" in frame.entity;
}

function healReachedTarget(cache: TaskEntityCache, taskId: string, target: number): boolean {
  if (target === 0) return true;
  const version = cache.effectiveVersion(taskId);
  return version !== undefined && version >= target;
}

async function runEntityHeal(
  deps: TaskEntityFrameReconcileDependencies,
  scope: TaskEntityFrameScope,
  state: EntityHealState,
): Promise<void> {
  for (let round = 1; ; round += 1) {
    if (deps.canApply?.() === false) return;
    // A rejection propagates. The outstanding marker stays behind, so the next
    // frame for this task — including a duplicate the cache would otherwise
    // ignore — restarts it.
    const entity = await deps.fetchEntity(scope);
    if (deps.canApply?.() === false) return;
    // Slices are staled once the server has answered, so a heal that fails
    // during an outage sends no slice requests.
    if (round === 1) {
      // A deleted task has no version its slices could have been read at.
      const atVersion =
        entity === null
          ? 0
          : Math.max(
              entity.version ?? 0,
              state.outstandingVersion,
              deps.cache.effectiveVersion(scope.taskId) ?? 0,
            );
      invalidateTargets(deps, scope, taskEntityLazySliceEnum, true, atVersion || undefined);
      trackDirectRead(deps, deps.invalidateChildren());
    }
    if (entity !== null && (entity.id !== scope.taskId || entity.projectId !== scope.projectId)) {
      throw new Error(`task entity heal returned the wrong entity for ${scope.taskId}`);
    }
    deps.cache.hydrateEntity(
      scope.taskId,
      entity,
      state.outstandingVersion === 0 ? undefined : state.outstandingVersion,
    );
    deps.confirmEntity?.(scope);
    // A newer entity may have landed from a list or snapshot read while this
    // fetch was open; `hydrateEntity` keeps the newer one, and the comparison
    // below is against that, not against what this response carried.
    if (healReachedTarget(deps.cache, scope.taskId, state.outstandingVersion)) return;
    if (round >= MAX_HEAL_ROUNDS) return;
  }
}

/**
 * Refill an entity a frame could not be applied to, and stale every lazy query
 * for the task once the entity read answers. The resident entity stays
 * readable throughout: it is replaced, never cleared first.
 *
 * Concurrent heals for one task share a single `task.entity` fetch. A frame
 * that arrives while one is open raises the version the heal has to reach, and
 * gets a follow-up round instead of a second fetch.
 */
export async function healTaskEntity(
  deps: TaskEntityFrameReconcileDependencies,
  scope: TaskEntityFrameScope,
  atVersion = 0,
): Promise<void> {
  const states = healStates(deps.cache);
  const state = states.get(scope.taskId) ?? { outstandingVersion: 0, inFlight: null };
  state.outstandingVersion = Math.max(state.outstandingVersion, atVersion);
  states.set(scope.taskId, state);
  if (state.inFlight) return state.inFlight;

  const run = (async () => {
    try {
      await runEntityHeal(deps, scope, state);
    } finally {
      state.inFlight = null;
      if (
        states.get(scope.taskId) === state &&
        healReachedTarget(deps.cache, scope.taskId, state.outstandingVersion)
      ) {
        states.delete(scope.taskId);
      }
    }
  })();
  state.inFlight = run;
  return run;
}

/** Apply one frame or heal when its explicit predecessor does not match. */
export async function reconcileTaskEntityFrame(
  deps: TaskEntityFrameReconcileDependencies,
  frame: TaskEntityChangeFrame,
): Promise<TaskEntityFrameResult> {
  const card = frame.entity;
  const prior = deps.cache.get(frame.taskId);
  const kind = card?.kind ?? prior?.kind;
  const isNested = prior?.goalTaskId != null || prior?.parentTaskId != null;
  const movesDoneReads =
    frame.lazySlices.includes("children") ||
    movesChildren(frame) ||
    (card != null &&
      (kind === "goal" || kind === "collab" || isNested) &&
      ("phase" in card || "outcome" in card || "errorArchived" in card));
  const result = deps.applyFrame ? deps.applyFrame(frame) : deps.cache.applyFrame(frame);
  const scope = { projectId: frame.projectId, taskId: frame.taskId };
  if (movesDoneReads) trackDirectRead(deps, deps.invalidateDoneReads());
  if (result === "applied" || result === "superseded") {
    // A superseded frame's patch starts from an image older than the resident.
    const patched =
      frame.agentPatch !== undefined &&
      result === "applied" &&
      (deps.applyAgentPatch?.(frame) ?? false);
    const slices = patched ? frame.lazySlices : withoutAgentPatch(frame).lazySlices;
    invalidateTargets(
      deps,
      scope,
      slices,
      frame.actions.includes("task.actions"),
      frame.entity === null ? undefined : frame.toVersion,
    );
    if (movesChildren(frame)) trackDirectRead(deps, deps.invalidateChildren());
  } else if (result === "mismatch" || result === "invalid") {
    // A heal already invalidates children lists, so a cold child — not resident
    // before its first frame, hence a mismatch — refetches its parent's list once.
    await healTaskEntity(deps, scope, frame.toVersion);
  } else if (hasOutstandingTaskEntityHeal(deps.cache, frame.taskId)) {
    await healTaskEntity(deps, scope, frame.toVersion);
  }
  return result;
}
