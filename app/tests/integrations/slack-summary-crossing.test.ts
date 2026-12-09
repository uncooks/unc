import { getCapabilityHandler } from "@/server/integrations/routing/registry";
import * as dueClock from "@/server/scheduler/due-work-time";
import { jsonStringField } from "@/lib/json-value";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import {
  integrationDisclosureGrants,
  integrationOutbox,
  slackBreakoutIntents,
  slackChannelOffers,
  slackSummaryDrafts,
  taskChannels,
  taskInputMailbox,
} from "@/server/db/schema";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  requireFixtureValue as required,
  createSlackCoreOffers,
  SLACK_CORE,
} from "../helpers/slack-core";
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup?.();
  cleanup = undefined;
  setSlackRoutingClientFactory();
});
async function setup() {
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
  if (!channel) throw new Error("breakout missing");
  const source = {
    channel: jsonStringField(channel.coordinates, "channel") ?? "",
    thread: jsonStringField(channel.coordinates, "thread_ts") ?? "",
  };
  const activity = () =>
    db.insert(taskInputMailbox).values({
      taskId: f.task.id,
      deliveryId: randomUUID(),
      sourceChannelIds: [channel.id],
      sender: { userId: f.scaffold.userId },
      payload: "Please share this summary with the channel.",
    });
  await activity();
  const summary = await f.offer(
    "summary",
    channel.id,
    "Private decision <@UUNINVOLVED> @everyone.",
  );
  await f.drain();
  const grants = () =>
    db
      .select()
      .from(integrationDisclosureGrants)
      .where(eq(integrationDisclosureGrants.taskId, f.task.id));
  return { ...f, db, channel, source, summary, activity, grants };
}
function submission(f: Awaited<ReturnType<typeof setup>>, body: string): JsonObject {
  const args = f.client.callsTo("views.open").at(-1)?.args;
  const candidate = args && isJsonObject(args) ? (args.view ?? null) : null;
  const view = isJsonObject(candidate) ? candidate : null;
  if (!view || typeof view.private_metadata !== "string") throw new Error("modal missing");
  return {
    type: "view_submission",
    team: { id: SLACK_CORE.workspaceId },
    api_app_id: SLACK_CORE.appId,
    user: { id: SLACK_CORE.humanUserId },
    trigger_id: randomUUID(),
    view: {
      id: "VSUMMARY",
      hash: randomUUID(),
      private_metadata: view.private_metadata,
      state: { values: { summary: { text: { value: body } } } },
    },
  };
}
describe("core summary crossing", () => {
  it("preview is private, attributed and mention-safe; Post grants exactly one immutable approved draft to the frozen destination", async () => {
    const f = await setup();
    expect(await f.grants()).toHaveLength(0);
    const before = f.client
      .callsTo("chat.postMessage")
      .filter((c) => isJsonObject(c.args) && c.args.channel === SLACK_CORE.channelId).length;
    await f.deliver(f.press(f.summary, "summary.post", f.source));
    await f.drain();
    expect(await f.grants()).toMatchObject([
      {
        purpose: "summary",
        ownerUserId: f.scaffold.userId,
        sourceChannelId: f.channel.id,
        destinationChannelIds: f.summary.destinationChannelIds,
      },
    ]);
    const [draft] = await f.db.select().from(slackSummaryDrafts);
    expect(draft?.body).toContain("Shared by");
    expect(draft?.body).toContain("@\u200b");
    const posts = f.client
      .callsTo("chat.postMessage")
      .filter((c) => isJsonObject(c.args) && c.args.channel === SLACK_CORE.channelId);
    expect(posts).toHaveLength(before + 1);
    expect(JSON.stringify(posts.at(-1)?.args)).not.toContain("<@UUNINVOLVED>");
    await f.deliver(f.press(f.summary, "summary.post", f.source));
    await f.drain();
    expect(await f.grants()).toHaveLength(1);
  });
  it("reopens a cancelled summary Edit modal after 20 minutes and posts exactly one approved draft", async () => {
    const f = await setup();
    const handler = getCapabilityHandler("summary.edit");
    if (!handler) throw new Error("opener missing");
    const execute = vi.spyOn(handler, "execute");
    await f.deliver(f.press(f.summary, "summary.edit", f.source));
    const cancelled = submission(f, "cancelled bytes");
    vi.spyOn(dueClock, "dueWorkTime").mockResolvedValue(new Date(Date.now() + 20 * 60000));
    await f.deliver(f.press(f.summary, "summary.edit", f.source));
    expect(f.client.callsTo("views.open")).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await f.grants()).toHaveLength(0);
    await f.deliver(cancelled);
    expect(await f.grants()).toHaveLength(0);
    const current = submission(f, "Fresh approved bytes");
    await f.deliver(current);
    await f.deliver(current);
    expect(await f.grants()).toHaveLength(1);
    const drafts = await f.db.select().from(slackSummaryDrafts);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.body).toContain("Fresh approved bytes");
  });
  it.each(["summary.post", "summary.cancel"])(
    "an Edit modal cannot submit after %s consumes the single offer",
    async (terminal) => {
      const f = await setup();
      await f.deliver(f.press(f.summary, "summary.edit", f.source));
      const stale = submission(f, "edited secret");
      expect(await f.grants()).toHaveLength(0);
      await f.deliver(f.press(f.summary, terminal, f.source));
      await f.deliver(stale);
      await f.drain();
      expect(await f.grants()).toHaveLength(terminal === "summary.post" ? 1 : 0);
      expect(
        (
          await f.db
            .select()
            .from(slackChannelOffers)
            .where(eq(slackChannelOffers.id, f.summary.id))
        )[0]?.state,
      ).toBe(terminal === "summary.post" ? "posted" : "cancelled");
      expect(
        (await f.db.select().from(slackSummaryDrafts)).some((d) =>
          d.body.includes("edited secret"),
        ),
      ).toBe(false);
    },
  );
  it("Edit-submit wins atomically, later Cancel/Post refuse, and Revoke deletes the sent disclosure", async () => {
    const f = await setup();
    await f.deliver(f.press(f.summary, "summary.edit", f.source));
    await f.deliver(submission(f, "Only the approved edited bytes."));
    await f.deliver(f.press(f.summary, "summary.cancel", f.source));
    await f.deliver(f.press(f.summary, "summary.post", f.source));
    await f.drain();
    const [draft] = await f.db.select().from(slackSummaryDrafts);
    expect(draft?.body).toContain("Only the approved edited bytes.");
    expect(await f.grants()).toHaveLength(1);
    const [offer] = await f.db
      .select()
      .from(slackChannelOffers)
      .where(eq(slackChannelOffers.id, f.summary.id));
    await f.deliver(f.press(required(offer), "summary.revoke", f.source));
    await f.drain();
    expect((await f.grants())[0]?.revokedAt).not.toBeNull();
    expect(
      await f.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.disclosureGrantId, required(required(offer).grantId)),
            eq(integrationOutbox.op, "delete"),
          ),
        ),
    ).toHaveLength(1);
  });
  it("closing a breakout atomically revokes its summary; stale signed controls cannot send or duplicate cleanup", async () => {
    const f = await setup();
    await f.deliver(f.press(f.summary, "summary.post", f.source));
    await f.drain();
    const [offer] = await f.db
      .select()
      .from(slackChannelOffers)
      .where(eq(slackChannelOffers.id, f.summary.id));
    const [intent] = await f.db
      .select()
      .from(slackBreakoutIntents)
      .where(eq(slackBreakoutIntents.channelId, f.channel.id));
    await f.deliver(f.press(required(intent), "breakout.revoke", f.source));
    expect(
      (await f.db.select().from(taskChannels).where(eq(taskChannels.id, f.channel.id)))[0]?.status,
    ).toBe("closed");
    // Closure alone must revoke, without requiring another press on the closed thread.
    const [grant] = await f.grants();
    expect(required(grant).revokedAt).not.toBeNull();
    const deletes = () =>
      f.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.disclosureGrantId, required(grant).id),
            eq(integrationOutbox.op, "delete"),
          ),
        );
    expect(await deletes()).toHaveLength(1);
    const posts = f.client.callsTo("chat.postMessage").length;
    const stale = f.press(required(offer), "summary.revoke", f.source);
    await f.deliver(stale);
    await f.deliver(stale);
    await f.deliver(f.press(f.summary, "summary.post", f.source));
    await f.deliver(f.press(required(intent), "breakout.revoke", f.source));
    await f.drain();
    expect(await deletes()).toMatchObject([{ status: "sent" }]);
    expect(f.client.callsTo("chat.delete")).toHaveLength(1);
    expect(f.client.callsTo("chat.postMessage")).toHaveLength(posts);
    expect((await f.grants())[0]?.revokedAt).toEqual(required(grant).revokedAt);
  });
  it.each(["supersession", "archive"])(
    "%s closes a breakout and revokes its public disclosure exactly once",
    async (path) => {
      const f = await setup();
      await f.deliver(f.press(f.summary, "summary.post", f.source));
      await f.drain();
      const [offer] = await f.db
        .select()
        .from(slackChannelOffers)
        .where(eq(slackChannelOffers.id, f.summary.id));
      if (path === "supersession") {
        const next = await f.offer("breakout");
        await f.deliver(f.press(next, "breakout.open"));
        await f.drain();
        const channels = await f.db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.taskId, f.task.id));
        expect(
          channels.filter((channel) => channel.side && channel.status !== "closed"),
        ).toHaveLength(1);
      } else {
        await f.receive({ type: "channel_archive", channel: f.source.channel });
        await f.flushAfter();
        await f.inboxPass();
      }
      expect(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, f.channel.id)))[0]
          ?.status,
      ).toBe("closed");
      const [grant] = await f.grants();
      expect(required(grant).revokedAt).not.toBeNull();
      const deletes = () =>
        f.db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.disclosureGrantId, required(grant).id),
              eq(integrationOutbox.op, "delete"),
            ),
          );
      expect(await deletes()).toHaveLength(1);
      await f.deliver(f.press(required(offer), "summary.revoke", f.source));
      if (path === "archive") {
        await f.receive({ type: "channel_archive", channel: f.source.channel });
        await f.flushAfter();
        await f.inboxPass();
      }
      await f.drain();
      expect(await deletes()).toMatchObject([{ status: "sent" }]);
      expect(f.client.callsTo("chat.delete")).toHaveLength(1);
    },
  );
  it("offers consume new durable human activity once and reject a private origin with no breakout destination", async () => {
    const f = await setup();
    await expect(f.offer("summary", f.channel.id, "Again")).rejects.toThrow(
      "summary_new_development_required",
    );
    await f.activity();
    await expect(f.offer("summary", f.channel.id, "New development")).resolves.toMatchObject({
      kind: "summary",
    });
    await f.db
      .update(taskChannels)
      .set({ side: false, recipientAgentId: null })
      .where(eq(taskChannels.id, f.channel.id));
    await expect(f.offer("summary", f.channel.id, "No destination")).rejects.toThrow(
      "destination_unauthorized",
    );
  });
});
