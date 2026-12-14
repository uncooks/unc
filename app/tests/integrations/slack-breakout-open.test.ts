import { listLoopOperations } from "../helpers/db";
import { enqueueLifecycleOutboxOp, enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { SlackApiError } from "@/server/integrations/slack/client";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { drainTaskInputMailbox } from "@/server/integrations/routing/mailbox";
import * as admission from "@/server/integrations/routing/admission";
import { jsonStringField } from "@/lib/json-value";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  events,
  pendingAgentInputs,
  externalIdentities,
  integrationOutbox,
  members,
  slackBreakoutIntents,
  taskChannels,
  tasks,
  taskSubscriptions,
  users,
} from "@/server/db/schema";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  createSlackCoreMcpRawCaller,
  requireFixtureValue as required,
  createSlackCoreOffers,
  SLACK_CORE,
} from "../helpers/slack-core";
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  setSlackRoutingClientFactory();
  vi.restoreAllMocks();
});
async function setup() {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const f = await createSlackCoreOffers(db);
  return { ...f, db };
}
async function intents(f: Awaited<ReturnType<typeof setup>>) {
  return f.db.select().from(slackBreakoutIntents).where(eq(slackBreakoutIntents.taskId, f.task.id));
}
async function dmOriginFixture() {
  const f = await setup();
  const offer = await f.offer("breakout");
  await f.deliver(f.press(offer, "breakout.open"));
  await f.drain();
  const intent = required((await intents(f))[0]);
  const previous = required(
    (
      await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, required(intent.channelId)))
    )[0],
  );
  expect(f.channel).toMatchObject({ privacy: "public", result: true });
  const originId = crypto.randomUUID();
  const logicalKey = `dm-origin:${originId}`;
  await f.db.insert(taskChannels).values({
    ...previous,
    id: originId,
    logicalKey,
    side: false,
    recipientAgentId: null,
    result: true,
    coordinates: {
      installationId: f.installation.id,
      channel: "DPRIVATEORIGIN",
      ownerProviderUserId: SLACK_CORE.humanUserId,
      thread_ts: "1800000100.000001",
    },
  });
  await f.db
    .update(tasks)
    .set({
      integrationOriginChannelKey: logicalKey,
      automaticResultChannelKey: logicalKey,
    })
    .where(eq(tasks.id, f.task.id));
  return { ...f, previous };
}

