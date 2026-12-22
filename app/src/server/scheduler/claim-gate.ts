import { AsyncResource } from "node:async_hooks";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { sharedState } from "@/server/engine/commit-collector-registry";
import { TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { withoutSchedulerAdmission } from "./admission-context";
import type { LateRelease } from "./due-work";

export const DETACHED_CLAIM_HOLD_MS = 360_000;
export const LATE_RELEASE_PHASE_MS = 30_000;
const LATE_RELEASE_CONCURRENCY = 4;
const LATE_RELEASE_WATCHDOG_MS = 30_000;
const LATE_RELEASE_LOCK_MS = 2_000;

const releaseScope = new AsyncResource("scheduler-late-release");

export function reportClaimError(report: (error: Error) => void, error: Error): void {
  try {
    report(error);
  } catch (reportingError) {
    console.error("[scheduler] claim error reporter failed", reportingError);
  }
}

interface ReleaseOptions {
  lockMs?: number;
  onError: (error: Error) => void;
}

interface ReleasePhase {
  remaining: number;
  finish: () => void;
}

interface ReleaseEntry {
  jobName: string;
  run: LateRelease;
  lockMs: number;
  onError: (error: Error) => void;
  phase: ReleasePhase;
}

class LateReleaseQueue {
  private readonly waiting = new Map<string, ReleaseEntry[]>();
  private running = 0;
  private stalled = 0;
  private failedStarts = 0;
  private lastJob?: string;

  constructor(private readonly db: AppDb) {}

  enqueue(jobName: string, releases: LateRelease[], options: ReleaseOptions, phase: ReleasePhase) {
    if (this.stalled === LATE_RELEASE_CONCURRENCY) {
      phase.finish();
      return;
    }
    const waiting = this.waiting.get(jobName) ?? [];
    for (const run of releases)
      waiting.push({
        jobName,
        run,
        lockMs: options.lockMs ?? LATE_RELEASE_LOCK_MS,
        onError: options.onError,
        phase,
      });
    this.waiting.set(jobName, waiting);
    this.pump();
  }

  dropPhase(phase: ReleasePhase): void {
    for (const [name, entries] of this.waiting) {
      const remaining = entries.filter((entry) => entry.phase !== phase);
      if (remaining.length) this.waiting.set(name, remaining);
      else this.waiting.delete(name);
    }
  }

  private settle(entry: ReleaseEntry): void {
    if (--entry.phase.remaining === 0) entry.phase.finish();
  }

  private dropWaiting(): void {
    const dropped = [...this.waiting.values()];
    this.waiting.clear();
    for (const entries of dropped) for (const entry of entries) this.settle(entry);
  }

  private pump(): void {
    while (this.running < LATE_RELEASE_CONCURRENCY && this.waiting.size) {
      const names = [...this.waiting.keys()];
      const name = names[(names.indexOf(this.lastJob ?? "") + 1) % names.length];
      if (name === undefined) return;
      const entries = this.waiting.get(name);
      const entry = entries?.shift();
      if (!entry || !entries) throw new Error("Missing queued late release");
      if (!entries.length) this.waiting.delete(name);
      this.lastJob = name;
      this.running++;
      void releaseScope.runInAsyncScope(() => context.with(ROOT_CONTEXT, () => this.run(entry)));
    }
  }

  private async run(entry: ReleaseEntry): Promise<void> {
    const state = { entered: false, stalled: false };
    // The logical release phase has its own deadline. A stalled transaction
    // keeps its physical slot until the driver reports settlement.
    const timer = setTimeout(() => {
      state.stalled = true;
      if (++this.stalled === LATE_RELEASE_CONCURRENCY) this.dropWaiting();
      reportClaimError(
        entry.onError,
        new TickWatchdogExpiredError(`late release ${entry.jobName}`, LATE_RELEASE_WATCHDOG_MS),
      );
    }, LATE_RELEASE_WATCHDOG_MS);
    timer.unref();
    try {
      // Defer entry until the whole batch has been put into the queue.
      await Promise.resolve();
      await this.db.transaction(async (tx) => {
        state.entered = true;
        this.failedStarts = 0;
        await tx.execute(sql`SELECT set_config('lock_timeout', ${String(entry.lockMs)}, true)`);
        await entry.run(tx);
      });
    } catch (error) {
      if (!state.entered && ++this.failedStarts >= 2) this.dropWaiting();
      reportClaimError(entry.onError, error instanceof Error ? error : new Error(String(error)));
    } finally {
      clearTimeout(timer);
      if (state.stalled) this.stalled--;
      this.running--;
      this.settle(entry);
      this.pump();
    }
  }
}

interface Claim {
  startedAt: number;
  timedOut: boolean;
  releasing: boolean;
  holdElapsed: boolean;
  holdTimer?: NodeJS.Timeout;
  report: (error: Error) => void;
}

interface ClaimRunner extends ReleaseOptions {
  followUp: () => void;
}

interface ClaimOptions extends ReleaseOptions {
  label: string;
  deadlineMs: number;
  batch?: true;
}

class ClaimGate {
  private readonly claims = new Set<Claim>();
  private runner?: ClaimRunner;
  private pending = false;

  constructor(
    private readonly jobName: string,
    private readonly queue: LateReleaseQueue,
  ) {}

  attach(runner: ClaimRunner): () => void {
    this.runner = runner;
    for (const claim of this.claims) this.armHold(claim);
    return () => {
      if (this.runner !== runner) return;
      this.runner = undefined;
      this.pending = false;
      for (const claim of this.claims) {
        clearTimeout(claim.holdTimer);
        claim.holdTimer = undefined;
      }
    };
  }

  releaseOptions(fallback: ReleaseOptions): ReleaseOptions {
    return this.runner ?? fallback;
  }

  start<T>(
    options: ClaimOptions,
    work: (
      signal: AbortSignal,
      release: (build: () => LateRelease[], onQueued?: () => void) => void,
    ) => Promise<T>,
  ): Promise<T> | undefined {
    if (!this.available()) {
      if (options.batch || [...this.claims].some((claim) => claim.timedOut || claim.releasing))
        this.pending = true;
      return;
    }
    this.pending = false;
    const claim: Claim = {
      startedAt: Date.now(),
      timedOut: false,
      releasing: false,
      holdElapsed: false,
      report: options.onError,
    };
    this.claims.add(claim);
    const controller = new AbortController();
    let release: (() => LateRelease[]) | undefined;
    let onQueued: (() => void) | undefined;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        claim.timedOut = true;
        if (this.runner || options.batch) this.armHold(claim);
        const error = new TickWatchdogExpiredError(options.label, options.deadlineMs);
        controller.abort(error);
        reject(error);
      }, options.deadlineMs);
      timer.unref();
    });
    const running = Promise.resolve()
      .then(() =>
        work(controller.signal, (build, after) => {
          claim.releasing = true;
          release = build;
          onQueued = after;
        }),
      )
      .finally(() => {
        clearTimeout(timer);
        this.endWork(claim, options, release);
        onQueued?.();
      });
    return Promise.race([running, deadline]);
  }

  slotFreed(): void {
    this.followUp();
  }

  private available(): boolean {
    if (this.claims.size === 0) return true;
    if (this.claims.size > 1) return false;
    const [claim] = this.claims;
    return (
      !!claim &&
      !claim.releasing &&
      (claim.holdElapsed || Date.now() - claim.startedAt >= DETACHED_CLAIM_HOLD_MS)
    );
  }

  private armHold(claim: Claim): void {
    if (!claim.timedOut || claim.holdElapsed || claim.holdTimer) return;
    claim.holdTimer = setTimeout(
      () => {
        claim.holdTimer = undefined;
        claim.holdElapsed = true;
        reportClaimError(
          this.runner?.onError ?? claim.report,
          new TickWatchdogExpiredError(
            `detached claim hold ${this.jobName}`,
            DETACHED_CLAIM_HOLD_MS,
          ),
        );
        this.followUp();
      },
      Math.max(0, claim.startedAt + DETACHED_CLAIM_HOLD_MS - Date.now()),
    );
    claim.holdTimer.unref();
  }

  private endWork(claim: Claim, options: ReleaseOptions, build?: () => LateRelease[]): void {
    clearTimeout(claim.holdTimer);
    claim.holdTimer = undefined;
    if (!build) {
      this.retire(claim);
      return;
    }
    const startedAt = Date.now();
    let releases: LateRelease[];
    try {
      releases = build();
    } catch (error) {
      this.retire(claim);
      reportClaimError(options.onError, error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (!releases.length) {
      this.retire(claim);
      return;
    }
    const phase: ReleasePhase = {
      remaining: releases.length,
      finish: () => {
        clearTimeout(timer);
        this.retire(claim);
      },
    };
    const timer = setTimeout(
      () => {
        this.queue.dropPhase(phase);
        phase.finish();
      },
      Math.max(0, startedAt + LATE_RELEASE_PHASE_MS - Date.now()),
    );
    timer.unref();
    this.queue.enqueue(this.jobName, releases, options, phase);
  }

  private retire(claim: Claim): void {
    if (this.claims.delete(claim)) this.followUp();
  }

  private followUp(): void {
    if (!this.runner) this.pending = false;
    else if (this.pending && this.available()) this.runner.followUp();
  }
}

const { gates, queues } = sharedState("scheduler-claim-gates", () => ({
  gates: new WeakMap<AppDb, Map<string, ClaimGate>>(),
  queues: new WeakMap<AppDb, LateReleaseQueue>(),
}));

export function claimGate(db: AppDb, jobName: string): ClaimGate {
  const root = withoutSchedulerAdmission(db);
  let jobs = gates.get(root);
  if (!jobs) {
    jobs = new Map();
    gates.set(root, jobs);
  }
  let gate = jobs.get(jobName);
  if (!gate) {
    let queue = queues.get(root);
    if (!queue) {
      queue = new LateReleaseQueue(root);
      queues.set(root, queue);
    }
    gate = new ClaimGate(jobName, queue);
    jobs.set(jobName, gate);
  }
  return gate;
}
