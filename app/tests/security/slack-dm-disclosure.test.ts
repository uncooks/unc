import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { externalIdentities, members, taskChannels, users } from "@/server/db/schema";
import { readSlackMentionAudience } from "@/server/integrations/slack/mention-audience";
import { renderSlackOutboxText } from "@/server/integrations/slack/outbox-render";
import { listChannelsVisibleFrom } from "@/server/integrations/outbound/disclosure";
import { uiQuestionFixture, type UiQuestionFixture } from "../helpers/ui-question-fixture";

let f: UiQuestionFixture | undefined;
afterEach(async () => {
  await f?.cleanup();
  f = undefined;
});
describe("core DM source disclosure", () => {
  async function setup() {
    f = await uiQuestionFixture({}, { privateOrigin: true, otherSide: true });
    const ceoId = crypto.randomUUID();
    await f.db.insert(users).values({ id: ceoId, name: "ceo", email: ceoId + "@test.local" });
    await f.db.insert(members).values({
      id: crypto.randomUUID(),
      organizationId: f.s.accountId,
      userId: ceoId,
      role: "member",
      createdAt: new Date(),
    });
    await f.db.insert(externalIdentities).values({
      id: crypto.randomUUID(),
      accountId: f.s.accountId,
      provider: "slack",
      externalWorkspaceId: "T1",
      externalUserId: "UCEO",
      userId: ceoId,
      provenance: "admin_mapping",
    });
    const [channel] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.logicalKey, "origin-private"));
    if (!channel) throw new Error("DM missing");
    return { fixture: f, channel };
  }
  it("does not turn an account-wide handle into a ping outside the exact DM audience", async () => {
    const { fixture, channel } = await setup();
    const op = await fixture.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: fixture.s.taskId, channelId: channel.id },
        op: "post",
        payload: { op: "post", text: "hello @ceo and @testuser" },
        actor: { kind: "agent", agentId: fixture.s.coordinator.id },
        idempotencyKey: "dm-audience-post",
      }),
    );
    const audience = await readSlackMentionAudience(
      fixture.db,
      fixture.fake,
      op,
      { installationId: fixture.integration.integration.id, channel: "D_ORIGIN", thread_ts: "3.0" },
      new AbortController().signal,
    );
    expect(audience.map((person) => person.providerUserId)).toEqual(["UTEST"]);
    const text = renderSlackOutboxText("hello @ceo and @testuser", audience);
    expect(text).toContain("@ceo");
    expect(text).not.toContain("<@UCEO>");
    expect(text).toContain("<@UTEST>");
    await fixture.db
      .update(taskChannels)
      .set({ ownerUserId: null })
      .where(eq(taskChannels.id, channel.id));
    expect(
      await readSlackMentionAudience(
        fixture.db,
        fixture.fake,
        op,
        {
          installationId: fixture.integration.integration.id,
          channel: "D_ORIGIN",
          thread_ts: "3.0",
        },
        new AbortController().signal,
      ),
    ).toEqual([]);
  });
  it("does not disclose the public source or another member's DM from a private source", async () => {
    const { fixture, channel } = await setup();
    const visible = await fixture.db.transaction((tx) => listChannelsVisibleFrom(tx, channel.id));
    expect(visible.map((row) => row.id)).toEqual([channel.id]);
  });
});
