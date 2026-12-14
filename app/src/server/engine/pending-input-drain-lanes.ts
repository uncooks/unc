import type { AppDb } from "@/server/db/client";
import { withoutSchedulerAdmission } from "@/server/scheduler/admission-context";
import { runInBackground } from "./background";
import { commitCollectorRegistry, sharedState } from "./commit-collector-registry";
import { onCollectorDiscard } from "@/server/task-state/effects/deferred-dispatch";
import {
  currentPublicationGateKeys,
  releasePublicationGateKeys,
  runWithPublicationGateKeys,
} from "@/server/replica/publication-gate";

/**
 * Per-agent single-flight drain lanes.
 *
 * A lane serializes the drain passes of one agent inside this process and
 * dedupes fire-and-forget demand. It never adopts, hands off or reinterprets a
 * send: the durable claim and the final dispatch fence stay the only send
 * arbitration, so a pass on another replica still races through them.
 *
 * - A **background** request (post-commit flushes, sweeps, producers that
 *   ignore the outcome) starts a pass when the lane is idle, and otherwise
 *   sets the lane's one coalesced background slot and returns `queue`.
 * - A **direct** request (a caller that needs its own outcome, throw or row
 *   fence) waits for the running pass and earlier direct requests, then runs
 *   its own pass with its exact options.
 * - Inside a pass, every request is background-class and never awaited: a pass
 *   that waited on another lane could wait on itself through that lane.
 *
 * A producer that sends its own row (validation assignments, fenced
 * deliveries) reserves it in its insert transaction, before the row is
 * visible. A pass that does not own a reserved FIFO head stops there and the
 * owner's direct request runs next, ahead of other queued work. An owner's
 * pass that reaches an earlier row reserved by another owner parks: its
 * caller keeps waiting, it keeps its own reservation, and it runs again once
 * that earlier reservation is released, so owners send in row FIFO order.
 *
 * Jobs carry the publication gate keys of the rows their requester delivers
 * (`replica/publication-gate.ts`): queued, coalesced and parked jobs keep
 * them, and a pass runs with them. A `queue` result releases nothing; the pass
 * that writes the row releases its gate by key, and a direct job that rejects
 * without a send settles its keys.
 */
export type DrainLaneOutcome = string;

/** What a background request asks for; coalesced requests merge into one. */
export interface BackgroundDrainRequest {
  db: AppDb;
  kind: "ensure" | "dispatch";
  retainSettledConversationRevive: boolean;
  runtimeId?: string;
  /** Only refused frames' retry chains asked for this pass; any other demand clears it. */
  refusalRetry?: true;
}

/** Runs one background pass. `coalesced` passes first check for unclaimed input. */
export type BackgroundDrainRunner = (
  agentId: number,
  request: BackgroundDrainRequest,
  coalesced: boolean,
) => Promise<DrainLaneOutcome>;

/** Brand shared by every module copy's `DrainYieldToReservedRowError`. */
const DRAIN_YIELD_BRAND = Symbol.for("unc.DrainYieldToReservedRowError");

/**
 * Thrown by an owner's pass that reached `rowId`, an earlier row reserved by
 * another owner, before its own row. The lane parks the job instead of
 * settling it. The lane recognizes it by brand: a pass queued through another
 * module copy throws that copy's class, which fails `instanceof` here.
 */
export class DrainYieldToReservedRowError extends Error {
  readonly [DRAIN_YIELD_BRAND] = true;
  constructor(readonly rowId: string) {
    super(`pending input ${rowId} is reserved by an earlier owner`);
    this.name = "DrainYieldToReservedRowError";
  }
}

function isDrainYieldToReservedRow(error: Error): error is DrainYieldToReservedRowError {
  return (error as Error & { [DRAIN_YIELD_BRAND]?: boolean })[DRAIN_YIELD_BRAND] === true;
}

