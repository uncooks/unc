import { afterEach, expect, it, vi } from "vitest";
import { BACKGROUND_SWEEP_WATCHDOG_MS } from "@/server/lib/tick-watchdog";
import { startUiMembershipInvalidationPoller } from "@/server/ui/membership-invalidation";
import { barrier } from "../helpers/postgres";

const identity = { membershipId: "membership", accountId: "account", userId: "user" };
const hubs = vi.hoisted(() => ({ invalidate: vi.fn() }));
vi.mock("@/server/ui/hub", () => ({
  resetUiHubForTests: vi.fn(),
  activeUiSocketMemberships: () => [
    { membershipId: "membership", accountId: "account", userId: "user" },
  ],
  invalidateUiSocketsForMembership: hubs.invalidate,
}));
vi.mock("@/server/ui/user-hub", () => ({
  activeUserSocketMemberships: () => [],
  invalidateUserSocketsForMembership: vi.fn(),
}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  hubs.invalidate.mockClear();
});

it("releases a hung tick and ignores its late invalidations", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const gate = barrier();
  const query = vi
    .fn()
    .mockImplementationOnce(async () => {
      await gate.wait;
      return [identity];
    })
    .mockResolvedValue([]);
  // Structural query stub isolates the watchdog from socket and SQL setup.
  const db = { select: () => ({ from: () => ({ where: query }) }) } as never;
  const poller = startUiMembershipInvalidationPoller(db);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BACKGROUND_SWEEP_WATCHDOG_MS);
    await vi.advanceTimersToNextTimerAsync();
    expect(query.mock.calls.length).toBeGreaterThan(1);
    gate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(hubs.invalidate).not.toHaveBeenCalled();
  } finally {
    gate.release();
    poller.stop();
  }
});
