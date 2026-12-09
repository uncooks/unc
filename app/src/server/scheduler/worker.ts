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
  let polling: Promise<void> | null = null;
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
  const poll = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (polling) return polling;
    const thisPoll = runWithTickWatchdog(
      { name: "scheduler claim poll", deadlineMs: SCHEDULER_POLL_WATCHDOG_MS },
      async (signal) => {
        const sessions = (options.localSessions ?? localReadySessions)();
        for (const lane of ["normal", "service"] as const) {
          const used = [...active.keys()].filter((key) => key.endsWith(`:${lane}`)).length;
          const free = (lane === "normal" ? slots : SCHEDULER_SERVICE_PASS_SLOTS) - used;
          if (free <= 0) continue;
          const claimed = await withSpan("scheduler.wakeup.claim", { lane }, () =>
            claimDueWakeups(db, {
              lane,
              excludeActive: new Set(active.keys()),
              localSessions: sessions,
              limit: free,
              ...clock(),
            }),
          );
          if (signal.aborted) return;
          for (const wakeup of claimed) {
            const key = `${wakeup.runtimeId}:${wakeup.lane}`;
            const pass = runWithTickWatchdog(
              {
                name: `scheduler pass ${wakeup.runtimeId}:${wakeup.lane}`,
                deadlineMs: SCHEDULER_PASS_WATCHDOG_MS,
              },
              (passSignal) =>
                withSpan("scheduler.wakeup.pass", { lane }, () => run(wakeup, passSignal)),
            )
              .catch((error: Error) => {
                options.onError?.(error, wakeup.runtimeId);
              })
              .finally(() => {
                if (active.get(key) === pass) active.delete(key);
              });
            active.set(key, pass);
          }
        }
      },
    ).finally(() => {
      if (polling === thisPoll) polling = null;
    });
    polling = thisPoll;
    return thisPoll;
  };
  const timer = setInterval(() => {
    void poll().catch((error: Error) => {
      options.onError?.(error, "poll");
    });
  }, options.pollMs ?? SCHEDULER_POLL_MS);
  timer.unref();
  void poll().catch((error: Error) => {
    options.onError?.(error, "poll");
  });
  return {
    poll,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await polling;
      await Promise.all([...active.values()]);
    },
  };
}
