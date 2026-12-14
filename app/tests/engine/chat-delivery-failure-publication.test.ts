import { afterEach, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { appRelations, events, pendingAgentInputs } from "@/server/db/schema";
import {
  appendTaskEvent,
  collectTaskEventPublication,
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  publishInsertedTaskEvent,
} from "@/server/engine/events";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
  terminallyRemovePendingInputsForAgent,
} from "@/server/engine/pending-input-outbox";
import { publishUiTaskEvent } from "@/server/ui/hub";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

vi.mock("@/server/ui/hub", async (original) => ({
  ...(await original<typeof import("@/server/ui/hub")>()),
  publishUiTaskEvent: vi.fn(() => Promise.resolve()),
}));
vi.mock("@/server/engine/user-signals", async (original) => ({
  ...(await original<typeof import("@/server/engine/user-signals")>()),
  publishCommittedTaskMutationWithoutPreImage: vi.fn(() => Promise.resolve()),
}));
afterEach(() => vi.clearAllMocks());

async function setup() {
  const { db, pglite } = await createTestDatabase();
  const fixture = await scaffoldTask(db, { withWorker: false });
  const chat = await insertTaskEventRow(db, {
    taskId: fixture.taskId,
    agentId: null,
    eventType: "UserChat",
    source: "user",
    payload: { type: "UserChat", userId: fixture.userId, text: "hello" },
  });
  if (!chat) throw new Error("chat missing");
  const [input] = await db
    .insert(pendingAgentInputs)
    .values({
      id: ulid(),
      taskId: fixture.taskId,
      targetAgentId: fixture.coordinator.id,
      kind: "review_notice",
      payload: "hello",
      triggeringEventId: chat.id,
    })
    .returning();
  if (!input) throw new Error("input missing");
  vi.mocked(publishUiTaskEvent).mockClear();
  return { db, pglite, fixture, chat, input };
}

