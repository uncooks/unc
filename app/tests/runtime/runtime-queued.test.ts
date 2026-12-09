import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { runtimes, type RuntimeStatus } from "@/server/db/schema";
import {
  clearRuntimeQueued,
  markRuntimeIdleIfQuiet,
  markRuntimeQueued,
} from "@/server/runtime/idle";
import {
  RUNTIME_IDLE_MESSAGE,
  RUNTIME_QUEUED_MESSAGE,
  runtimeUnavailableMessage,
} from "@/server/runtime/presence";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";

// The host layer's hold: `queued` is set on a runtime that is not connected, ends
// back at idle or disconnected, and nothing else overwrites it.
describe("queued runtime status", () => {
  it("marks only a non-connected runtime, clears only a queued one, and keeps idle-on-quiet off it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-q",
      });
      const setStatus = (status: RuntimeStatus) =>
        db.update(runtimes).set({ status }).where(eq(runtimes.id, runtimeId));
      const statusOf = async () =>
        (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]?.status;

      await setStatus("connected");
      expect(await db.transaction((tx) => markRuntimeQueued(tx, runtimeId))).toBe(false);
      expect(await statusOf()).toBe("connected");

      for (const from of ["disconnected", "idle"] as const) {
        await setStatus(from);
        expect(await db.transaction((tx) => markRuntimeQueued(tx, runtimeId))).toBe(true);
        expect(await statusOf()).toBe("queued");
      }
      // Already queued: still true, no change.
      expect(await db.transaction((tx) => markRuntimeQueued(tx, runtimeId))).toBe(true);

      // The quiet sleeper must not turn a held runtime into an idle one.
      expect(await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, runtimeId))).toBe(false);
      expect(await statusOf()).toBe("queued");

      expect(await runtimeUnavailableMessage(db, runtimeId, "offline")).toBe(
        RUNTIME_QUEUED_MESSAGE,
      );

      for (const to of ["idle", "disconnected"] as const) {
        await setStatus("queued");
        expect(await db.transaction((tx) => clearRuntimeQueued(tx, runtimeId, to))).toBe(true);
        expect(await statusOf()).toBe(to);
      }
      expect(await runtimeUnavailableMessage(db, runtimeId, "offline")).toBe("offline");
      await setStatus("idle");
      expect(await runtimeUnavailableMessage(db, runtimeId, "offline")).toBe(RUNTIME_IDLE_MESSAGE);

      // A runtime that handshook in the meantime is not touched by a late clear.
      await setStatus("connected");
      expect(await db.transaction((tx) => clearRuntimeQueued(tx, runtimeId, "idle"))).toBe(false);
      expect(await statusOf()).toBe("connected");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
