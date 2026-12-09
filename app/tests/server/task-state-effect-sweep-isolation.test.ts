/**
 * A failing recovery phase must not stop dispatch.
 *
 * Recovery failure is reported without preventing delivery of other work.
 */
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  recoverExpiredEffectLeases: vi.fn(),
  runEffectSweep: vi.fn(),
}));

vi.mock("@/server/task-state/effects/recovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/task-state/effects/recovery")>()),
  recoverExpiredEffectLeases: mocks.recoverExpiredEffectLeases,
}));

vi.mock("@/server/task-state/effects/dispatcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/task-state/effects/dispatcher")>()),
  runEffectSweep: mocks.runEffectSweep,
}));

import type { AppDb } from "@/server/db/client";
import { runTaskEffectSweep } from "@/server/task-state/effects/sweeper";

const db = {} as AppDb;

afterEach(() => {
  mocks.recoverExpiredEffectLeases.mockReset();
  mocks.runEffectSweep.mockReset();
});

it("still dispatches when expired-lease recovery throws", async () => {
  mocks.recoverExpiredEffectLeases.mockRejectedValue(new Error("value out of range: overflow"));
  mocks.runEffectSweep.mockResolvedValue(undefined);

  await expect(runTaskEffectSweep(db)).rejects.toThrow(AggregateError);

  expect(mocks.runEffectSweep).toHaveBeenCalledTimes(1);
});

it("surfaces every phase failure rather than only the first", async () => {
  mocks.recoverExpiredEffectLeases.mockRejectedValue(new Error("value out of range: overflow"));
  mocks.runEffectSweep.mockRejectedValue(new Error("dispatch exploded"));

  const error = await runTaskEffectSweep(db).catch((reason: AggregateError) => reason);

  expect(error).toBeInstanceOf(AggregateError);
  expect(error?.errors.map((e: Error) => e.message)).toEqual([
    "value out of range: overflow",
    "dispatch exploded",
  ]);
});

it("resolves when every phase succeeds", async () => {
  mocks.recoverExpiredEffectLeases.mockResolvedValue(undefined);
  mocks.runEffectSweep.mockResolvedValue(undefined);

  await expect(runTaskEffectSweep(db)).resolves.toBeUndefined();
});