interface DirectJob {
  /** The reserved row this job's caller sends itself, if any. */
  ownedRowId: string | undefined;
  /** Publication gates of the rows this job's requester delivers. */
  gateKeys: readonly string[];
  run: () => Promise<DrainLaneOutcome>;
  resolve: (value: DrainLaneOutcome) => void;
  reject: (error: Error) => void;
}

interface BackgroundSlot {
  request: BackgroundDrainRequest;
  runner: BackgroundDrainRunner;
  /** Merged publication gates of every coalesced request. */
  gateKeys: readonly string[];
}

/** An owner's job waiting for the release of an earlier reserved row. */
interface ParkedJob {
  job: DirectJob;
  blockingRowId: string;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface Lane {
  running: boolean;
  queue: DirectJob[];
  background: BackgroundSlot | null;
  parked: ParkedJob[];
}

/**
 * One producer's hold on a reserved row. Only this handle releases it, so a
 * replayed or concurrent request for the same row cannot drop another
 * invocation's reservation.
 */
export interface PendingInputReservation {
  readonly agentId: number;
  readonly rowId: string;
}

interface LaneRegistry {
  lanes: Map<number, Lane>;
  /** Rows reserved by their producer, per target agent. Outlives the lane. */
  reserved: Map<number, Map<string, PendingInputReservation>>;
  /** Agents whose pass stopped at a reserved head, with a handle to resume on. */
  yielded: Map<number, AppDb>;
  runner?: BackgroundDrainRunner;
  hooks: DrainLaneTestHooks;
}

/** Test seams. Production leaves them unset. */
export interface DrainLaneTestHooks {
  /** Awaited after a pass settles, before the lane decides whether to exit. */
  beforeLaneExit?: (agentId: number) => Promise<void> | void;
  /** Pass duration after which the lane moves on without it. */
  watchdogMs?: number;
  /** Observes every pass the lane starts. */
  onPassStart?: (agentId: number, kind: "direct" | "background") => void;
}

const DEFAULT_WATCHDOG_MS = 60_000;

const registry = sharedState<LaneRegistry>("drainLanes", () => ({
  lanes: new Map(),
  reserved: new Map(),
  yielded: new Map(),
  hooks: {},
}));

export const drainLaneTestHooks: DrainLaneTestHooks = registry.hooks;

/** The agent whose pass the current async context runs inside, if any. */
export function activeDrainPassAgent(): number | undefined {
  return commitCollectorRegistry.activePass.getStore();
}

/** Register the runner used to resume a lane after a reservation is released. */
export function registerBackgroundDrainRunner(runner: BackgroundDrainRunner): void {
  registry.runner ??= runner;
}

function laneFor(agentId: number): Lane {
  let lane = registry.lanes.get(agentId);
  if (lane === undefined) {
    lane = { running: false, queue: [], background: null, parked: [] };
    registry.lanes.set(agentId, lane);
  }
  return lane;
}

function mergeRequest(
  current: BackgroundDrainRequest,
  next: BackgroundDrainRequest,
): BackgroundDrainRequest {
  return {
    db: current.db,
    kind: current.kind === "ensure" || next.kind === "ensure" ? "ensure" : "dispatch",
    retainSettledConversationRevive:
      current.retainSettledConversationRevive || next.retainSettledConversationRevive,
    ...(current.runtimeId !== undefined && current.runtimeId === next.runtimeId
      ? { runtimeId: current.runtimeId }
      : {}),
    ...(current.refusalRetry === true && next.refusalRetry === true
      ? { refusalRetry: true as const }
      : {}),
  };
}

/**
 * Ask for a background pass. An idle lane starts it now and the returned
 * promise settles with that pass; a busy lane coalesces it into its background
 * slot and returns `queue`. Inside any pass the request never exposes a pass
 * promise, so no pass awaits another.
 */
export function requestBackgroundDrain(
  agentId: number,
  request: BackgroundDrainRequest,
  runner: BackgroundDrainRunner,
): Promise<DrainLaneOutcome> {
  const lane = laneFor(agentId);
  const insidePass = activeDrainPassAgent() !== undefined;
  const gateKeys = currentPublicationGateKeys();
  if (lane.running || lane.queue.length > 0) {
    // Coalesced work returns immediately and can outlive the requesting pass.
    const detached = { ...request, db: withoutSchedulerAdmission(request.db) };
    lane.background = {
      request: lane.background ? mergeRequest(lane.background.request, detached) : detached,
      runner: lane.background?.runner ?? runner,
      gateKeys: [...new Set([...(lane.background?.gateKeys ?? []), ...gateKeys])],
    };
    return Promise.resolve("queue");
  }
  // Inside a pass nobody awaits this one, so it can outlive a scheduler pass
  // and its wakeup lease; it keeps only the durable owner fences.
  const detached = insidePass ? { ...request, db: withoutSchedulerAdmission(request.db) } : request;
  const pass = new Promise<DrainLaneOutcome>((resolve, reject) => {
    lane.queue.push({
      ownedRowId: undefined,
      gateKeys,
      run: () => runner(agentId, detached, false),
      resolve,
      reject,
    });
  });
  pump(agentId, lane);
  if (insidePass) {
    pass.catch((error: Error) => {
      console.error(`[drain lane] background pass for agent ${String(agentId)}:`, error);
    });
    return Promise.resolve("queue");
  }
  return pass;
}

/**
 * Run `run` as a direct pass: after the running pass and the direct requests
 * queued before it (a reserved row's owner goes ahead of unowned requests).
 * Inside a pass it degrades to a background request and resolves `fallback`.
 */
export function runDirectDrain<T extends DrainLaneOutcome>(
  agentId: number,
  run: () => Promise<T>,
  opts: {
    /** The reserved row the caller sends itself; its job goes ahead of unowned ones. */
    ownedRowId?: string;
    background: BackgroundDrainRequest;
    runner: BackgroundDrainRunner;
    fallback: T;
  },
): Promise<T> {
  if (activeDrainPassAgent() !== undefined) {
    void requestBackgroundDrain(agentId, opts.background, opts.runner);
    return Promise.resolve(opts.fallback);
  }
  const lane = laneFor(agentId);
  const result = new Promise<DrainLaneOutcome>((resolve, reject) => {
    enqueueDirect(lane, {
      ownedRowId: opts.ownedRowId,
      gateKeys: currentPublicationGateKeys(),
      run,
      resolve,
      reject,
    });
  });
  pump(agentId, lane);
  return result as Promise<T>;
}

/** Owned jobs go after earlier owned jobs and ahead of every unowned one. */
function enqueueDirect(lane: Lane, job: DirectJob): void {
  if (job.ownedRowId === undefined) {
    lane.queue.push(job);
    return;
  }
  const firstUnowned = lane.queue.findIndex((queued) => queued.ownedRowId === undefined);
  if (firstUnowned === -1) lane.queue.push(job);
  else lane.queue.splice(firstUnowned, 0, job);
}

/**
 * Hold an owner's job until `blockingRowId`'s reservation is released, by its
 * owner or by that reservation's own watchdog. The job's watchdog retries it
 * meanwhile; it keeps its own reservation while it waits.
 */
function park(agentId: number, lane: Lane, job: DirectJob, blockingRowId: string): void {
  const parked: ParkedJob = { job, blockingRowId, timer: undefined };
  lane.parked.push(parked);
  if (registry.reserved.get(agentId)?.has(blockingRowId) !== true) {
    unpark(agentId, lane, parked);
    return;
  }
  parked.timer = setTimeout(() => {
    unpark(agentId, lane, parked);
  }, registry.hooks.watchdogMs ?? DEFAULT_WATCHDOG_MS);
  parked.timer.unref();
}

function unpark(agentId: number, lane: Lane, parked: ParkedJob): void {
  const index = lane.parked.indexOf(parked);
  if (index === -1) return;
  lane.parked.splice(index, 1);
  clearTimeout(parked.timer);
  enqueueDirect(lane, parked.job);
  pump(agentId, lane);
}

/** Whether the owner of `rowId` has a job queued or parked in its lane. */
function ownerWaiting(agentId: number, rowId: string): boolean {
  const lane = registry.lanes.get(agentId);
  return (
    lane !== undefined &&
    (lane.queue.some((job) => job.ownedRowId === rowId) ||
      lane.parked.some((parked) => parked.job.ownedRowId === rowId))
  );
}

function pump(agentId: number, lane: Lane): void {
  if (lane.running) return;
  const job = lane.queue.shift();
  if (job !== undefined) {
    startPass(
      agentId,
      lane,
      "direct",
      () => runWithPublicationGateKeys(job.gateKeys, job.run),
      job.resolve,
      (error) => {
        if (isDrainYieldToReservedRow(error) && job.ownedRowId !== undefined) {
          park(agentId, lane, job, error.rowId);
          return;
        }
        releasePublicationGateKeys(job.gateKeys);
        job.reject(error);
      },
    );
    return;
  }
  const slot = lane.background;
  if (slot !== null) {
    lane.background = null;
    startPass(
      agentId,
      lane,
      "background",
      () =>
        runWithPublicationGateKeys(slot.gateKeys, () => slot.runner(agentId, slot.request, true)),
      () => undefined,
      (error) => {
        console.error(`[drain lane] background pass for agent ${String(agentId)}:`, error);
      },
    );
    return;
  }
  if (lane.parked.length === 0 && registry.lanes.get(agentId) === lane)
    registry.lanes.delete(agentId);
}

function startPass(
  agentId: number,
  lane: Lane,
  kind: "direct" | "background",
  run: () => Promise<DrainLaneOutcome>,
  resolve: (value: DrainLaneOutcome) => void,
  reject: (error: Error) => void,
): void {
  lane.running = true;
  registry.hooks.onPassStart?.(agentId, kind);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    lane.running = false;
    pump(agentId, lane);
  };
  const watchdog = setTimeout(() => {
    console.warn(
      `[drain lane] pass for agent ${String(agentId)} exceeded its watchdog; releasing the lane`,
    );
    release();
  }, registry.hooks.watchdogMs ?? DEFAULT_WATCHDOG_MS);
  watchdog.unref();
  const pass = commitCollectorRegistry.activePass.run(agentId, () => Promise.resolve().then(run));
  const settled = pass
    .then(
      (value) => {
        resolve(value);
      },
      (error: Error) => {
        reject(error);
      },
    )
    .then(async () => {
      clearTimeout(watchdog);
      if (released) return;
      try {
        await registry.hooks.beforeLaneExit?.(agentId);
      } catch (error) {
        console.error("[drain lane] beforeLaneExit hook:", error);
      }
      release();
    });
  // Tracked like other detached work, so `flushBackgroundWork` waits for the
  // pass and for the next one its release starts.
  runInBackground(`drain lane pass for agent ${String(agentId)}`, () => settled);
}

