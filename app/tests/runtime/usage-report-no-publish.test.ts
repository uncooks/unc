import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import type { PGlite } from "@electric-sql/pglite";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { testSignalContext } from "../helpers/runtime-signal";
import { parseUserSignalJson } from "../helpers/user-signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { publishRuntimeUsage } from "@/server/engine/user-signals";
import { runtimes, runtimeSignalReceipts } from "@/server/db/schema";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { setUserSignalFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { resetTaskStateStoreForTests } from "@/server/process-task-entity-store";
import { resetUiHubForTests } from "@/server/ui/hub";

vi.mock("@/server/engine/user-signals", { spy: true });

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

function fakeCtx(runtimeId: string): RuntimeSignalContext {
  return testSignalContext({
    runtimeId,
    signalId: crypto.randomUUID(),
    acceptHandshake: () => {
      throw new Error("acceptHandshake should not be called here");
    },
  });
}

/** An account-scoped listener plus the `runtimeChanged` frames it received. */
function subscribe(accountId: string) {
  const socket = new MockWebSocket();
  const unsubscribe = registerUserSubscriber(
    { membershipId: `member-${accountId}`, accountId, userId: `user-${accountId}` },
    asWs(socket),
  );
  return {
    unsubscribe,
    usageFrames: () =>
      socket.sentMessages
        .map(parseUserSignalJson)
        .filter((frame) => frame?.type === "runtimeUsageChanged"),
    runtimeChangedFrames: () =>
      socket.sentMessages.filter((raw) => {
        const parsed = JSON.parse(raw) as { type?: string };
        return parsed.type === "runtimeChanged";
      }),
  };
}

const CAPTURED_AT = "2026-09-10T17:20:00.000Z";
const RESETS_AT = "2026-09-10T21:00:00.000Z";

const reports: {
  label: string;
  adapter: "claude" | "codex";
  signal: RuntimeSignal;
}[] = [
  {
    label: "ClaudeUsageReport",
    adapter: "claude",
    signal: {
      type: "ClaudeUsageReport",
      fiveHour: { utilizationPct: 41, resetsAt: RESETS_AT },
      sevenDay: { utilizationPct: 12, resetsAt: RESETS_AT },
      capturedAt: CAPTURED_AT,
    },
  },
  {
    label: "CodexUsageReport",
    adapter: "codex",
    signal: {
      type: "CodexUsageReport",
      primary: { utilizationPct: 41, resetsAt: RESETS_AT, windowDurationMins: 300 },
      secondary: { utilizationPct: 12, resetsAt: RESETS_AT, windowDurationMins: 10_080 },
      capturedAt: CAPTURED_AT,
    },
  },
];

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  resetTaskStateStoreForTests();
  resetUiHubForTests();
  resetUserHubForTests();
  setUserSignalFanoutAdmissionForTests(() => true);
  vi.clearAllMocks();
});

/** This case's database, shared or fresh; `afterEach` destroys it, pass or fail. */
let openPglite: PGlite | undefined;

async function openDb() {
  const created = await createTestDatabase();
  openPglite = created.pglite;
  return created;
}

afterEach(async () => {
  setUserSignalFanoutAdmissionForTests(undefined);
  resetUserHubForTests();
  await destroyTestDatabase(openPglite);
  openPglite = undefined;
});

