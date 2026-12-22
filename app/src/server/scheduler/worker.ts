import { AsyncResource } from "node:async_hooks";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { withSpan } from "@/server/tracing";
import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { publicErrorMessage } from "@/server/public-error";
import { recordRuntimePassReceipt, runtimePassFenceIds } from "./e2e-pass-receipts";
import { sessionAuthority, SessionSupersededError } from "@/server/runtime/session-authority";
import type { AppDb } from "@/server/db/client";
import { localReadySessions, type LocalReadySession } from "@/server/runtime/connection";
import type { RuntimePassDeps } from "./types";
import { runRuntimeServicePass } from "./runtime-service-pass";
import { runRuntimePass } from "./runtime-pass";
import { claimGate, reportClaimError } from "./claim-gate";
import {
  claimDueWakeups,
  completeWakeup,
  renewWakeupLease,
  WAKEUP_RENEW_INTERVAL_MS,
  type ClaimedWakeup,
  WakeupLeaseLostError,
} from "./wakeups";

export const SCHEDULER_POLL_WATCHDOG_MS = 30_000;
export const SCHEDULER_PASS_WATCHDOG_MS = 600_000;

export const SCHEDULER_POLL_MS = 1_000;
export const SCHEDULER_PASS_SLOTS = 4;
export const SCHEDULER_SERVICE_PASS_SLOTS = 2;

export interface SchedulerWorkerOptions {
  now?: () => Date;
  slots?: number;
  pollMs?: number;
  localSessions?: () => readonly LocalReadySession[];
  runPass?: (
    wakeup: ClaimedWakeup,
  ) => Promise<{ nextDueAt: Date | null; selfRearm?: boolean; continuation?: boolean }>;
  deps?: Partial<Omit<RuntimePassDeps, "db">>;
  onError?: (error: Error, runtimeId: string) => void;
  onRetry?: (error: Error, runtimeId: string) => void;
}

