import { describe, expect, it, vi } from "vitest";

describe("worktree discovery cadence", () => {
  it("installs no process-wide timers on import", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const worktrees = await import("@/server/engine/worktree-sweep");
    expect(worktrees.WORKTREE_SWEEP_INTERVAL_MS).toBe(6 * 60 * 60_000);
    expect(interval).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    interval.mockRestore();
    timeout.mockRestore();
  });
});
