import { describe, expect, it, vi } from "vitest";
import { createTunnelWaiter } from "@/server/preview/tunnel-waiter";

describe("preview readiness hints", () => {
  it("keeps caller and owner hints independent and supports concurrent callers", async () => {
    const a = createTunnelWaiter(),
      b = createTunnelWaiter();
    const first = a.register("tunnel", 5000),
      second = a.register("tunnel", 5000);
    b.wake("tunnel");
    expect(a.count()).toBe(2);
    first.release();
    await first.settled;
    expect(a.count()).toBe(1);
    a.wake("tunnel");
    await second.settled;
    expect(a.count()).toBe(0);
  });
  it("expires and releases hints without storing a completion result", async () => {
    vi.useFakeTimers();
    try {
      const hints = createTunnelWaiter();
      const hint = hints.register("tunnel", 15_000);
      await vi.advanceTimersByTimeAsync(15_000);
      await hint.settled;
      expect(hints.count()).toBe(0);
      hint.release();
      hints.wake("tunnel");
      expect(hints.count()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
