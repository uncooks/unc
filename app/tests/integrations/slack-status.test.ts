import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { integrationOutbox, taskChannels, tasks } from "@/server/db/schema";
import type { ChannelStatusSnapshot } from "@/server/db/json-types";
import { enqueueLifecycleOutboxOp } from "@/server/integrations/outbound/enqueue";
import { armChannelTerminalResult } from "@/server/integrations/outbound/lifecycle";
import { createSlackOutbound } from "@/server/integrations/slack/outbox-handlers";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel, withClaimedOutboxRow } from "../helpers/slack";
import { createFakeSlackClient } from "../helpers/fake-slack";

describe("address-only outbound: Slack status is non-message progress", () => {
  it.each([false, true])(
    "ignores legacy persisted messageText with queued snapshot=%s",
    async (queuedSnapshot) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        await seedSlackIntegration(db, s);
        const channel = await seedSlackTaskChannel(db, s, { channel: "C_STATUS", ts: "1.0" });
        const snapshot: ChannelStatusSnapshot = {
          phase: "execute",
          outcome: null,
          activity: "working",
          messageText: "LEGACY PRIVATE PROSE",
          targets: [{ messageId: "1.0", role: "origin", answered: false, state: "working" }],
          composer: null,
        };
        const queued = await db.transaction((tx) =>
          enqueueLifecycleOutboxOp(tx, {
            subject: { taskId: s.taskId, channelId: channel.id },
            op: "status",
            payload: { op: "status", state: "started", text: "LEGACY QUEUED PROSE" },
            actor: { kind: "system" },
            idempotencyKey: "legacy-status-prose",
          }),
        );
        await db
          .update(taskChannels)
          .set({ statusSnapshot: snapshot })
          .where(eq(taskChannels.id, channel.id));
        const [op] = await db
          .update(integrationOutbox)
          .set({
            payload: {
              op: "status",
              state: "started",
              text: "LEGACY QUEUED PROSE",
              ...(queuedSnapshot ? { snapshot } : {}),
            },
          })
          .where(eq(integrationOutbox.id, queued.id))
          .returning();
        if (!op) throw new Error("missing legacy status");
        const fake = createFakeSlackClient();
        const outbound = createSlackOutbound(() => fake);
        const result = await withClaimedOutboxRow(db, op, (claimed) =>
          outbound.handlers.status.dispatch(
            claimed,
            {
              subject: "task_channel",
              accountId: s.accountId,
              projectId: s.projectId,
              channelRow: { ...channel, statusSnapshot: snapshot },
              outboxRow: claimed,
            },
            { db, signal: AbortSignal.timeout(10_000), checkpoint: () => Promise.resolve() },
          ),
        );
        expect(result).toMatchObject({ sent: true });
        expect(fake.callsTo("chat.postMessage")).toEqual([]);
        expect(fake.callsTo("chat.update")).toEqual([]);
        expect(fake.callsTo("reactions.add")).toHaveLength(1);
        expect([...(fake.reactions.get("C_STATUS:1.0") ?? [])]).toEqual(["eyes"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("sends exactly one automatic Result to the public origin and each checked public channel", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      await seedSlackIntegration(db, s);
      const origin = await seedSlackTaskChannel(db, s, { channel: "C_ORIGIN", ts: "1.0" });
      const secondary = await seedSlackTaskChannel(db, s, { channel: "C_SECONDARY", ts: "2.0" });
      const [task] = await db
        .update(tasks)
        .set({ integrationOriginChannelKey: origin.logicalKey })
        .where(eq(tasks.id, s.taskId))
        .returning();
      if (!task) throw new Error("missing task");
      await db.transaction((tx) =>
        armChannelTerminalResult(tx, task, "origin-terminal", {
          status: "completed",
          summary: "Result for the origin",
        }),
      );
      const ops = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, s.taskId));
      expect(origin.privacy).toBe("public");
      expect(secondary).toMatchObject({ privacy: "public", result: true });
      const resultChannelIds = ops
        .filter((op) => op.op === "result_card")
        .map((op) => op.channelId);
      expect(resultChannelIds).toHaveLength(2);
      expect(resultChannelIds).toEqual(expect.arrayContaining([origin.id, secondary.id]));
      expect(ops.filter((op) => op.op === "status").map((op) => op.channelId)).toEqual([origin.id]);
      expect(
        ops
          .filter((op) => op.op === "status")
          .every((op) => "text" in op.payload && op.payload.text === ""),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
