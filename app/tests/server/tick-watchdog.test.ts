import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWithTickWatchdog, TickWatchdogExpiredError } from "@/server/lib/tick-watchdog";
import { barrier } from "../helpers/postgres";

const DEADLINE_MS = 100;
const options = { name: "test refresh", deadlineMs: DEADLINE_MS };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("tick watchdog", () => {
  it("aborts, names the expired call, logs once and releases the caller guard", async () => {
    const gate = barrier();
    let signal: AbortSignal | undefined;
    let guard = true;
    const work = runWithTickWatchdog(options, async (abort) => {
      signal = abort;
      await gate.wait;
    }).finally(() => {
      guard = false;
    });
    const rejected = expect(work).rejects.toBeInstanceOf(TickWatchdogExpiredError);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(guard).toBe(false);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      `[tick-watchdog] ${options.name} exceeded ${DEADLINE_MS}ms; releasing guard`,
    );
    await expect(work).rejects.toThrow(options.name);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(console.error).toHaveBeenCalledTimes(1);
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it("returns the result and clears the deadline on normal completion", async () => {
    await expect(runWithTickWatchdog(options, () => Promise.resolve("done"))).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("preserves failures before expiry and clears their deadline", async () => {
    const error = new Error("refresh failed");
    await expect(runWithTickWatchdog(options, () => Promise.reject(error))).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([false, true])("swallows and logs a late settlement once (reject=%s)", async (reject) => {
    const gate = barrier();
    const work = runWithTickWatchdog(options, async () => {
      await gate.wait;
      if (reject) throw new Error("late refresh failure");
      return "late success";
    });
    const rejected = expect(work).rejects.toBeInstanceOf(TickWatchdogExpiredError);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await rejected;
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(console.error).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("an old detached finally cannot clear a newer guard", async () => {
    const old = {};
    const newer = {};
    let guard: object | null = old;
    const gate = barrier();
    const work = runWithTickWatchdog(options, async () => {
      try {
        await gate.wait;
      } finally {
        if (guard === old) guard = null;
      }
    });
    const rejected = expect(work).rejects.toBeInstanceOf(TickWatchdogExpiredError);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await rejected;
    guard = newer;
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(guard).toBe(newer);
  });
});