describe("core Continue in DM", () => {
  it("read_channel and list_participants pass through real runtime MCP tools/call", async () => {
    const f = await setup();
    const call = await createSlackCoreMcpRawCaller({
      projectId: f.scaffold.projectId,
      taskNumber: f.task.number,
      wireName: f.agent.wireName,
      executionGeneration: f.agent.executionGeneration,
    });
    const listed = await call("list_channels", {});
    expect(listed.isError).not.toBe(true);
    for (const name of ["read_channel", "list_participants"]) {
      const result = await call(name, { channel: f.channel.id });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      const foreign = await call(name, { channel: crypto.randomUUID() });
      expect(foreign.isError).toBe(true);
      expect(JSON.stringify(foreign)).not.toContain("unclassified");
    }
  });

  it("points a failed private-thread open to task chat", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    vi.spyOn(f.client, "conversationsOpen").mockRejectedValue(new Error("provider failure"));
    await f.deliver(f.press(offer, "breakout.open"));
    await f.drain();
    expect(f.client.callsTo("chat.postEphemeral").at(-1)?.args).toMatchObject({
      text: "Your DM thread could not be opened. Press Continue in DM again, or ask an admin to retry it from task chat.",
    });
  });
  it("checkpoints DM open, attaches an owned side channel, confirms one persona root and continuation; replays the same offer", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    expect(f.client.callsTo("conversations.open")).toHaveLength(0);
    expect(await intents(f)).toMatchObject([{ state: "pending", ownerUserId: f.scaffold.userId }]);
    await f.drain();
    const [intent] = await intents(f);
    expect(intent).toMatchObject({ state: "attached", dmChannelId: `D-${SLACK_CORE.humanUserId}` });
    const [channel] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, required(required(intent).channelId)));
    expect(channel).toMatchObject({
      side: true,
      privacy: "private",
      ownerUserId: f.scaffold.userId,
      status: "active",
      result: false,
    });
    expect(required(channel).coordinates.thread_ts).toEqual(expect.any(String));
    expect(
      await f.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.channelId, required(channel).id)),
    ).toMatchObject([{ purpose: "continuation" }]);
    const roots = await f.db
      .select()
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.channelId, required(channel).id),
          eq(integrationOutbox.op, "create_root"),
        ),
      );
    expect(roots).toMatchObject([
      { status: "sent", actor: { kind: "agent", agentId: f.agent.id } },
    ]);
    await f.deliver(f.press(offer, "breakout.open"));
    await f.drain();
    expect(await intents(f)).toHaveLength(1);
    expect(f.client.callsTo("conversations.open")).toHaveLength(1);
  });
  it("two owners and two offers supersede only the pressing owner's previous thread", async () => {
    const f = await setup();
    const other = ulid();
    await f.db
      .insert(users)
      .values({ id: other, name: "Other owner", email: `${other}@test.local` });
    await f.db.insert(members).values({
      id: ulid(),
      organizationId: f.scaffold.accountId,
      userId: other,
      role: "member",
      createdAt: new Date(),
    });
    await f.db.insert(externalIdentities).values({
      id: ulid(),
      provenance: "admin_mapping",
      accountId: f.scaffold.accountId,
      provider: "slack",
      externalWorkspaceId: SLACK_CORE.workspaceId,
      externalUserId: "UOTHER",
      userId: other,
    });
    // The provider evidence must include this human as a current source member.
    const original = f.client.usersInfo.bind(f.client);
    const usersInfo = vi.spyOn(f.client, "usersInfo");
    usersInfo.mockImplementation(async (id, ...args) =>
      id === "UOTHER" ? { id, team_id: SLACK_CORE.workspaceId } : original(id, ...args),
    );
    const membersRead = vi.spyOn(f.client, "conversationsMembers");
    membersRead.mockResolvedValue({
      members: [SLACK_CORE.humanUserId, "UOTHER", SLACK_CORE.botUserId],
      nextCursor: null,
    });
    const first = await f.offer("breakout");
    await f.deliver(f.press(first, "breakout.open"));
    await f.deliver(f.press(first, "breakout.open", undefined, "UOTHER"));
    await f.drain();
    const second = await f.offer("breakout");
    await f.deliver(f.press(second, "breakout.open"));
    await f.drain();
    const rows = await intents(f);
    expect(
      rows
        .filter((r) => r.ownerUserId === f.scaffold.userId)
        .map((r) => r.state)
        .sort(),
    ).toEqual(["attached", "superseded"]);
    expect(rows.find((r) => r.ownerUserId === other)?.state).toBe("attached");
  });
  it("keeps one terminal supersession pointer through attach replay and waits for the confirmed successor root", async () => {
    const f = await setup();
    const first = await f.offer("breakout");
    await f.deliver(f.press(first, "breakout.open"));
    await f.drain();
    const old = required((await intents(f))[0]);
    const second = await f.offer("breakout");
    await f.deliver(f.press(second, "breakout.open"));
    const original = admission.admitAndProcessNow;
    let crash = true;
    vi.spyOn(admission, "admitAndProcessNow").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (
        crash &&
        args[0].capabilityTarget?.kind === "breakout.attach" &&
        result.decision === "action"
      ) {
        crash = false;
        throw new Error("process loss after committed attachment");
      }
      return result;
    });
    await f.outboxPass();
    await f.reconcilePass();
    const readNotices = () =>
      f.db
        .select()
        .from(integrationOutbox)
        .where(
          and(eq(integrationOutbox.taskId, f.task.id), eq(integrationOutbox.op, "closure_notice")),
        );
    expect(await readNotices()).toHaveLength(1);
    const notice = required((await readNotices())[0]);
    expect(notice).toMatchObject({
      channelId: old.channelId,
      status: "pending",
      laneRole: "terminal",
    });
    const successor = required((await intents(f)).find((row) => row.state === "attached"));
    const root = required(
      (
        await f.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, required(notice.dependsOnOpId)))
      )[0],
    );
    expect(root).toMatchObject({
      channelId: successor.channelId,
      op: "create_root",
      status: "pending",
    });
    const job = createIntegrationOutboxDispatchJob(f.db);
    const claims = await job.claim(f.db, { limit: 32 });
    await job.run(required(claims.find((row) => row.id === notice.id)));
    expect(
      f.client
        .callsTo("chat.postMessage")
        .some((call) => JSON.stringify(call.args).includes("Continued in a new thread")),
    ).toBe(false);
    await job.run(required(claims.find((row) => row.id === root.id)));
    await f.db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, notice.id));
    await f.drain();
    await f.deliver(f.press(second, "breakout.open"));
    expect(await readNotices()).toHaveLength(1);
    expect((await readNotices())[0]?.status).toBe("sent");
    const [oldChannel] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, required(old.channelId)));
    const [successorRoot] = await f.db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, root.id));
    const pointer = f.client
      .callsTo("chat.postMessage")
      .find((call) => JSON.stringify(call.args).includes("Continued in a new thread"));
    expect(pointer?.args).toMatchObject({
      channel: jsonStringField(required(oldChannel).coordinates, "channel"),
      thread_ts: jsonStringField(required(oldChannel).coordinates, "thread_ts"),
    });
    expect(JSON.stringify(pointer?.args)).toContain(
      required(required(successorRoot).providerMessageId).replace(".", ""),
    );
    expect(f.client.callsTo("chat.getPermalink")).toHaveLength(1);
  });

  it.each(["owner", "privacy"] as const)(
    "sends a supersession pointer without a link when %s differs",
    async (audience) => {
      const f = await setup();
      const offer = await f.offer("breakout");
      await f.deliver(f.press(offer, "breakout.open"));
      await f.drain();
      const first = required((await intents(f))[0]);
      const other = ulid();
      await f.db
        .insert(users)
        .values({ id: other, name: "Other owner", email: `${other}@test.local` });
      await f.db.insert(members).values({
        id: ulid(),
        organizationId: f.scaffold.accountId,
        userId: other,
        role: "member",
        createdAt: new Date(),
      });
      await f.db.insert(externalIdentities).values({
        id: ulid(),
        provenance: "admin_mapping",
        accountId: f.scaffold.accountId,
        provider: "slack",
        externalWorkspaceId: SLACK_CORE.workspaceId,
        externalUserId: "UOTHER",
        userId: other,
      });
      f.client.setUser({ id: "UOTHER", team_id: SLACK_CORE.workspaceId });
      vi.spyOn(f.client, "conversationsMembers").mockResolvedValue({
        members: [SLACK_CORE.humanUserId, "UOTHER", SLACK_CORE.botUserId],
        nextCursor: null,
      });
      await f.deliver(f.press(offer, "breakout.open", undefined, "UOTHER"));
      await f.drain();
      const successor = required((await intents(f)).find((row) => row.ownerUserId === other));
      if (audience === "privacy")
        await f.db
          .update(taskChannels)
          .set({ ownerUserId: f.scaffold.userId, privacy: "public" })
          .where(eq(taskChannels.id, required(successor.channelId)));
      await f.db.transaction((tx) =>
        closeTaskChannel(
          tx,
          required(first.channelId),
          "breakout_superseded",
          required(successor.channelId),
        ),
      );
      await f.drain();
      const [notice] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.op, "closure_notice"));
      expect(notice?.payload).toMatchObject({ linkAllowed: false });
      expect(notice?.status).toBe("sent");
      const pointer = f.client
        .callsTo("chat.postMessage")
        .find((call) => JSON.stringify(call.args).includes("Continued in a new thread"));
      expect(pointer?.args).toMatchObject({ text: "Continued in a new thread." });
      expect(f.client.callsTo("chat.getPermalink")).toHaveLength(0);
    },
  );

  it("keeps a failed supersession pointer repairable without blocking the new private thread", async () => {
    const f = await setup();
    const first = await f.offer("breakout");
    await f.deliver(f.press(first, "breakout.open"));
    await f.drain();
    const second = await f.offer("breakout");
    const post = f.client.chatPostMessage.bind(f.client);
    vi.spyOn(f.client, "chatPostMessage").mockImplementation((opts, attempt) => {
      if (opts.text.includes("Continued in a new thread"))
        return Promise.reject(new SlackApiError("chat.postMessage", "channel_not_found"));
      return post(opts, attempt);
    });
    await f.deliver(f.press(second, "breakout.open"));
    await f.drain();
    const [notice] = await f.db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.op, "closure_notice"));
    expect(notice).toMatchObject({ status: "failed", lastErrorCode: "channel_not_found" });
    const active = required((await intents(f)).find((row) => row.state === "attached"));
    const [channel] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, required(active.channelId)));
    expect(channel?.status).toBe("active");
    const [user] = await f.db.select().from(users).where(eq(users.id, f.scaffold.userId));
    const now = new Date();
    const caller = integrationOutboxRouter.createCaller({
      db: f.db,
      session: {
        session: {
          id: "repair",
          userId: f.scaffold.userId,
          token: "repair",
          expiresAt: new Date(Date.now() + 60_000),
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: f.scaffold.accountId,
        },
        user: required(user),
      },
    });
    const failures = await listLoopOperations(f.db, caller, {
      taskId: f.task.id,
      failuresOnly: true,
    });
    expect(failures.find((row) => row.id === notice?.id)).toMatchObject({
      operationLabel: "Link to the continued private thread",
      channelLabel: "Slack DM",
      actions: { dismiss: true },
    });
  });

  it("delivers a DM-origin supersession pointer after successor-root confirmation", async () => {
    const f = await dmOriginFixture();
    const next = await f.offer("breakout");
    await f.deliver(f.press(next, "breakout.open"));
    await f.drain();
    const notice = required(
      (
        await f.db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, f.previous.id),
              eq(integrationOutbox.op, "closure_notice"),
            ),
          )
      )[0],
    );
    expect(notice).toMatchObject({ status: "sent", lastErrorCode: null });
    const root = required(
      (
        await f.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, required(notice.dependsOnOpId)))
      )[0],
    );
    expect(root).toMatchObject({ op: "create_root", status: "sent" });
    const pointer = f.client
      .callsTo("chat.postMessage")
      .find((call) => JSON.stringify(call.args).includes("Continued in a new thread"));
    expect(pointer?.args).toMatchObject({
      channel: jsonStringField(f.previous.coordinates, "channel"),
      thread_ts: jsonStringField(f.previous.coordinates, "thread_ts"),
    });
    expect(JSON.stringify(pointer?.args)).toContain(
      required(root.providerMessageId).replace(".", ""),
    );
    expect(f.client.callsTo("chat.getPermalink")).toHaveLength(1);
  });

  it("refuses an automatic public Result projection on the same DM-origin task", async () => {
    const f = await dmOriginFixture();
    expect(f.channel).toMatchObject({ privacy: "public", result: true });
    const text = "PRIVATE RESULT CONTENT";
    const projection = await f.db.transaction((tx) =>
      enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: f.task.id, channelId: f.channel.id },
        op: "result_card",
        laneRole: "terminal",
        payload: { op: "result_card", text, result: { status: "completed", summary: text } },
        actor: { kind: "system" },
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    await f.drain();
    const row = required(
      (
        await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, projection.id))
      )[0],
    );
    expect(row).toMatchObject({ status: "superseded", lastErrorCode: "retired_operation" });
    expect(
      f.client.callsTo("chat.postMessage").some((call) => JSON.stringify(call.args).includes(text)),
    ).toBe(false);
  });

  it("keeps an unconsented automatic public Result root retired at dispatch and repair", async () => {
    const f = await dmOriginFixture();
    const root = await f.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.task.id, channelId: f.channel.id },
        op: "create_root",
        rootGeneration: f.channel.rootGeneration + 1,
        payload: { op: "create_root", text: "PRIVATE ROOT RESULT", automaticResult: true },
        actor: { kind: "system" },
        idempotencyKey: crypto.randomUUID(),
      }),
    );
    await f.drain();
    const row = required(
      (await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, root.id)))[0],
    );
    expect(row).toMatchObject({ status: "superseded", lastErrorCode: "retired_operation" });
    const { retireOutboxOperation } =
      await import("@/server/integrations/outbound/retired-operations");
    expect(await retireOutboxOperation(f.db, row)).toMatchObject({
      status: "superseded",
      lastErrorCode: "retired_operation",
    });
    expect(
      f.client
        .callsTo("chat.postMessage")
        .some((call) => JSON.stringify(call.args).includes("PRIVATE ROOT RESULT")),
    ).toBe(false);
  });

  it("lost DM-open response retries the pair lookup without posting or attaching twice", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    const original = f.client.conversationsOpen.bind(f.client);
    let once = true;
    vi.spyOn(f.client, "conversationsOpen").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (once) {
        once = false;
        throw new Error("lost response after open");
      }
      return result;
    });
    await f.outboxPass();
    expect((await intents(f))[0]?.state).toBe("pending");
    await f.reconcilePass();
    await f.drain();
    expect((await intents(f))[0]?.state).toBe("attached");
    const [intent] = await intents(f);
    expect(
      await f.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.channelId, required(required(intent).channelId)),
            eq(integrationOutbox.op, "create_root"),
          ),
        ),
    ).toHaveLength(1);
  });
  it("a crash after attachment replays the server-only attach before confirming the opening op", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    const original = admission.admitAndProcessNow;
    let crash = true;
    vi.spyOn(admission, "admitAndProcessNow").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (
        crash &&
        args[0].capabilityTarget?.kind === "breakout.attach" &&
        result.decision === "action"
      ) {
        crash = false;
        throw new Error("process loss after committed attachment");
      }
      return result;
    });
    await f.outboxPass();
    const [intent] = await intents(f);
    expect(intent?.state).toBe("attached");
    await f.reconcilePass();
    await f.drain();
    expect(await intents(f)).toHaveLength(1);
    expect(
      await f.db
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.taskId, f.task.id), eq(taskChannels.side, true))),
    ).toHaveLength(1);
  });
  it("remapping the owner before attach fails closed and external breakout.attach is refused", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    const [intent] = await intents(f);
    await f.deliver(
      f.press(
        { id: required(intent).id, generation: required(intent).generation },
        "breakout.attach",
      ),
    );
    expect((await intents(f))[0]?.state).toBe("pending");
    const original = f.client.conversationsOpen.bind(f.client);
    vi.spyOn(f.client, "conversationsOpen").mockImplementation(async (...args) => {
      const opened = await original(...args);
      await f.db
        .delete(externalIdentities)
        .where(eq(externalIdentities.externalUserId, SLACK_CORE.humanUserId));
      return opened;
    });
    await f.drain();
    expect((await intents(f))[0]?.channelId).toBeNull();
    expect(f.client.callsTo("conversations.open")).toHaveLength(1);
  });
});

