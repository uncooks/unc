import * as wakeupModule from "@/server/scheduler/wakeups";
import {
  registerRuntimePassFence,
  runtimePassReceipts,
} from "@/server/scheduler/e2e-pass-receipts";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeups";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, schedulerServiceWakeups, schedulerWakeups } from "@/server/db/schema";
import {
  SCHEDULER_POLL_WATCHDOG_MS,
  SCHEDULER_PASS_WATCHDOG_MS,
  startSchedulerWorker,
} from "@/server/scheduler/worker";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { barrier, settleState } from "../helpers/postgres";
import { NOW, at, seedSchedulerRuntime } from "../helpers/scheduler-foundation";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
const sessions = [
  { runtimeId: "a", connectionId: "a-connection", activeConnectionSeq: 1 },
  { runtimeId: "b", connectionId: "b-connection", activeConnectionSeq: 1 },
];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  for (const session of sessions) await seedSchedulerRuntime(db, session.runtimeId);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});
const load = (id = "a") =>
  db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, id));
const settled = () =>
  vi.waitFor(async () => {
    expect((await load())[0]?.leaseToken ?? null).toBeNull();
  });

describe("scheduler worker polling", () => {
  it("keeps both lanes gated until the returned lane's late lease is released", async () => {
    vi.useFakeTimers();
    const old = barrier();
    const released = barrier();
    await requestDispatch(db, "a", { now: NOW });
    const [wake] = await wakeupModule.claimDueWakeups(db, {
      lane: "normal",
      localSessions: sessions,
      excludeActive: new Set(),
      limit: 1,
      now: NOW,
    });
    if (!wake) throw new Error("expected wakeup");
    const complete = wakeupModule.completeWakeup;
    vi.spyOn(wakeupModule, "completeWakeup").mockImplementation(async (...args) => {
      const result = await complete(...args);
      released.release();
      return result;
    });
    const claim = vi
      .spyOn(wakeupModule, "claimDueWakeups")
      .mockImplementationOnce(async () => {
        await old.wait;
        return [wake];
      })
      .mockResolvedValue([]);
    const runPass = vi.fn().mockResolvedValue({ nextDueAt: null });
    const worker = startSchedulerWorker(db, {
      pollMs: SCHEDULER_POLL_WATCHDOG_MS * 2,
      localSessions: () => sessions,
      runPass,
      onError: vi.fn(),
    });
    try {
      await vi.advanceTimersByTimeAsync(SCHEDULER_POLL_WATCHDOG_MS);
      await worker.poll();
      expect(claim).toHaveBeenCalledTimes(1);
      old.release();
      await released.wait;
      expect((await load())[0]).toMatchObject({ leaseToken: null, attempts: 0 });
      await worker.stop();
      expect(runPass).not.toHaveBeenCalled();
      expect(claim.mock.calls.map(([, options]) => options.lane)).toEqual([
        "normal",
        "normal",
        "service",
      ]);
    } finally {
      old.release();
      await worker.stop();
    }
  });

  it("frees a hung pass slot and stops renewal after pass expiry", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await requestDispatch(db, "a", { now: NOW });
    const gate = barrier();
    const entered = barrier();
    const runPass = vi.fn(async () => {
      entered.release();
      await gate.wait;
      return { nextDueAt: null };
    });
    const renew = vi.spyOn(wakeupModule, "renewWakeupLease").mockResolvedValue(true);
    const worker = startSchedulerWorker(db, {
      slots: 1,
      now: () => NOW,
      localSessions: () => sessions,
      runPass,
      pollMs: SCHEDULER_PASS_WATCHDOG_MS * 2,
      onError: vi.fn(),
    });
    try {
      await worker.poll();
      await entered.wait;
      await requestDispatch(db, "b", { now: NOW });
      await worker.poll();
      expect(runPass).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(SCHEDULER_PASS_WATCHDOG_MS);
      const renewals = renew.mock.calls.length;
      await vi.advanceTimersByTimeAsync(wakeupModule.WAKEUP_RENEW_INTERVAL_MS);
      expect(renew).toHaveBeenCalledTimes(renewals);
      await worker.poll();
      // poll returns after claims; the pass starts in a detached microtask.
      await vi.advanceTimersByTimeAsync(0);
      expect(runPass).toHaveBeenCalledTimes(2);
    } finally {
      gate.release();
      await worker.stop();
    }
  });

  it("service completion cannot satisfy a registered normal fence", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    await requestDispatch(db, "a", { now: NOW });
    const [demand] = await load();
    if (!demand) throw new Error("missing normal demand");
    const fence = registerRuntimePassFence({
      runtimeId: "a",
      connectionId: "a-connection",
      connectionSeq: 1,
      requestedSeq: demand.seq,
      requestedAt: NOW,
      excludedLeaseToken: null,
    });
    const before = [...runtimePassReceipts("a")];
    const release = barrier(),
      entered = barrier();
    const passes: string[] = [];
    await requestDispatch(db, "a", { lane: "service", now: NOW });
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => sessions,
      runPass: async (wake) => {
        passes.push(wake.lane);
        if (wake.lane === "normal") {
          entered.release();
          await release.wait;
        }
        return { nextDueAt: null };
      },
    });
    try {
      await worker.poll();
      await entered.wait;
      await vi.waitFor(async () => {
        expect(passes).toContain("service");
        expect(await db.select().from(schedulerServiceWakeups)).toEqual([]);
      });
      expect(runtimePassReceipts("a")).toEqual(before);
      release.release();
      await worker.stop();
      expect(runtimePassReceipts("a").slice(before.length)).toHaveLength(1);
      expect(runtimePassReceipts("a").at(-1)?.requestIds).toContain(fence.requestId);
    } finally {
      release.release();
      await worker.stop();
    }
  });

  it("requires a pass claimed after a fence even on the same clock millisecond", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    const gate = barrier();
    const entered = barrier();
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => sessions,
      runPass: async () => {
        entered.release();
        await gate.wait;
        return { nextDueAt: null };
      },
    });
    try {
      await worker.poll();
      await requestDispatch(db, "a", { now: NOW });
      await worker.poll();
      await entered.wait;
      await requestDispatch(db, "a", { now: NOW });
      const [demand] = await load();
      if (!demand) throw new Error("demand missing");
      const fence = registerRuntimePassFence({
        runtimeId: "a",
        connectionId: "a-connection",
        connectionSeq: 1,
        requestedSeq: demand.seq,
        requestedAt: NOW,
        excludedLeaseToken: demand.leaseToken,
      });
      gate.release();
      await settled();
      await vi.waitFor(() => {
        expect(runtimePassReceipts("a").at(-1)).toBeDefined();
      });
      expect(runtimePassReceipts("a").at(-1)?.requestIds).not.toContain(fence.requestId);
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      await vi.waitFor(() => {
        expect(runtimePassReceipts("a").at(-1)?.requestIds).toContain(fence.requestId);
      });
    } finally {
      gate.release();
      await worker.stop();
    }
  });

  it.each(["success", "failure", "superseded"] as const)(
    "records a completed-pass receipt only for successful current sessions: %s",
    async (outcome) => {
      vi.stubEnv("E2E_DB", "pglite");
      const before = runtimePassReceipts("a").at(-1)?.leaseToken;
      const gate = barrier();
      const entered = barrier();
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        localSessions: () => sessions,
        runPass: async () => {
          entered.release();
          await gate.wait;
          if (outcome === "failure") throw new Error("pass failed");
          return { nextDueAt: null };
        },
      });
      try {
        await worker.poll();
        await requestDispatch(db, "a", { now: NOW });
        await worker.poll();
        await entered.wait;
        expect(runtimePassReceipts("a").at(-1)?.leaseToken).toBe(before);
        if (outcome === "superseded")
          await db
            .update(runtimes)
            .set({ activeConnectionId: "replacement", activeConnectionSeq: 2 })
            .where(eq(runtimes.id, "a"));
        gate.release();
        await worker.stop();
        const receipt = runtimePassReceipts("a").at(-1);
        if (outcome === "success") {
          expect(receipt?.leaseToken).not.toBe(before);
          expect(receipt).toMatchObject({
            runtimeId: "a",
            connectionId: "a-connection",
            connectionSeq: 1,
            claimedAt: NOW,
            completedAt: NOW,
          });
        } else expect(receipt?.leaseToken).toBe(before);
      } finally {
        gate.release();
        await worker.stop();
      }
    },
  );

  it.each(["during-pass", "after-completion"] as const)(
    "picks up a wakeup written %s on a later scheduled poll",
    async (order) => {
      const gate = barrier();
      let passes = 0;
      const runPass = vi.fn(async () => {
        passes += 1;
        if (passes === 1) await gate.wait;
        return { nextDueAt: null };
      });
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        localSessions: () => sessions,
        runPass,
      });
      try {
        await worker.poll();
        expect(runPass).not.toHaveBeenCalled();
        await requestDispatch(db, "a", { now: NOW });
        await vi.advanceTimersByTimeAsync(1000);
        await worker.poll();
        expect(runPass).toHaveBeenCalledTimes(1);
        if (order === "during-pass") await requestDispatch(db, "a", { now: NOW });
        gate.release();
        await settled();
        if (order === "after-completion") await requestDispatch(db, "a", { now: NOW });
        expect((await load())[0]?.dueAt).toEqual(NOW);
        await vi.advanceTimersByTimeAsync(1000);
        await worker.poll();
        await settled();
        expect(runPass).toHaveBeenCalledTimes(2);
        expect(await load()).toEqual([]);
      } finally {
        gate.release();
        await worker.stop();
      }
    },
  );

  it("keeps a free pass slot available for another runtime while the first pass stalls", async () => {
    const gate = barrier();
    const seen: string[] = [];
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      slots: 2,
      localSessions: () => sessions,
      runPass: async (wakeup) => {
        seen.push(wakeup.runtimeId);
        if (wakeup.runtimeId === "a") await gate.wait;
        return { nextDueAt: null };
      },
    });
    try {
      await worker.poll();
      await requestDispatch(db, "a", { now: NOW });
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      expect(seen).toEqual(["a"]);
      await requestDispatch(db, ["a", "b"], { now: NOW });
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      expect(seen).toEqual(["a", "b"]);
      expect((await load("a"))[0]?.leaseToken).toEqual(expect.any(String));
      const stopping = worker.stop();
      expect(await settleState(stopping)).toBe("pending");
      await vi.advanceTimersByTimeAsync(5000);
      expect(seen).toEqual(["a", "b"]);
      gate.release();
      await stopping;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      gate.release();
      await worker.stop();
    }
  });

  it("coalesces burst requests and resumes a failed pass only at its injected retry deadline", async () => {
    let now = NOW;
    const error = new Error("pass failed");
    const onError = vi.fn();
    const runPass = vi.fn().mockRejectedValueOnce(error).mockResolvedValue({ nextDueAt: null });
    const worker = startSchedulerWorker(db, {
      now: () => now,
      localSessions: () => sessions,
      runPass,
      onError,
    });
    try {
      await worker.poll();
      for (let i = 0; i < 10; i += 1) await requestDispatch(db, "a", { now });
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      await settled();
      expect(runPass).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(error, "a");
      expect((await load())[0]).toMatchObject({ seq: 10, attempts: 1, dueAt: at(1000) });
      now = at(999);
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      expect(runPass).toHaveBeenCalledTimes(1);
      now = at(1000);
      await vi.advanceTimersByTimeAsync(1000);
      await worker.poll();
      await settled();
      expect(runPass).toHaveBeenCalledTimes(2);
      expect(await load()).toEqual([]);
    } finally {
      await worker.stop();
    }
  });

  it("does not claim foreign/offline-ready sessions and leaves their demand intact", async () => {
    const runPass = vi.fn().mockResolvedValue({ nextDueAt: null });
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => [{ runtimeId: "a", connectionId: "foreign", activeConnectionSeq: 1 }],
      runPass,
    });
    try {
      await requestDispatch(db, ["a", "b"], { now: NOW });
      const before = await db.select().from(schedulerWakeups);
      await vi.advanceTimersByTimeAsync(2000);
      await worker.poll();
      expect(runPass).not.toHaveBeenCalled();
      expect(await db.select().from(schedulerWakeups)).toEqual(before);
    } finally {
      await worker.stop();
    }
  });

  it.each([0, -1, 1.5, Number.NaN])(
    "rejects invalid slot count %s before starting timers",
    (slots) => {
      expect(() => startSchedulerWorker(db, { slots })).toThrow(RangeError);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

it("removes global scheduler timers and cursor schema while keeping the named deferred lanes", async () => {
  const server = path.resolve(process.cwd(), "src/server");
  const [runner, instrumentation, schema] = await Promise.all([
    fs.readFile(path.join(server, "scheduler/runner.ts"), "utf8"),
    fs.readFile(path.resolve(process.cwd(), "src/instrumentation-node.ts"), "utf8"),
    fs.readFile(path.join(server, "db/schema.ts"), "utf8"),
  ]);
  for (const source of [runner, instrumentation]) {
    expect(source).not.toMatch(
      /runSchedulerLoopTick|startIdleAgentParkInterval|startNotificationPushInterval|startPollGuardrailSweep|startGitPushDeadline|startWorktreeSweep/,
    );
  }
  expect(schema).not.toContain("scheduler_pass_cursors");
  expect(runner).toContain("startSchedulerWorker");
  expect(runner).toContain("startDueWorkRunner");
});

describe("scheduler slots configuration", () => {
  it.each(["bad", "", "0", "-1", "1.5", "Infinity"])(
    "rejects invalid environment slots %s before starting timers",
    (value) => {
      vi.stubEnv("SCHEDULER_PASS_SLOTS", value);
      expect(() => startSchedulerWorker(db)).toThrow(RangeError);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    { env: "1", slots: undefined, expected: 1 },
    { env: "invalid", slots: 2, expected: 2 },
    { env: undefined, slots: undefined, expected: 2 },
  ])(
    "uses option, environment, then default slots: $env / $slots",
    async ({ env, slots, expected }) => {
      vi.stubEnv("SCHEDULER_PASS_SLOTS", env);
      await requestDispatch(db, ["a", "b"], { now: NOW });
      const gate = barrier();
      const runPass = vi.fn(async () => {
        await gate.wait;
        return { nextDueAt: null };
      });
      const worker = startSchedulerWorker(db, {
        now: () => NOW,
        slots,
        runPass,
        localSessions: () => sessions,
      });
      try {
        await worker.poll();
        expect(runPass).toHaveBeenCalledTimes(expected);
      } finally {
        gate.release();
        await worker.stop();
      }
    },
  );
});

it.each([new SessionSupersededError(), new WakeupLeaseLostError("a")])(
  "releases an interrupted pass without changing its retry episode: %s",
  async (error) => {
    await requestDispatch(db, "a", { now: NOW });
    await db
      .update(schedulerWakeups)
      .set({ attempts: 4, retryNotBefore: NOW, retryLastError: "prior failure" })
      .where(eq(schedulerWakeups.runtimeId, "a"));
    const worker = startSchedulerWorker(db, {
      now: () => NOW,
      localSessions: () => [sessions[0]].filter((session) => session !== undefined),
      runPass: () => Promise.reject(error),
    });
    try {
      await worker.poll();
      await settled();
      expect((await load())[0]).toMatchObject({
        seq: 1,
        dueAt: NOW,
        leaseToken: null,
        attempts: 4,
        retryNotBefore: NOW,
        retryLastError: "prior failure",
      });
    } finally {
      await worker.stop();
    }
  },
);