it("publishes a deliberate-stop failure from an agent purge once after commit", async () => {
  const { db, pglite, fixture, chat } = await setup();
  try {
    await db.transaction(async (tx) => {
      const removed = await terminallyRemovePendingInputsForAgent(tx, {
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        reason: "deliberate_stop",
      });
      expect(removed).toHaveLength(1);
      expect(publishUiTaskEvent).not.toHaveBeenCalled();
    });
    const [failure] = await db
      .select()
      .from(events)
      .where(eq(events.eventType, "UserChatDeliveryFailed"));
    expect(failure?.payload).toEqual({
      type: "UserChatDeliveryFailed",
      triggeringEventId: chat.id,
      attemptId: chat.id,
      reason: "dropped",
      cause: "deliberate_stop",
    });
    if (!failure) throw new Error("failure missing");
    expect(publishUiTaskEvent).toHaveBeenCalledTimes(1);
    await publishInsertedTaskEvent(db, failure);
    expect(publishUiTaskEvent).toHaveBeenCalledTimes(1);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each(["needs_manual_start", "refused", "ttl"] as const)(
  "retains the %s cause and publishes a root removal",
  async (cause) => {
    const { db, pglite, chat, input } = await setup();
    try {
      const removed = await terminallyRemovePendingInput(db, {
        identity: pendingInputTerminalRemovalIdentity(input),
        reason: cause === "ttl" ? "ttl" : "dropped",
        cause,
      });
      expect(removed.failureEvent?.payload).toMatchObject({ cause, attemptId: chat.id });
      expect(publishUiTaskEvent).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("keeps a rolled-back input and emits no failure publication", async () => {
  const { db, pglite, input } = await setup();
  try {
    await expect(
      db.transaction(async (tx) => {
        await terminallyRemovePendingInput(tx, {
          identity: pendingInputTerminalRemovalIdentity(input),
          reason: "deliberate_stop",
        });
        throw new Error("rollback stop");
      }),
    ).rejects.toThrow("rollback stop");
    expect(
      await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, input.id)),
    ).toHaveLength(1);
    expect(
      await db.select().from(events).where(eq(events.eventType, "UserChatDeliveryFailed")),
    ).toEqual([]);
    expect(publishUiTaskEvent).not.toHaveBeenCalled();
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("publishes outside a collecting transaction on a root handle", async () => {
  const { db, pglite, chat } = await setup();
  try {
    await collectTaskEventPublication(db, chat);
    expect(publishUiTaskEvent).toHaveBeenCalledTimes(1);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it.each([false, true])(
  "keeps a root UserChat insert unpublished until collection (deduplicated: %s)",
  async (deduplicated) => {
    const { db, pglite, fixture } = await setup();
    try {
      const opts = {
        taskId: fixture.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user" as const,
        payload: { type: "UserChat" as const, userId: fixture.userId, text: "next chat" },
      };
      const row = deduplicated
        ? (await insertTaskEventRowIfAbsent(db, { ...opts, dedupeKey: "root-chat" })).row
        : await insertTaskEventRow(db, opts);
      if (!row) throw new Error("chat missing");
      expect(publishUiTaskEvent).not.toHaveBeenCalled();
      await collectTaskEventPublication(db, row);
      expect(publishUiTaskEvent).toHaveBeenCalledExactlyOnceWith(db, row);
      if (deduplicated) {
        expect(await insertTaskEventRowIfAbsent(db, { ...opts, dedupeKey: "root-chat" })).toEqual({
          inserted: false,
          row: null,
        });
        expect(publishUiTaskEvent).toHaveBeenCalledTimes(1);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  },
);

it("publishes a root UserChat append once after its admission transaction", async () => {
  const { db, pglite, fixture } = await setup();
  try {
    const row = await appendTaskEvent(db, {
      taskId: fixture.taskId,
      agentId: null,
      eventType: "UserChat",
      source: "user",
      payload: { type: "UserChat", userId: fixture.userId, text: "appended chat" },
    });
    expect(publishUiTaskEvent).toHaveBeenCalledExactlyOnceWith(db, row);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("rejects an unwrapped transaction instead of losing its publication", async () => {
  const { pglite, chat } = await setup();
  try {
    const raw = drizzle({ client: pglite, relations: appRelations });
    await expect(raw.transaction((tx) => collectTaskEventPublication(tx, chat))).rejects.toThrow(
      "collecting transaction",
    );
    expect(publishUiTaskEvent).not.toHaveBeenCalled();
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("orders mixed auto and explicit drawn rows by event id after commit", async () => {
  const { db, pglite, fixture } = await setup();
  try {
    const rows = await db.transaction(async (tx) => {
      const first = await insertTaskEventRow(tx, {
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "review_notice", text: "first" },
      });
      const second = await insertTaskEventRow(tx, {
        taskId: fixture.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fixture.userId, text: "second" },
      });
      if (!first || !second) throw new Error("drawn rows missing");
      // The explicit sender queues on the same transaction as automatic inserts.
      await publishInsertedTaskEvent(tx, second);
      expect(publishUiTaskEvent).not.toHaveBeenCalled();
      return [first, second];
    });
    expect(vi.mocked(publishUiTaskEvent).mock.calls.map((call) => call[1].id)).toEqual(
      rows.map((row) => row.id),
    );
    for (const row of rows.toReversed()) await publishInsertedTaskEvent(db, row);
    expect(publishUiTaskEvent).toHaveBeenCalledTimes(2);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("drops automatically registered rows with their savepoint", async () => {
  const { db, pglite, fixture } = await setup();
  try {
    await db.transaction(async (tx) => {
      await expect(
        tx.transaction(async (nested) => {
          await insertTaskEventRow(nested, {
            taskId: fixture.taskId,
            agentId: fixture.coordinator.id,
            eventType: "SystemInput",
            source: "system",
            payload: { type: "SystemInput", kind: "review_notice", text: "rollback" },
          });
          throw new Error("discard auto publication");
        }),
      ).rejects.toThrow("discard auto publication");
      await insertTaskEventRow(tx, {
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "review_notice", text: "committed" },
      });
    });
    expect(vi.mocked(publishUiTaskEvent).mock.calls.map((call) => call[1].payload)).toEqual([
      { type: "SystemInput", kind: "review_notice", text: "committed" },
    ]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