describe("usage reports persist without broadcasting runtimeChanged", () => {
  for (const { label, adapter, signal } of reports) {
    it(`${label} writes lastUsage and sends no runtimeChanged frame`, async () => {
      const { db } = await openDb();
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const listener = subscribe(accountId);

      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));

      const [row] = await db
        .select({ lastUsage: runtimes.lastUsage })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId));
      expect(row?.lastUsage?.[adapter]).toEqual({
        fiveHour: { utilizationPct: 41, resetsAt: RESETS_AT },
        sevenDay: { utilizationPct: 12, resetsAt: RESETS_AT },
        sevenDaySonnet: null,
        capturedAt: CAPTURED_AT,
      });
      expect(listener.runtimeChangedFrames()).toHaveLength(0);
      expect(listener.usageFrames()).toEqual([
        {
          type: "runtimeUsageChanged",
          runtimeId,
          adapter,
          snapshot: row?.lastUsage?.[adapter],
        },
      ]);

      listener.unsubscribe();
    });
  }

  for (const { label, signal, adapter } of reports) {
    it(`${label} publishes only after the receipt commits, even after takeover`, async () => {
      const { db } = await openDb();
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      await db
        .update(runtimes)
        .set({ activeConnectionId: "old", activeConnectionSeq: 1 })
        .where(eq(runtimes.id, runtimeId));
      const ctx = testSignalContext({
        runtimeId,
        connectionId: "old",
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(runtimeId, "old", 1),
      });
      const listener = subscribe(accountId);
      const actual = await vi.importActual<typeof import("@/server/engine/user-signals")>(
        "@/server/engine/user-signals",
      );
      vi.mocked(publishRuntimeUsage).mockImplementationOnce(async (effectDb, frame) => {
        // Reading through the root DB here also proves no receipt transaction is open.
        const [receipt] = await effectDb
          .select()
          .from(runtimeSignalReceipts)
          .where(eq(runtimeSignalReceipts.signalId, ctx.signalId));
        expect(receipt?.result).toBe("completed");
        const [row] = await effectDb.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        expect(row?.lastUsage?.[adapter]).toEqual(frame.snapshot);
        await effectDb
          .update(runtimes)
          .set({ activeConnectionId: "replacement", activeConnectionSeq: 2 })
          .where(eq(runtimes.id, runtimeId));
        await actual.publishRuntimeUsage(effectDb, frame);
      });
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(signal, ctx);
      expect(listener.usageFrames()).toHaveLength(1);
      listener.unsubscribe();
    });

    it(`${label} does not publish a rolled-back receipt`, async () => {
      const { db, pglite } = await createTestDatabase({ fresh: true });
      openPglite = pglite;
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const listener = subscribe(accountId);
      await pglite.exec(`
        CREATE FUNCTION reject_usage_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.result = 'completed' THEN RAISE EXCEPTION 'receipt finalization rejected'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER reject_usage_receipt BEFORE UPDATE ON runtime_signal_receipts
        FOR EACH ROW EXECUTE FUNCTION reject_usage_receipt();
      `);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await expect(handleRuntimeSignal(signal, fakeCtx(runtimeId))).rejects.toThrow();
      const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(row?.lastUsage).toBeNull();
      expect(listener.usageFrames()).toHaveLength(0);
      expect(publishRuntimeUsage).not.toHaveBeenCalled();
      listener.unsubscribe();
    });

    it(`${label} discards the failed receipt attempt's push`, async () => {
      const { db, pglite } = await createTestDatabase({ fresh: true });
      openPglite = pglite;
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const listener = subscribe(accountId);
      await pglite.exec(`
        CREATE SEQUENCE usage_receipt_attempts;
        CREATE FUNCTION retry_usage_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.result = 'completed' AND nextval('usage_receipt_attempts') = 1 THEN
            RAISE EXCEPTION 'retry receipt finalization' USING ERRCODE = '40P01';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER retry_usage_receipt BEFORE UPDATE ON runtime_signal_receipts
        FOR EACH ROW EXECUTE FUNCTION retry_usage_receipt();
      `);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(signal, fakeCtx(runtimeId));
      expect(listener.usageFrames()).toHaveLength(1);
      expect(publishRuntimeUsage).toHaveBeenCalledTimes(1);
      listener.unsubscribe();
    });

    it(`${label} drops a superseded session`, async () => {
      const { db } = await openDb();
      const accountId = crypto.randomUUID();
      const { runtimeId } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const listener = subscribe(accountId);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        signal,
        testSignalContext({
          runtimeId,
          connectionId: "obsolete",
          sessionAuthority: sessionAuthority(runtimeId, "obsolete", 999),
        }),
      );
      expect(listener.usageFrames()).toHaveLength(0);
      expect(publishRuntimeUsage).not.toHaveBeenCalled();
      listener.unsubscribe();
    });
  }

  // Control: the subscriber fixture really does receive `runtimeChanged`, so
  // the two assertions above cannot pass because the wiring is broken.
  it("still broadcasts runtimeChanged when a runtime socket closes", async () => {
    const { db } = await openDb();
    const accountId = crypto.randomUUID();
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
    });
    await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
    const listener = subscribe(accountId);

    const { handleRuntimeSocketClosed } = await import("@/server/runtime/signals");
    await handleRuntimeSocketClosed(runtimeId);

    expect(listener.runtimeChangedFrames()).toHaveLength(1);

    listener.unsubscribe();
  });
});
