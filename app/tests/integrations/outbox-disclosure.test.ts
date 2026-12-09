import { describe, expect, it } from "vitest";
import { taskChannels } from "@/server/db/schema";
import { listChannelsVisibleFrom } from "@/server/integrations/outbound/disclosure";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

describe("channel disclosure boundaries", () => {
  it("isolates private/side sources and limits public discovery to the same task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const foreign = await scaffoldTask(db, { withWorker: false });
      const rows = await db
        .insert(taskChannels)
        .values([
          {
            taskId: s.taskId,
            provider: "fixture",
            kind: "thread",
            logicalKey: "public-one",
            coordinates: {},
          },
          {
            taskId: s.taskId,
            provider: "fixture",
            kind: "thread",
            logicalKey: "public-two",
            coordinates: {},
          },
          {
            taskId: s.taskId,
            provider: "fixture",
            kind: "dm",
            logicalKey: "private",
            coordinates: {},
            privacy: "private",
            ownerUserId: s.userId,
          },
          {
            taskId: s.taskId,
            provider: "fixture",
            kind: "thread",
            logicalKey: "side",
            coordinates: {},
            side: true,
          },
          {
            taskId: s.taskId,
            provider: "fixture",
            kind: "thread",
            logicalKey: "closed",
            coordinates: {},
            status: "closed",
          },
          {
            taskId: foreign.taskId,
            provider: "fixture",
            kind: "thread",
            logicalKey: "foreign",
            coordinates: {},
          },
        ])
        .returning();
      const [publicOne, publicTwo, privateChannel, side, closed] = rows;
      if (!publicOne || !publicTwo || !privateChannel || !side || !closed)
        throw new Error("Missing channel fixtures");
      await db.transaction(async (tx) => {
        expect(
          (await listChannelsVisibleFrom(tx, publicOne.id)).map((row) => row.id).sort(),
        ).toEqual([publicOne.id, publicTwo.id, closed.id].sort());
        expect((await listChannelsVisibleFrom(tx, privateChannel.id)).map((row) => row.id)).toEqual(
          [privateChannel.id],
        );
        expect((await listChannelsVisibleFrom(tx, side.id)).map((row) => row.id)).toEqual([
          side.id,
        ]);
        expect((await listChannelsVisibleFrom(tx, closed.id)).map((row) => row.id).sort()).toEqual(
          [publicOne.id, publicTwo.id, closed.id].sort(),
        );
        expect(await listChannelsVisibleFrom(tx, "00000000-0000-0000-0000-000000000000")).toEqual(
          [],
        );
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