/**
 * Reserve a row for the producer that will send it itself. Call inside the
 * insert transaction: a rollback of that transaction, or of the savepoint
 * around the insert, drops the reservation again. An owner that never runs
 * its pass loses the reservation after the watchdog period, so a lost owner
 * cannot hold the agent's queue.
 */
export function reservePendingInputForOwner(
  agentId: number,
  rowId: string,
): PendingInputReservation {
  const reservation: PendingInputReservation = { agentId, rowId };
  let rows = registry.reserved.get(agentId);
  if (rows === undefined) {
    rows = new Map();
    registry.reserved.set(agentId, rows);
  }
  rows.set(rowId, reservation);
  onCollectorDiscard(() => {
    releasePendingInputReservation(reservation);
  });
  const expire = () => {
    if (registry.reserved.get(agentId)?.get(rowId) !== reservation) return;
    // An owner still waiting in its lane is not lost: it keeps the row.
    if (ownerWaiting(agentId, rowId)) {
      setTimeout(expire, registry.hooks.watchdogMs ?? DEFAULT_WATCHDOG_MS).unref();
      return;
    }
    releasePendingInputReservation(reservation);
  };
  setTimeout(expire, registry.hooks.watchdogMs ?? DEFAULT_WATCHDOG_MS).unref();
  return reservation;
}