describe("generic side-channel recipients", () => {
  it("routes worker-offered and last-worker-posted replies, with explicit @role precedence and visible stopped-recipient fallback; main stays coordinator", async () => {
    const f = await setup();
    async function worker(wire: string) {
      const [row] = await f.db
        .insert(agents)
        .values({
          taskId: f.task.id,
          roleId: f.scaffold.workerRoleId,
          wireName: wire,
          state: "idle",
          runtimeId: f.runtimeId,
          worktreePath: `/test/${wire}`,
          branchName: wire,
          agentConfig: { type: "claude", model: "sonnet" },
        })
        .returning();
      return required(row);
    }
    const first = await worker("worker_first"),
      second = await worker("worker_second");
    const offer = await f.offer(
      "breakout",
      f.channel.id,
      "Continue with the worker",
      undefined,
      first.id,
    );
    await f.deliver(f.press(offer, "breakout.open"));
    await f.drain();
    const [intent] = await intents(f);
    const [side] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, required(required(intent).channelId)));
    const channel = required(side);
    expect(channel.recipientAgentId).toBe(first.id);
    let sequence = 1;
    async function reply(body: string, main = false) {
      const text = `recipient-case-${sequence++}: ${body}`;
      const ts = `1900000000.${String(sequence).padStart(6, "0")}`;
      const thread = main
        ? SLACK_CORE.rootTs
        : (jsonStringField(channel.coordinates, "thread_ts") ?? "");
      // Model the provider's authenticated message fetch independently of signed ingress.
      vi.spyOn(f.client, "conversationsRepliesMessage").mockResolvedValueOnce({
        ts,
        thread_ts: thread,
        text,
        user: SLACK_CORE.humanUserId,
      });
      await f.receive({
        type: "message",
        channel: main
          ? SLACK_CORE.channelId
          : (jsonStringField(channel.coordinates, "channel") ?? ""),
        user: SLACK_CORE.humanUserId,
        channel_type: main ? "channel" : "im",
        ts,
        thread_ts: thread,
        text,
      });
      await f.inboxPass();
      await drainTaskInputMailbox(f.task.id, f.db);
      const rows = await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.task.id));
      return required(rows.find((row) => row.payload.includes(text)));
    }
    expect((await reply("unaddressed")).targetAgentId).toBe(first.id);
    await expect(
      f.offer("summary", channel.id, "A newly requested summary", undefined, first.id),
    ).resolves.toMatchObject({ kind: "summary" });
    await expect(
      f.offer("summary", channel.id, "The same development again", undefined, first.id),
    ).rejects.toThrow("summary_new_development_required");
    const call = await createSlackCoreMcpRawCaller({
      projectId: f.task.projectId,
      taskNumber: f.task.number,
      wireName: second.wireName,
      executionGeneration: 0,
      role: "worker",
    });
    const post = await call("post_to_channel", {
      channel: channel.id,
      text: "I am replying here now.",
    });
    expect(post.isError, JSON.stringify(post)).not.toBe(true);
    expect((await reply("next unaddressed")).targetAgentId).toBe(second.id);
    expect((await reply("@coordinator explicit role")).targetAgentId).toBe(f.agent.id);
    await f.db
      .update(agents)
      .set({ intentionalStopAt: new Date() })
      .where(eq(agents.id, second.id));
    expect((await reply("stopped fallback")).targetAgentId).toBe(f.agent.id);
    expect(
      (await f.db.select().from(events).where(eq(events.channelId, channel.id))).some((event) =>
        event.dedupeKey?.startsWith("channel-recipient-fallback:"),
      ),
    ).toBe(true);
    expect((await reply("ordinary main reply", true)).targetAgentId).toBe(f.agent.id);
  });
});

