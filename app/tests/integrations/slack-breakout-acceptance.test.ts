/** W11 cross-cutting acceptance: the private continuation works without the web UI. */
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import {
  members,
  agents,
  integrationOutbox,
  integrationStatusRefreshes,
  projectIntegrations,
  slackBreakoutIntents,
  taskChannels,
  taskStates,
  pendingAgentInputs,
  runtimes,
  users,
} from "@/server/db/schema";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedExternalIdentity } from "../helpers/slack";

import {
  createSlackCoreOffers,
  createSlackCoreMcpRawCaller,
  requireFixtureValue as required,
  SLACK_CORE,
} from "../helpers/slack-core";
import { drainTaskInputMailbox } from "@/server/integrations/routing/mailbox";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { refreshChannelStatusSnapshots } from "@/server/integrations/outbound/status-snapshot";
import * as runtimeCommands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { acceptRuntimeCommandWithProcessEvidence } from "../helpers/runtime-command-lifecycle";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";

describe("W11 breakout acceptance", () => {
  let db: TestDb;
  let core: Awaited<ReturnType<typeof createSlackCoreOffers>> | undefined;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;

  beforeEach(async () => {
    process.env.VITEST = "true";
    process.env.UNC_PUBLIC_URL = "https://unc.example";
    clearSlackSelfIdentityCache();
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      core?.dispose();
      core = undefined;
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  async function coreFixture() {
    const peer = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation((...args) =>
      acceptRuntimeCommandWithProcessEvidence(db, ...args),
    );
    core = await createSlackCoreOffers(db);
    const f = core;
    const call = await createSlackCoreMcpRawCaller({
      projectId: f.task.projectId,
      taskNumber: f.task.number,
      wireName: f.agent.wireName,
      executionGeneration: f.agent.executionGeneration,
    });
    return { ...f, call, peer };
  }
  type CoreFixture = Awaited<ReturnType<typeof coreFixture>>;
  async function sideRow(id: string) {
    return required((await db.select().from(taskChannels).where(eq(taskChannels.id, id)))[0]);
  }
  async function coreOffer(f: CoreFixture, text: string, user: string = SLACK_CORE.humanUserId) {
    const result = await f.call("post_to_channel", {
      channel: f.channel.id,
      text,
      offer: "breakout",
    });
    expect(result.isError).not.toBe(true);
    await f.drain();
    const op = required(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(and(eq(integrationOutbox.taskId, f.task.id), eq(integrationOutbox.op, "post")))
      ).find((row) => "text" in row.payload && row.payload.text === text),
    );
    const offerPost = f.client
      .callsTo("chat.postMessage")
      .find(
        (call) =>
          isJsonObject(call.args) &&
          Array.isArray(call.args.blocks) &&
          JSON.stringify(call.args.blocks).includes(text),
      );
    if (!offerPost || !isJsonObject(offerPost.args)) throw new Error("Offer post missing");
    const blocks = offerPost.args.blocks;
    const control = Array.isArray(blocks)
      ? blocks
          .flatMap((block) =>
            isJsonObject(block) && Array.isArray(block.elements) ? block.elements : [],
          )
          .find(
            (element) =>
              isJsonObject(element) && element.action_id === "unc_capability:breakout.open",
          )
      : undefined;
    if (!control || !isJsonObject(control)) throw new Error("Core breakout control missing");
    expect(control.text).toMatchObject({ text: "Continue in DM" });
    const response = await f.deliver({
      type: "block_actions",
      team: { id: SLACK_CORE.workspaceId },
      api_app_id: SLACK_CORE.appId,
      user: { id: user },
      trigger_id: ulid(),
      channel: { id: SLACK_CORE.channelId },
      message: { ts: required(op.providerMessageId), thread_ts: SLACK_CORE.rootTs },
      actions: [
        {
          action_id: jsonStringField(control, "action_id") ?? "",
          value: jsonStringField(control, "value") ?? "",
          action_ts: ulid(),
        },
      ],
    });
    expect(response.status).toBe(200);
    await f.drain();
    const intent = required(
      (
        await db
          .select()
          .from(slackBreakoutIntents)
          .where(
            and(
              eq(slackBreakoutIntents.taskId, f.task.id),
              eq(slackBreakoutIntents.providerUserId, user),
            ),
          )
          .orderBy(desc(slackBreakoutIntents.generation))
      )[0],
    );
    expect(intent.state).toBe("attached");
    return sideRow(required(intent.channelId));
  }
  async function working(f: CoreFixture) {
    const agent = required((await db.select().from(agents).where(eq(agents.id, f.agent.id)))[0]);
    const state = required(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, f.task.id)))[0],
    );
    await db.transaction(async (tx) => {
      const execution = await appendAndProjectTaskLifecycle(tx, {
        taskId: f.task.id,
        previousLifecycleEventId: state.lastLifecycleEventId,
        dedupeKey: ulid(),
        source: "system",
        payload: { type: "TaskExecutionStarted", cycle: state.cycle, planId: null },
      });
      expect(execution.applied).toBe(true);
    });
    await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.task.id,
        agentId: agent.id,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        dedupeKey: ulid(),
        source: "runtime",
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId: agent.id,
          runtimeId: required(agent.runtimeId),
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: required(agent.turnIncarnationId),
          turnEpoch: agent.turnEpoch,
          state: "working",
        },
      }),
    );
  }
  async function coreReply(
    f: CoreFixture,
    channel: Awaited<ReturnType<typeof sideRow>>,
    text: string,
  ) {
    const ts = `${String(Math.floor(Date.now() / 1000))}.001234`;
    const thread = jsonStringField(channel.coordinates, "thread_ts") ?? "";
    vi.spyOn(f.client, "conversationsRepliesMessage").mockResolvedValueOnce({
      ts,
      thread_ts: thread,
      text,
      user: SLACK_CORE.humanUserId,
    });
    expect(
      (
        await f.receive({
          type: "message",
          channel_type: channel.side ? "im" : "channel",
          channel: jsonStringField(channel.coordinates, "channel") ?? "",
          user: SLACK_CORE.humanUserId,
          ts,
          thread_ts: thread,
          text,
        })
      ).status,
    ).toBe(200);
    await f.inboxPass();
    await drainTaskInputMailbox(f.task.id, db);
  }

  it("continues from a channel offer through a signed click, DM delivery and agent answer without web-app interaction", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "I can continue in DM");
    expect(side).toMatchObject({
      privacy: "private",
      side: true,
      ownerUserId: f.scaffold.userId,
      status: "active",
    });
    const channel = jsonStringField(side.coordinates, "channel");
    expect(channel?.startsWith("D")).toBe(true);
    await coreReply(f, side, "What should I do next?");
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.task.id));
    expect(
      inputs.some((input) => input.payload.includes("What should I do next?")) ||
        f.peer.mock.calls.some(
          ([, command]) =>
            command.type === "SendInput" &&
            JSON.stringify(command).includes("What should I do next?"),
        ),
    ).toBe(true);
    expect(
      (await f.call("post_to_channel", { channel: side.id, text: "Here is the private answer" }))
        .isError,
    ).not.toBe(true);
    await f.drain();
    expect(
      f.client
        .callsTo("chat.postMessage")
        .find((call) => JSON.stringify(call.args).includes("Here is the private answer"))?.args,
    ).toMatchObject({ channel, thread_ts: jsonStringField(side.coordinates, "thread_ts") });
  });

  it("a breakout reply to a parked coordinator is due work for its asleep runtime", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "I can continue in DM");
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason: "idle_ttl" })
      .where(eq(agents.id, f.agent.id));
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, f.runtimeId));
    await db.delete(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, f.task.id));
    expect(await hasRuntimeDueWork(db, f.runtimeId)).toBe(false);
    await coreReply(f, side, "Side question while you sleep");
    const inputs = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.agent.id));
    expect(inputs.some((input) => input.payload.includes("Side question while you sleep"))).toBe(
      true,
    );
    expect(await hasRuntimeDueWork(db, f.runtimeId)).toBe(true);
  });

  it("supersedes a different signed offer and leaves the one-open-breakout index as the final fence", async () => {
    const f = await coreFixture();
    const first = await coreOffer(f, "first private offer");
    const second = await coreOffer(f, "a genuinely different offer");
    expect((await sideRow(first.id)).status).toBe("closed");
    expect(second.status).toBe("active");
    expect(
      f.client
        .callsTo("chat.postMessage")
        .some((call) => JSON.stringify(call.args).includes("Continued in a new thread")),
    ).toBe(true);
    const intents = await db
      .select()
      .from(slackBreakoutIntents)
      .where(eq(slackBreakoutIntents.taskId, f.task.id));
    expect(intents).toHaveLength(2);
    expect(intents.find((intent) => intent.channelId === first.id)?.state).toBe("superseded");
    const active = required(intents.find((intent) => intent.state === "attached"));
    const candidate = await f.offer("breakout", f.channel.id, "Independent constraint candidate");
    await expect(
      db.insert(slackBreakoutIntents).values({
        offerId: candidate.id,
        taskId: active.taskId,
        ownerUserId: active.ownerUserId,
        providerUserId: active.providerUserId,
        generation: active.generation + 1,
        state: "attached",
      }),
    ).rejects.toMatchObject({ cause: { constraint: "slack_breakout_intents_active_owner_uidx" } });
    const secondUserId = ulid();
    await db
      .insert(users)
      .values({ id: secondUserId, name: "distinct-owner", email: `${secondUserId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.scaffold.accountId,
      userId: secondUserId,
      role: "member",
      createdAt: new Date(),
    });
    await seedExternalIdentity(db, f.scaffold, {
      externalUserId: "UCORESECOND",
      workspaceId: SLACK_CORE.workspaceId,
      userId: secondUserId,
    });
    f.client.setUser({ id: "UCORESECOND", team_id: SLACK_CORE.workspaceId });
    vi.spyOn(f.client, "conversationsMembers").mockResolvedValue({
      members: [SLACK_CORE.humanUserId, "UCORESECOND", SLACK_CORE.botUserId],
      nextCursor: null,
    });
    const other = await coreOffer(f, "An independent owner's offer", "UCORESECOND");
    expect(other.ownerUserId).toBe(secondUserId);
    expect((await sideRow(second.id)).status).toBe("active");
  });

  it("refuses the closed predecessor and answers only in the active successor", async () => {
    const f = await coreFixture();
    const closed = await coreOffer(f, "open then supersede me");
    const active = await coreOffer(f, "continue in a new private thread");
    const before = f.client.callsTo("chat.postMessage").length;
    const refused = await f.call("post_to_channel", {
      channel: closed.id,
      text: "must not reach the old thread",
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("status: closed");
    expect(
      (
        await f.call("post_to_channel", {
          channel: active.id,
          text: "answered in the current thread",
        })
      ).isError,
    ).not.toBe(true);
    await f.drain();
    const posts = f.client.callsTo("chat.postMessage").slice(before);
    expect(JSON.stringify(posts)).not.toContain("must not reach the old thread");
    expect(
      posts.some(
        (call) =>
          isJsonObject(call.args) &&
          call.args.channel === jsonStringField(closed.coordinates, "channel") &&
          call.args.thread_ts === jsonStringField(closed.coordinates, "thread_ts"),
      ),
    ).toBe(false);
    expect(
      posts.find((call) => JSON.stringify(call.args).includes("answered in the current thread"))
        ?.args,
    ).toMatchObject({
      channel: jsonStringField(active.coordinates, "channel"),
      thread_ts: jsonStringField(active.coordinates, "thread_ts"),
    });
  });

  it("sets progress only on a private side with a lowercase phrase and refuses the main channel", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "status acceptance");
    await working(f);
    expect(side).toMatchObject({ kind: "dm", privacy: "private", status: "active" });
    expect(side.ownerUserId).toBeTruthy();
    expect(
      (await f.call("set_progress", { status: "is reviewing", to: side.id })).isError,
    ).not.toBe(true);
    const composer = required((await sideRow(side.id)).statusSnapshot?.composer);
    expect(composer).toMatchObject({ text: "is reviewing" });
    expect(new Date(composer.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(composer.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 120_000);
    expect(composer.revision).toBeGreaterThan(0);
    expect((await f.call("set_progress", { status: "Reviewing", to: side.id })).isError).toBe(true);
    expect(
      (await f.call("set_progress", { status: "is reviewing", to: f.channel.id })).isError,
    ).toBe(true);
  });

  it("clears tracked progress when the agent replies", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "clear status acceptance");
    await working(f);
    expect(side).toMatchObject({ kind: "dm", privacy: "private", status: "active" });
    expect(side.ownerUserId).toBeTruthy();
    expect((await f.call("set_progress", { status: "is working", to: side.id })).isError).not.toBe(
      true,
    );
    await db.transaction((tx) => refreshChannelStatusSnapshots(tx, f.task.id));
    await f.drain();
    const key = `${jsonStringField(side.coordinates, "channel")}:${jsonStringField(side.coordinates, "thread_ts")}`;
    expect(f.client.composerStatuses.get(key)).toBe("is working");
    expect((await f.call("post_to_channel", { channel: side.id, text: "done" })).isError).not.toBe(
      true,
    );
    await f.drain();
    expect((await sideRow(side.id)).statusSnapshot?.composer).toBeNull();
    expect(f.client.composerStatuses.get(key)).toBe("");
  });

  it("notification disable clears composer-only breakout progress through durable refresh", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "composer-only policy acceptance");
    await working(f);
    expect(side).toMatchObject({ kind: "dm", side: true, result: false, privacy: "private" });
    expect(
      (await f.call("set_progress", { status: "is investigating", to: side.id })).isError,
    ).not.toBe(true);
    await f.drain();
    const key = `${jsonStringField(side.coordinates, "channel")}:${jsonStringField(side.coordinates, "thread_ts")}`;
    expect(f.client.composerStatuses.get(key)).toBe("is investigating");
    expect((await sideRow(side.id)).statusSnapshot?.targets).toEqual([]);
    const postsBefore = f.client.callsTo("chat.postMessage").length;
    const statusCallsBefore = f.client.callsTo("assistant.threads.setStatus").length;
    const before = await sideRow(side.id);
    const binding = required(
      (
        await db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, required(f.binding.bindingId)))
      )[0],
    );
    const { updateSlackBindingPolicy } =
      await import("@/server/integrations/slack/provider-storage");
    expect(
      await updateSlackBindingPolicy(
        db,
        {
          accountIntegrationId: f.installation.id,
          accountId: f.scaffold.accountId,
          lifecycleRevision: f.installation.lifecycleRevision,
          accessRevision: f.installation.accessRevision,
          bindingId: binding.id,
          bindingRevision: binding.bindingRevision,
          projectId: f.task.projectId,
        },
        { taskNotificationsEnabled: false },
      ),
    ).toMatchObject({ changed: true });
    expect(
      await db
        .select()
        .from(integrationStatusRefreshes)
        .where(eq(integrationStatusRefreshes.taskId, f.task.id)),
    ).toHaveLength(1);
    const { materializeChannelStatusRefresh } =
      await import("@/server/integrations/outbound/status-refresh");
    await materializeChannelStatusRefresh(db, f.task.id);
    const refreshed = await sideRow(side.id);
    expect(refreshed.lifecycleSeq).toBeGreaterThan(before.lifecycleSeq);
    expect(refreshed.statusSnapshot).toMatchObject({ targets: [], messageText: null });
    expect(
      await db
        .select()
        .from(integrationStatusRefreshes)
        .where(eq(integrationStatusRefreshes.taskId, f.task.id)),
    ).toEqual([]);
    await f.drain();
    expect(f.client.composerStatuses.get(key)).toBe("");
    expect(
      f.client
        .callsTo("assistant.threads.setStatus")
        .slice(statusCallsBefore)
        .map((call) => call.args),
    ).toContainEqual(
      expect.objectContaining({
        channel_id: jsonStringField(side.coordinates, "channel"),
        thread_ts: jsonStringField(side.coordinates, "thread_ts"),
        status: "",
      }),
    );
    expect(f.client.callsTo("chat.postMessage")).toHaveLength(postsBefore);
  });

  it("does not resolve a main-thread-only participant mention inside a breakout", async () => {
    const f = await coreFixture();
    const side = await coreOffer(f, "mention containment acceptance");
    const samId = ulid();
    await db.insert(users).values({ id: samId, name: "sam", email: `${samId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: f.scaffold.accountId,
      userId: samId,
      role: "member",
      createdAt: new Date(),
    });
    await seedExternalIdentity(db, f.scaffold, {
      externalUserId: "U08SAMMAIN1",
      workspaceId: SLACK_CORE.workspaceId,
      userId: samId,
    });
    f.client.setUser({ id: "U08SAMMAIN1", name: "sam", team_id: SLACK_CORE.workspaceId });
    vi.spyOn(f.client, "conversationsRepliesMessage").mockResolvedValueOnce({
      ts: "1800000002.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: "main only",
      user: "U08SAMMAIN1",
    });
    await f.receive({
      type: "message",
      channel_type: "channel",
      channel: SLACK_CORE.channelId,
      user: "U08SAMMAIN1",
      ts: "1800000002.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: "main only",
    });
    await f.inboxPass();
    expect(
      (await f.call("post_to_channel", { channel: side.id, text: "ping @sam" })).isError,
    ).not.toBe(true);
    await f.drain();
    expect(
      f.client
        .callsTo("chat.postMessage")
        .find((call) => JSON.stringify(call.args).includes("ping @sam"))?.args,
    ).toMatchObject({ text: "ping @sam" });
  });
});