/**
 * Release a reservation once its owner's direct pass finished, or once the
 * owner knows it will not run one. A pass that stopped at the row resumes.
 */
export function releasePendingInputReservation(reservation: PendingInputReservation): void {
  const { agentId, rowId } = reservation;
  const rows = registry.reserved.get(agentId);
  if (rows?.get(rowId) !== reservation) return;
  rows.delete(rowId);
  const lane = registry.lanes.get(agentId);
  if (lane !== undefined)
    for (const parked of lane.parked.filter((entry) => entry.blockingRowId === rowId))
      unpark(agentId, lane, parked);
  if (rows.size > 0) return;
  registry.reserved.delete(agentId);
  const db = registry.yielded.get(agentId);
  registry.yielded.delete(agentId);
  if (db === undefined || registry.runner === undefined) return;
  const pass = requestBackgroundDrain(
    agentId,
    { db, kind: "dispatch", retainSettledConversationRevive: false },
    registry.runner,
  );
  pass.catch((error: Error) => {
    console.error(`[drain lane] resume after reservation for agent ${String(agentId)}:`, error);
  });
}

/** Whether `rowId` is reserved for an owner other than the running pass. */
export function isReservedForAnotherOwner(
  agentId: number,
  rowId: string,
  ownedRowId: string | undefined,
): boolean {
  return rowId !== ownedRowId && registry.reserved.get(agentId)?.has(rowId) === true;
}