describe("breakout root recovery and closure", () => {
  it("reconciles a lost marker-root response without reposting, then revokes only that private channel", async () => {
    const f = await setup();
    const offer = await f.offer("breakout");
    await f.deliver(f.press(offer, "breakout.open"));
    const original = f.client.chatPostMessage.bind(f.client);
    let lost = false;
    vi.spyOn(f.client, "chatPostMessage").mockImplementation(async (...args) => {
      const posted = await original(...args);
      if (!lost && args[0].channel.startsWith("D")) {
        lost = true;
        throw new Error("lost root response");
      }
      return posted;
    });
    await f.drain();
    const [intent] = await intents(f);
    const channelId = required(required(intent).channelId);
    let [channel] = await f.db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
    expect(channel?.status).toBe("pending");
    await f.reconcilePass();
    await f.drain();
    [channel] = await f.db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
    expect(channel?.status).toBe("active");
    expect(
      f.client
        .callsTo("chat.postMessage")
        .filter(
          (call) =>
            call.args &&
            typeof call.args === "object" &&
            !Array.isArray(call.args) &&
            call.args.channel === jsonStringField(required(channel).coordinates, "channel"),
        ),
    ).toHaveLength(1);
    await f.deliver(
      f.press(required(intent), "breakout.revoke", {
        channel: jsonStringField(required(channel).coordinates, "channel") ?? "",
        thread: jsonStringField(required(channel).coordinates, "thread_ts") ?? "",
      }),
    );
    expect(
      (await f.db.select().from(taskChannels).where(eq(taskChannels.id, channelId)))[0]?.status,
    ).toBe("closed");
    expect(
      (await f.db.select().from(taskChannels).where(eq(taskChannels.id, f.channel.id)))[0]?.status,
    ).toBe("active");
  });
});
