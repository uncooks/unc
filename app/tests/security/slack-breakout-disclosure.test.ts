import { jsonStringField } from "@/lib/json-value";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  integrationDisclosureGrants,
  slackBreakoutIntents,
  taskChannels,
  taskInputMailbox,
} from "@/server/db/schema";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { requireFixtureValue as required, createSlackCoreOffers } from "../helpers/slack-core";
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  setSlackRoutingClientFactory();
});
describe("breakout disclosure security through signed ingress", () => {
  it("never sends a summary without the exact owner's current consent, across actor/source/installation substitutions", async () => {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const f = await createSlackCoreOffers(db);
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    await f.drain();
    const [intent] = await db
      .select()
      .from(slackBreakoutIntents)
      .where(eq(slackBreakoutIntents.taskId, f.task.id));
    const [channel] = await db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, required(required(intent).channelId)));
    if (!channel) throw new Error("missing private channel");
    await db.insert(taskInputMailbox).values({
      taskId: f.task.id,
      deliveryId: randomUUID(),
      sourceChannelIds: [channel.id],
      sender: { userId: f.scaffold.userId },
      payload: "private",
    });
    const summary = await f.offer("summary", channel.id, "Sensitive private content");
    await f.drain();
    expect(await db.select().from(integrationDisclosureGrants)).toHaveLength(0);
    const source = {
      channel: jsonStringField(channel.coordinates, "channel") ?? "",
      thread: jsonStringField(channel.coordinates, "thread_ts") ?? "",
    };
    await f.deliver(f.press(summary, "summary.post", source, "UNMAPPED"));
    await f.deliver(f.press(summary, "summary.post", { ...source, thread: "forged-thread" }));
    const foreign = f.press(summary, "summary.post", source);
    foreign.team = { id: "TFOREIGN" };
    await f.deliver(foreign);
    await f.drain();
    expect(await db.select().from(integrationDisclosureGrants)).toHaveLength(0);
    await f.deliver(f.press(summary, "summary.cancel", source));
    await f.deliver(f.press(summary, "summary.post", source));
    await f.drain();
    expect(await db.select().from(integrationDisclosureGrants)).toHaveLength(0);
    f.dispose();
  });
});