/** Polling waits for claims only. Each runtime lane owns a detached renewable pass. */
export function startSchedulerWorker(
  db: AppDb,
  options: SchedulerWorkerOptions = {},
): {
  poll: () => Promise<void>;
  stop: () => Promise<void>;
} {
  const active = new Map<string, Promise<void>>();
  const slots =
    options.slots ??
    (process.env.SCHEDULER_PASS_SLOTS === undefined
      ? SCHEDULER_PASS_SLOTS
      : Number(process.env.SCHEDULER_PASS_SLOTS));
  if (!Number.isSafeInteger(slots) || slots < 1)
    throw new RangeError("scheduler slots must be positive");
  let stopped = false;
  let polling: Promise<void> | undefined;
  const polls = new Set<Promise<void>>();
  const gate = claimGate(db, "scheduler-wakeup-poll");
  const runnerScope = new AsyncResource("scheduler-worker");
  const report = (error: Error) => {
    reportClaimError((cause) => {
      if (options.onError) options.onError(cause, "poll");
      else console.error("[scheduler] poll:", cause);
    }, error);
  };
  const now = options.now ?? options.deps?.now;
  const clock = () => (now ? { now: now() } : {});
  const run = async (wakeup: ClaimedWakeup, signal: AbortSignal) => {
    const isAborted = () => signal.aborted;
    const passFenceIds = runtimePassFenceIds(wakeup);
    const renew = setInterval(() => {
      if (isAborted()) return;
      void withSpan("scheduler.wakeup.renew", { lane: wakeup.lane }, () =>
        renewWakeupLease(db, wakeup.runtimeId, wakeup.leaseToken, {
          ...clock(),
          lane: wakeup.lane,
        }),
      ).catch((error: Error) => {
        options.onError?.(error, wakeup.runtimeId);
      });
    }, WAKEUP_RENEW_INTERVAL_MS);
    renew.unref();
    const stopRenewing = () => {
      clearInterval(renew);
    };
    signal.addEventListener("abort", stopRenewing, { once: true });
    try {
      const outcome = await (options.runPass
        ? options.runPass(wakeup)
        : (wakeup.lane === "service" ? runRuntimeServicePass : runRuntimePass)(wakeup, {
            db,
            ...options.deps,
            ...(now ? { now } : {}),
          }));
      if (isAborted()) return;
      const completed = await completeWakeup(db, wakeup.runtimeId, wakeup.leaseToken, {
        lane: wakeup.lane,
        nextDueAt: outcome.nextDueAt,
        selfRearm: outcome.selfRearm === true,
        continuation: outcome.continuation,
        selfRearmWhenDue: true,
        failed: false,
        ...clock(),
      });
      if (!isAborted() && completed && e2eFixturesEnabled()) {
        const currentSession = await sessionAuthority(
          wakeup.runtimeId,
          wakeup.claimedConnectionId,
          wakeup.claimedConnectionSeq,
        ).runFenced(db, () => Promise.resolve(true));
        if (!isAborted() && currentSession)
          recordRuntimePassReceipt(wakeup, now?.() ?? new Date(), passFenceIds);
      }
    } catch (error) {
      if (isAborted()) return;
      const interrupted =
        error instanceof SessionSupersededError || error instanceof WakeupLeaseLostError;
      if (!interrupted)
        (options.onRetry ?? options.onError)?.(
          error instanceof Error ? error : new Error(String(error)),
          wakeup.runtimeId,
        );
      await completeWakeup(db, wakeup.runtimeId, wakeup.leaseToken, {
        lane: wakeup.lane,
        nextDueAt: null,
        failed: true,
        interrupted,
        error: publicErrorMessage(error),
        ...clock(),
      });
    } finally {
      signal.removeEventListener("abort", stopRenewing);
      clearInterval(renew);
    }
  };
  const free = (lane: "normal" | "service") =>
    (lane === "normal" ? slots : SCHEDULER_SERVICE_PASS_SLOTS) -
    [...active.keys()].filter((key) => key.endsWith(`:${lane}`)).length;
  const poll = (): Promise<void> => {
    if (stopped || (free("normal") <= 0 && free("service") <= 0)) return Promise.resolve();
    const claim = gate.start(
      {
        label: "scheduler claim poll",
        deadlineMs: SCHEDULER_POLL_WATCHDOG_MS,
        onError: report,
      },
      async (signal, release) => {
        const interrupted = () => signal.aborted;
        const sessions = (options.localSessions ?? localReadySessions)();
        for (const lane of ["normal", "service"] as const) {
          if (stopped || interrupted()) return;
          const limit = free(lane);
          if (limit <= 0) continue;
          let claimed: ClaimedWakeup[];
          try {
            claimed = await withSpan("scheduler.wakeup.claim", { lane }, () =>
              claimDueWakeups(db, {
                lane,
                excludeActive: new Set(active.keys()),
                localSessions: sessions,
                limit,
                signal,
                ...clock(),
              }),
            );
          } catch (error) {
            if (signal.aborted && error === signal.reason) return;
            if (interrupted()) {
              report(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            throw error;
          }
          if (interrupted()) {
            release(() =>
              claimed.map((wakeup) => async (tx) => {
                await completeWakeup(tx, wakeup.runtimeId, wakeup.leaseToken, {
                  lane,
                  nextDueAt: null,
                  failed: false,
                  interrupted: true,
                  ...clock(),
                });
              }),
            );
            return;
          }
          for (const wakeup of claimed) {
            const key = `${wakeup.runtimeId}:${wakeup.lane}`;
            const pass = runWithTickWatchdog(
              {
                name: `scheduler pass ${key}`,
                deadlineMs: SCHEDULER_PASS_WATCHDOG_MS,
              },
              (passSignal) =>
                withSpan("scheduler.wakeup.pass", { lane }, () => run(wakeup, passSignal)),
            )
              .catch((error: Error) => {
                options.onError?.(error, wakeup.runtimeId);
              })
              .finally(() => {
                if (active.get(key) === pass) {
                  active.delete(key);
                  gate.slotFreed();
                }
              });
            active.set(key, pass);
          }
        }
      },
    );
    if (!claim) return polling ?? Promise.resolve();
    const thisPoll = claim.finally(() => {
      polls.delete(thisPoll);
      if (polling === thisPoll) polling = undefined;
    });
    polls.add(thisPoll);
    polling = thisPoll;
    return thisPoll;
  };
  const detach = gate.attach({
    onError: report,
    followUp: () => {
      runnerScope.runInAsyncScope(() => {
        context.with(ROOT_CONTEXT, () => {
          void poll().catch(report);
        });
      });
    },
  });
  const timer = setInterval(() => {
    void poll().catch(report);
  }, options.pollMs ?? SCHEDULER_POLL_MS);
  timer.unref();
  void poll().catch(report);
  return {
    poll,
    async stop() {
      if (!stopped) {
        stopped = true;
        clearInterval(timer);
        detach();
        runnerScope.emitDestroy();
      }
      await Promise.allSettled([...polls]);
      await Promise.all([...active.values()]);
    },
  };
}