/**
 * Record that a pass stopped at a reserved head; its release resumes the lane.
 * The resume runs after this pass, so it keeps the root handle: a scheduler
 * pass's admission belongs to its wakeup lease, which may have ended by then.
 */
export function noteReservedHeadYield(agentId: number, db: AppDb): void {
  if (!registry.yielded.has(agentId)) registry.yielded.set(agentId, withoutSchedulerAdmission(db));
}

/** Test-only: whether no lane has a running or queued pass. */
export function drainLanesIdleForTests(): boolean {
  return registry.lanes.size === 0;
}

/** Test-only: owner jobs of `agentId` parked behind an earlier reserved row. */
export function parkedDrainJobsForTests(agentId: number): number {
  return registry.lanes.get(agentId)?.parked.length ?? 0;
}

/** Test-only: what holds `agentId`'s lane, for a diagnostic when its input stalls. */
export function drainLaneStateForTests(agentId: number): {
  running: boolean;
  queued: number;
  background: BackgroundDrainRequest["kind"] | null;
  parkedBehind: string[];
  reserved: string[];
  yielded: boolean;
} {
  const lane = registry.lanes.get(agentId);
  return {
    running: lane?.running ?? false,
    queued: lane?.queue.length ?? 0,
    background: lane?.background?.request.kind ?? null,
    parkedBehind: lane?.parked.map((parked) => parked.blockingRowId) ?? [],
    reserved: [...(registry.reserved.get(agentId)?.keys() ?? [])],
    yielded: registry.yielded.has(agentId),
  };
}

/** Test-only: forget every lane, reservation and hook. */
export function resetDrainLanesForTests(): void {
  registry.lanes.clear();
  registry.reserved.clear();
  registry.yielded.clear();
  for (const key of Object.keys(registry.hooks) as (keyof DrainLaneTestHooks)[]) {
    Reflect.deleteProperty(registry.hooks, key);
  }
}
