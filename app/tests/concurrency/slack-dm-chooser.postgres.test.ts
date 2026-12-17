import { readFileSync } from "node:fs";
import { preserveDecisionSurvivors } from "@/server/integrations/routing/project-deletion";
import * as connection from "@/server/runtime/connection";
import * as delivery from "@/server/engine/delivery";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import {
  checkedSpyOn,
  acceptCommandWithAck,
  wireEnvelopeOf,
} from "../helpers/runtime-command-mocks";
import { randomUUID } from "node:crypto";
import { formatTaskRef } from "@/lib/unc-ref";
import { scaffoldTask } from "../helpers/fixtures";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import {
  members,
  users,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  pendingAgentInputs,
  slackDmChooserChoices,
  slackDmChooserProjections,
  taskAttachments,
  taskChannels,
  taskInputMailbox,
  taskSubscriptions,
  tasks,
  taskStates,
  runtimes,
  agents,
  events,
} from "@/server/db/schema";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import {
  createDecisionGroupJob,
  processDecisionGroup,
} from "@/server/integrations/routing/decision-groups";
import { lockDecisionGroup } from "@/server/integrations/routing/decision-lock";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import { handleSlackInteractivityRequest } from "@/server/integrations/slack/ingress";
import { parseSlackCapabilityValue } from "@/server/integrations/slack/press-normalize";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { armTaskInputMailbox, drainTaskInputMailbox } from "@/server/integrations/routing/mailbox";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import {
  instrumentPostgresPool,
  createPostgresTestEnv,
  describePostgres,
  barrier,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import { flushBackgroundWork } from "@/server/engine/background";
import { installTriggerGate, deadlockCount } from "../helpers/postgres-lock-probes";
import {
  createSlackCoreHarness,
  runSlackCoreJobPass,
  signedSlackInteractivityRequest,
  SLACK_CORE,
} from "../helpers/slack-core";
import { seedExternalIdentity } from "../helpers/slack";
import { SlackApiError } from "@/server/integrations/slack/client";
import { getIntegrationProvider } from "@/server/integrations/routing/registry";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { OutboxError } from "@/server/integrations/outbound/errors";

// Keep accelerators out of the assertions: every drain/dispatch is explicitly scheduled.
vi.mock("@/server/engine/delivery", { spy: true });
const runtimeInputs: string[] = [];
let loseInitialAssignmentAck = false;
vi.mock("@/server/runtime/connection", { spy: true });

beforeEach(() => {
  vi.mocked(delivery.ensurePendingInputsDrainableForTask).mockResolvedValue(undefined);
  checkedSpyOn(connection, "sendCommandWithAck").mockImplementation(async (...args) => {
    const result = await acceptCommandWithAck(...args);
    const message = wireEnvelopeOf(args);
    if (message.command.type === "SendInput") {
      runtimeInputs.push(JSON.stringify(message.command));
      if (loseInitialAssignmentAck && message.command.text.includes("get your assignment"))
        throw new CommandAckTimeoutError({
          runtimeId: args[0],
          commandId: message.commandId,
          commandType: "SendInput",
          dispatchedAt: new Date(),
          timeoutMs: 30_000,
        });
    }
    return result;
  });
});

describePostgres("core DM decision protocol", () => {
  let env: PostgresTestEnv,
    seed: PostgresSession,
    left: PostgresSession,
    right: PostgresSession,
    keeper: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "core-dm-chooser", schema: { kind: "app" } });
    seed = await env.session("dm-seed");
    left = await env.session("dm-left");
    right = await env.session("dm-right");
    keeper = await env.session("dm-keeper");
  });
  afterAll(async () => {
    await env.destroy();
  });
  async function fixture(mapped = true, options: { preStart?: boolean } = {}) {
    const channel = `D${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const otherChannel = `${channel}B`;
    const messages: Record<string, JsonObject[]> = {};
    let rejectRefresh = false;
    const f = await createSlackCoreHarness(seed.db, {
      mapped,
      fake: {
        onUpdate(args) {
          if (rejectRefresh && isJsonObject(args) && args.channel === channel) {
            rejectRefresh = false;
            return Promise.reject(new SlackApiError("chat.update", "invalid_blocks"));
          }
          return Promise.resolve();
        },
        replies: messages,
        members: {
          [channel]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
          [otherChannel]: [SLACK_CORE.botUserId, "UOTHER"],
        },
        users: {
          UOTHER: {
            id: "UOTHER",
            team_id: SLACK_CORE.workspaceId,
            profile: { real_name: "Other member" },
          },
        },
      },
    });
    await f.publishSeed("dm", { afterClose: { mode: "reopen", ttlDays: 1 } });
    const loop = await f.seedLoop("dm");
    await f.loops.setEnabled({ loopId: loop.id, enabled: true });
    // Disconnect execution before ingress; a spawn-send gate alone does not hold first start.
    if (options.preStart) {
      const session = connection.authorityForRuntime(f.runtimeId);
      if (!session) throw new Error("missing execution runtime session");
      connection.markRuntimeUnready(f.runtimeId, session.connectionId, session.activeConnectionSeq);
      await seed.db
        .update(runtimes)
        .set({
          status: "disconnected",
          activeConnectionId: null,
          activeConnectionSeq: null,
          connectionLeaseAt: null,
        })
        .where(eq(runtimes.id, f.runtimeId));
      expect(connection.localReadySessions().some((ready) => ready.runtimeId === f.runtimeId)).toBe(
        false,
      );
    }
    let n = 0;
    async function admit(
      text: string,
      mutation?: { subject: JsonObject; remove: boolean },
      source?: { channelId: string; providerUserId: string },
    ) {
      const ts = `1800000${String(++n).padStart(3, "0")}.000100`;
      const message: JsonObject = {
        type: "message",
        channel: source?.channelId ?? channel,
        channel_type: "im",
        user: source?.providerUserId ?? SLACK_CORE.humanUserId,
        ts,
        text,
      };
      messages[`${source?.channelId ?? channel}:${ts}`] = [message];
      const event: JsonObject = mutation
        ? {
            type: "message",
            subtype: mutation.remove ? "message_deleted" : "message_changed",
            channel,
            channel_type: "im",
            event_ts: ts,
            ...(mutation.remove
              ? {
                  deleted_ts: jsonStringField(mutation.subject, "ts") ?? "",
                  previous_message: mutation.subject,
                }
              : {
                  message: {
                    ...mutation.subject,
                    text,
                    edited: { user: SLACK_CORE.humanUserId, ts },
                  },
                  previous_message: mutation.subject,
                }),
          }
        : message;
      const eventId = `EV${randomUUID()}`;
      expect((await f.receive(event, eventId)).status).toBe(200);
      const [row] = await seed.db
        .select({ delivery: integrationInboxDeliveries })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInbox.connectionKey, f.installation.id),
            eq(integrationInbox.occurrenceId, eventId),
          ),
        );
      if (!row) throw new Error("missing admitted DM");
      return { id: row.delivery.id, message };
    }
    async function send(text: string, source?: { channelId: string; providerUserId: string }) {
      const item = await admit(text, undefined, source);
      await processIntegrationDelivery(left.db, item.id);
      return item;
    }
    async function expireBurst() {
      await seed.db
        .update(taskSubscriptions)
        .set({ hardExpiresAt: new Date(0), expiresAt: new Date(0) })
        .where(
          and(
            eq(taskSubscriptions.triggerConnectionKey, f.installation.id),
            eq(taskSubscriptions.keyScope, "decision-group"),
          ),
        );
    }
    async function root() {
      const [row] = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(
          and(
            eq(integrationInboxDeliveries.accountId, f.scaffold.accountId),
            eq(integrationInboxDeliveries.decisionReserved, true),
          ),
        );
      if (!row?.decisionKey) throw new Error("missing reserved group");
      return row;
    }
    async function token(kind: "new" | "existing", rootId?: string) {
      await f.outboxPass();
      const [projection] = await seed.db
        .select()
        .from(slackDmChooserProjections)
        .where(
          and(
            eq(slackDmChooserProjections.installationId, f.installation.id),
            rootId ? eq(slackDmChooserProjections.rootDeliveryId, rootId) : undefined,
            sql`${slackDmChooserProjections.createOpId} IS NOT NULL`,
          ),
        );
      if (!projection) throw new Error("missing chooser projection");
      const choices = await seed.db
        .select()
        .from(slackDmChooserChoices)
        .where(eq(slackDmChooserChoices.projectionId, projection.id));
      const choice = choices.find((row) => row.outcome.kind === kind);
      if (!choice) throw new Error("missing choice");
      const value = (JSON.stringify(f.client.calls).match(/unc\.dm\.v1\.[^"\\]+/g) ?? []).find(
        (value) => parseSlackCapabilityValue(value)?.targetId === choice.id,
      );
      if (!value) throw new Error("missing signed control");
      return value;
    }
    async function press(db: PostgresSession["db"], value: string, nonce = randomUUID()) {
      const payload = {
        type: "block_actions",
        team: { id: SLACK_CORE.workspaceId },
        api_app_id: SLACK_CORE.appId,
        user: { id: SLACK_CORE.humanUserId },
        channel: { id: channel },
        trigger_id: nonce,
        message: { ts: "1800000500.1" },
        actions: [{ action_id: "unc_capability:dm.choose", action_ts: nonce, value }],
      };
      const response = await handleSlackInteractivityRequest(
        signedSlackInteractivityRequest(payload),
        f.installation.id,
        {
          db,
          after: () => {
            /* The durable job, not an accelerator, drives activation. */
          },
          pressClientFactory: () => f.client,
          pressBudgetMs: 20_000,
        },
      );
      expect(response.status).toBe(200);
    }
    async function assertPreStart(taskId: string) {
      if (options.preStart) {
        const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, taskId));
        const [state] = await seed.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, taskId));
        expect(task?.runtimeId).toBe(f.runtimeId);
        expect(task?.autoStartRequestedAt).toBeInstanceOf(Date);
        expect(state).toMatchObject({ phase: "setup", cycle: 1 });
        expect(await seed.db.select().from(agents).where(eq(agents.taskId, taskId))).toHaveLength(
          0,
        );
        expect(
          await seed.db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, taskId), sql`${events.dedupeKey} LIKE 'task-first-start:%'`),
            ),
        ).toHaveLength(0);
        expect(
          await seed.db
            .select()
            .from(taskInputMailbox)
            .where(and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt))),
        ).not.toHaveLength(0);
      }
    }
    async function startTask(taskId: string, reportSpawned = true) {
      await assertPreStart(taskId);
      return f.startTask(taskId, undefined, { reportSpawned });
    }
    return {
      ...f,
      assertPreStart,
      resumeTask: (id: string) => f.startTask(id, undefined, { reportSpawned: true }),
      startTask,
      channel,
      otherChannel,
      messages,
      rejectNextRefresh() {
        rejectRefresh = true;
      },
      admit,
      send,
      expireBurst,
      root,
      token,
      press,
    };
  }
  async function activeInputs(taskId: string) {
    const mailbox = await seed.db
      .select({
        deliveryId: taskInputMailbox.deliveryId,
        payload: taskInputMailbox.payload,
        taskId: taskInputMailbox.taskId,
        sequence: integrationInboxDeliveries.decisionSequence,
      })
      .from(taskInputMailbox)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.id, taskInputMailbox.deliveryId),
      )
      .where(and(eq(taskInputMailbox.taskId, taskId), isNull(taskInputMailbox.drainedAt)));
    const pending = await seed.db
      .select({
        deliveryId: pendingAgentInputs.integrationDeliveryId,
        payload: pendingAgentInputs.payload,
        taskId: pendingAgentInputs.taskId,
        sequence: integrationInboxDeliveries.decisionSequence,
      })
      .from(pendingAgentInputs)
      .innerJoin(
        integrationInboxDeliveries,
        eq(integrationInboxDeliveries.id, pendingAgentInputs.integrationDeliveryId),
      )
      .where(eq(pendingAgentInputs.taskId, taskId));
    const inputs = [...mailbox, ...pending].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
    expect(new Set(inputs.map((input) => input.deliveryId)).size).toBe(inputs.length);
    return inputs;
  }
  function requiredId(value: { id: string } | null | undefined): string {
    if (!value) throw new Error("missing fixture row");
    return value.id;
  }
  function requiredKey(value: { decisionKey: string | null }): string {
    if (!value.decisionKey) throw new Error("missing group key");
    return value.decisionKey;
  }
  async function makeDue(id: string) {
    await seed.db
      .update(integrationInboxDeliveries)
      .set({ retryNotBefore: null, dueAt: new Date(0) })
      .where(eq(integrationInboxDeliveries.id, id));
  }
  async function row(id: string) {
    const [value] = await seed.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, id));
    if (!value) throw new Error("missing delivery");
    return value;
  }
  async function readyGroup(f: Awaited<ReturnType<typeof fixture>>) {
    await f.send("Original existing conversation");
    await f.expireBurst();
    const first = await f.send("First staged member");
    const second = await f.send("Second staged member");
    return { first, second, root: await f.root() };
  }

  async function selectWithoutActivation(
    f: Awaited<ReturnType<typeof fixture>>,
    rootId: string,
    kind: "new" | "existing",
  ) {
    await seed.db
      .update(integrationInboxDeliveries)
      .set({ decisionClaimToken: randomUUID(), decisionClaimUntil: new Date(Date.now() + 60_000) })
      .where(eq(integrationInboxDeliveries.id, rootId));
    try {
      await f.press(left.db, await f.token(kind, rootId));
      expect((await row(rootId)).decisionState?.phase).toBe("selected");
    } finally {
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ decisionClaimToken: null, decisionClaimUntil: null })
        .where(eq(integrationInboxDeliveries.id, rootId));
    }
  }

  async function mapOther(f: Awaited<ReturnType<typeof fixture>>) {
    const userId = randomUUID();
    await seed.db
      .insert(users)
      .values({ id: userId, name: "Other member", email: `${userId}@test.local` });
    await seed.db.insert(members).values({
      id: randomUUID(),
      organizationId: f.scaffold.accountId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    await seedExternalIdentity(seed.db, f.scaffold, {
      externalUserId: "UOTHER",
      workspaceId: SLACK_CORE.workspaceId,
      userId,
    });
    return userId;
  }

  it("a constant DM dedupe key isolates mapped senders and delivers B without touching A", async () => {
    const f = await fixture();
    try {
      const otherUserId = await mapOther(f);
      await f.publishSeed("dm", { dedupeKeyTemplate: "shared-dm-key" });
      const first = await f.send("A's private request");
      const taskA = (await row(first.id)).taskId;
      if (!taskA) throw new Error("missing A task");
      await flushBackgroundWork();
      // A's own status sends record their reaction presentation on A's channel; settle them first.
      for (let n = 0; n < 4; n++) await f.outboxPass();
      const beforeInputsA = await activeInputs(taskA);
      const beforeA = await seed.db.select().from(tasks).where(eq(tasks.id, taskA));
      const beforeChannels = await seed.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, taskA))
        .orderBy(asc(taskChannels.id));
      const beforeMailbox = await seed.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, taskA))
        .orderBy(asc(taskInputMailbox.id));
      const otherSource = { channelId: f.otherChannel, providerUserId: "UOTHER" };
      const second = await f.send("B's independent private request", otherSource);
      for (let n = 0; n < 5; n++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10_000),
        });
      }
      const b = await row(second.id);
      expect(b).toMatchObject({
        status: "settled",
        decision: "created",
        decisionReserved: false,
        decisionRetryAttempts: 0,
      });
      expect(b.taskId).toBeTruthy();
      expect(b.taskId).not.toBe(taskA);
      expect(b.decisionState?.holder).toBeUndefined();
      const [taskB] = await seed.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, b.taskId ?? ""));
      expect(taskB?.content).toContain("B's independent private request");
      const [channelB] = await seed.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, b.taskId ?? ""));
      expect(channelB).toMatchObject({
        privacy: "private",
        ownerUserId: otherUserId,
        coordinates: { channel: f.otherChannel },
      });
      const later = await f.send("B's ordered follow-up", otherSource);
      for (let n = 0; n < 4; n++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10_000),
        });
      }
      expect(await row(later.id)).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId: b.taskId,
        decisionRetryAttempts: 0,
      });
      const mailboxB = await activeInputs(b.taskId ?? "");
      expect(mailboxB.map((input) => input.deliveryId)).toEqual([later.id]);
      expect(await activeInputs(taskA)).toEqual(beforeInputsA);
      expect(await seed.db.select().from(tasks).where(eq(tasks.id, taskA))).toEqual(beforeA);
      expect(
        await seed.db
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.taskId, taskA))
          .orderBy(asc(taskChannels.id)),
      ).toEqual(beforeChannels);
      expect(
        await seed.db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, taskA))
          .orderBy(asc(taskInputMailbox.id)),
      ).toEqual(beforeMailbox);
      expect(await f.createdTasks()).toHaveLength(2);
    } finally {
      f.dispose();
    }
  });

  it.each(["owner", "source"] as const)(
    "a foreign resolved business-holder %s is refused before checkpoint or quote",
    async (foreign) => {
      const f = await fixture();
      try {
        const otherUserId = await mapOther(f);
        await f.publishSeed("dm", { dedupeKeyTemplate: "holder-authority" });
        const original = await f.send("Original business holder");
        const taskId = (await row(original.id)).taskId;
        if (!taskId) throw new Error("missing holder task");
        await f.expireBurst();
        const first = await f.send("Start new with a holder");
        await selectWithoutActivation(f, first.id, "new");
        const claims = await seed.db
          .select()
          .from(taskSubscriptions)
          .where(
            and(eq(taskSubscriptions.taskId, taskId), eq(taskSubscriptions.purpose, "dedupe")),
          );
        expect(claims[0]?.channelId).toBeNull();
        if (foreign === "owner")
          await seed.db
            .update(taskChannels)
            .set({ ownerUserId: otherUserId })
            .where(eq(taskChannels.taskId, taskId));
        else
          await seed.db
            .update(taskChannels)
            .set({
              coordinates: sql`jsonb_set(${taskChannels.coordinates}, '{ownerProviderUserId}', '"UOTHER"'::jsonb)`,
            })
            .where(eq(taskChannels.taskId, taskId));
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10_000),
        });
        const settled = await row(first.id);
        expect(settled).toMatchObject({
          status: "settled",
          decision: "refused",
          decisionReserved: false,
          decisionRetryAttempts: 0,
        });
        expect(settled.decisionState?.holder).toBeUndefined();
        expect(settled.decisionState?.phase).toBe("failed");
        const [projection] = await seed.db
          .select()
          .from(slackDmChooserProjections)
          .where(eq(slackDmChooserProjections.rootDeliveryId, first.id));
        expect(projection?.quoteCreateOpId).toBeNull();
        expect(
          await seed.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, taskId)),
        ).toHaveLength(0);
      } finally {
        f.dispose();
      }
    },
  );

  it("a real foreign quote destination settles permanently without a scheduler retry", async () => {
    const f = await fixture();
    try {
      await f.send("Existing private quote destination");
      await f.expireBurst();
      const first = await f.send("Held private input");
      await selectWithoutActivation(f, first.id, "existing");
      const outcome = (await row(first.id)).decisionState?.outcome;
      if (outcome?.kind !== "existing") throw new Error("missing existing target");
      const [channel] = await seed.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, outcome.channelId));
      if (!channel) throw new Error("missing destination channel");
      await seed.db
        .update(taskChannels)
        .set({
          coordinates: {
            ...channel.coordinates,
            channel: f.otherChannel,
            ownerProviderUserId: "UOTHER",
          },
        })
        .where(eq(taskChannels.id, channel.id));
      const job = createDecisionGroupJob(left.db);
      const claimed = await job.claim(left.db, { limit: 32, now: new Date(Date.now() + 10_000) });
      expect(claimed.some((item) => item.id === first.id)).toBe(true);
      for (const item of claimed) await executeDueWorkItem(job, item);
      expect(await row(first.id)).toMatchObject({
        status: "settled",
        decision: "refused",
        reason: "destination_unauthorized",
        decisionReserved: false,
        decisionRetryAttempts: 0,
        decisionDueAt: null,
      });
      expect(
        await seed.db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, outcome.taskId)),
      ).toHaveLength(0);
    } finally {
      f.dispose();
    }
  });

  it.each(["destination_unauthorized", "channel_closed", "transient"] as const)(
    "decision scheduler classifies quote enqueue failure %s",
    async (failure) => {
      const f = await fixture();
      try {
        await f.send("Existing private task");
        await f.expireBurst();
        const first = await f.send("Held input for enqueue failure");
        await selectWithoutActivation(f, first.id, "existing");
        const group = getIntegrationProvider("slack").eventTypes["slack.dm_message"]?.decisionGroup;
        if (!group?.activationGate) throw new Error("missing quote gate");
        const gate = vi
          .spyOn(group, "activationGate")
          .mockRejectedValueOnce(
            failure === "transient" ? new Error("transient") : new OutboxError(failure),
          );
        try {
          const job = createDecisionGroupJob(left.db);
          const claimed = await job.claim(left.db, {
            limit: 32,
            now: new Date(Date.now() + 10_000),
          });
          expect(claimed.some((item) => item.id === first.id)).toBe(true);
          for (const item of claimed) await executeDueWorkItem(job, item);
        } finally {
          gate.mockRestore();
        }
        const live = await row(first.id);
        if (failure === "transient") {
          expect(live).toMatchObject({
            status: "awaiting_decision",
            decisionReserved: true,
            decisionRetryAttempts: 1,
          });
          expect(live.decisionState?.phase).toBe("selected");
        } else {
          expect(live).toMatchObject({
            status: "settled",
            decision: "refused",
            reason: failure,
            decisionReserved: false,
            decisionRetryAttempts: 0,
            decisionDueAt: null,
          });
          expect(live.decisionState).toMatchObject({ phase: "failed", failure });
          await f.outboxPass();
          expect(JSON.stringify(f.client.calls)).toContain("couldn't be activated");
        }
      } finally {
        f.dispose();
      }
    },
  );

  it.each([true, false])(
    "Test match finds a same-sender scoped DM business holder (repeats=%s)",
    async (enabled) => {
      const f = await fixture();
      try {
        await mapOther(f);
        await f.publishSeed("dm", {
          dedupeKeyTemplate: "preview-dm-holder",
          followups: {
            repeats: { enabled, message: "Frozen repeat: {event.text}", max: 3 },
            replies: { enabled: true, message: "Frozen reply: {event.text}" },
          },
        });
        const original = await f.send("Original preview holder");
        const taskId = (await row(original.id)).taskId;
        await f.expireBurst();
        const loop = await f.seedLoop("dm");
        const snapshot = async () => ({
          tasks: (await f.createdTasks()).sort((a, b) => a.id.localeCompare(b.id)),
          mailbox: await seed.db
            .select()
            .from(taskInputMailbox)
            .where(eq(taskInputMailbox.taskId, taskId ?? ""))
            .orderBy(asc(taskInputMailbox.id)),
          outbox: await seed.db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.projectId, f.scaffold.projectId))
            .orderBy(asc(integrationOutbox.id)),
        });
        const before = await snapshot();
        const preview = await f.loops.testMatch({
          loopId: loop.id,
          payload: {
            channelType: "im",
            channelId: f.channel,
            ts: "1900000000.000100",
            threadTs: "1900000000.000100",
            message: { text: "Preview repeat" },
          },
          sample: {
            actor: {
              providerUserId: SLACK_CORE.humanUserId,
              uncUserId: f.scaffold.userId,
              bot: false,
            },
            text: "Preview repeat",
            subjectKey: `${f.channel}:1900000000.000100`,
            conversationKey: `${f.channel}:1900000000.000100`,
          },
        });
        expect(preview).toMatchObject({
          decision: enabled ? "followup" : "deduped",
          targetTaskId: taskId,
          reason: enabled ? null : "followup_disabled",
        });
        const other = await f.loops.testMatch({
          loopId: loop.id,
          payload: {
            channelType: "im",
            channelId: f.otherChannel,
            ts: "1900000001.000100",
            message: { text: "Other sender" },
          },
          sample: { actor: { providerUserId: "UOTHER", bot: false }, text: "Other sender" },
        });
        expect(other).toMatchObject({ decision: "created", targetTaskId: null });
        expect(await snapshot()).toEqual(before);
      } finally {
        f.dispose();
      }
    },
  );

  it("public-channel admission and Test match retain unscoped business keys", async () => {
    const f = await fixture();
    try {
      await f.publishSeed("mention", {
        dedupeKeyTemplate: "public-shared-key",
        followups: {
          repeats: { enabled: true, message: "Public repeat: {event.text}", max: 3 },
          replies: { enabled: true, message: "Reply: {event.text}" },
        },
      });
      const mentionLoop = await f.seedLoop("mention");
      await f.loops.setEnabled({ loopId: mentionLoop.id, enabled: true });
      const eventId = `EV${randomUUID()}`;
      f.messages[`${SLACK_CORE.channelId}:1800000099.000100`] = [
        {
          type: "message",
          channel: SLACK_CORE.channelId,
          user: SLACK_CORE.humanUserId,
          ts: "1800000099.000100",
          text: `<@${SLACK_CORE.botUserId}> public request`,
        },
      ];
      expect(
        (
          await f.receive(
            {
              type: "app_mention",
              channel: SLACK_CORE.channelId,
              channel_type: "channel",
              user: SLACK_CORE.humanUserId,
              ts: "1800000099.000100",
              text: `<@${SLACK_CORE.botUserId}> public request`,
            },
            eventId,
          )
        ).status,
      ).toBe(200);
      const [admitted] = await seed.db
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(
          and(
            eq(integrationInbox.connectionKey, f.installation.id),
            eq(integrationInbox.occurrenceId, eventId),
          ),
        );
      if (!admitted) throw new Error("missing public delivery");
      await processIntegrationDelivery(left.db, admitted.id);
      expect(await row(admitted.id)).toMatchObject({ decision: "created" });
      const taskId = (await row(admitted.id)).taskId;
      const [task] = await seed.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, taskId ?? ""));
      expect(task?.integrationDedupeKey).toBe("public-shared-key");
      const loop = await f.seedLoop("mention");
      expect(
        await f.loops.testMatch({
          loopId: loop.id,
          payload: {
            channelId: SLACK_CORE.channelId,
            channelType: "channel",
            ts: "1900000099.000100",
            message: { text: "public repeat" },
          },
          sample: {
            actor: {
              providerUserId: SLACK_CORE.humanUserId,
              uncUserId: f.scaffold.userId,
              bot: false,
            },
            text: "public repeat",
            command: { addressed: true, verb: "implement", projectSlug: "", roles: [] },
          },
        }),
      ).toMatchObject({ decision: "followup", targetTaskId: taskId });
      expect(await f.createdTasks()).toHaveLength(1);
    } finally {
      f.dispose();
    }
  });

  it.each([true, false])(
    "Start new resolves the frozen dedupe holder after restart (repeats=%s)",
    async (enabled) => {
      const f = await fixture();
      try {
        await f.publishSeed("dm", {
          dedupeKeyTemplate: "fixed-dm-holder",
          followups: {
            repeats: { enabled, message: "Frozen repeat: {event.text}", max: 3 },
            replies: { enabled: true, message: "Frozen reply: {event.text}" },
          },
        });
        const original = await f.send("Original fixed-key conversation");
        const taskId = (await row(original.id)).taskId;
        if (!taskId) throw new Error("missing holder task");
        await f.expireBurst();
        await f.publishSeed("dm", {
          dedupeKeyTemplate: "fixed-dm-holder",
          followups: {
            repeats: { enabled: !enabled, message: "Changed repeat: {event.text}", max: 3 },
            replies: { enabled: true, message: "Changed reply: {event.text}" },
          },
        });
        const first = await f.send("New choice with a business-key holder");
        const second = await f.send("Next held member follows the same holder");
        const root = await f.root();
        await f.press(left.db, await f.token("new"));
        const selection = (await row(root.id)).decisionState?.outcome;
        expect(selection?.kind).toBe("new");
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10000),
        });
        expect((await row(root.id)).decisionState?.holder?.outcome.taskId).toBe(taskId);
        await left.end();
        left = await env.session("dm-holder-restarted");
        const later = await f.send("Join while the resolved holder awaits its quote");
        for (let n = 0; n < 4; n++) {
          await f.outboxPass();
          await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + 10000),
          });
        }
        expect(await f.createdTasks()).toHaveLength(1);
        for (const item of [first, second, later])
          expect(await row(item.id)).toMatchObject({
            taskId,
            status: "settled",
            decision: enabled ? "followup" : "deduped",
            reason: enabled ? null : "followup_disabled",
          });
        const completed = await row(root.id);
        expect(completed.decisionState).toMatchObject({
          outcome: selection,
          phase: "active",
          drainedThrough: 3,
          holder: { outcome: { taskId } },
        });
        const mailbox = await activeInputs(taskId);
        expect(mailbox.map((input) => input.deliveryId)).toEqual(
          enabled ? [first.id, second.id, later.id] : [],
        );
        for (const input of mailbox) expect(input.payload).toContain("Frozen repeat:");
        await f.outboxPass();
        if (!enabled)
          expect(JSON.stringify(f.client.calls)).toContain(
            "follow-ups are disabled for this conversation",
          );
        expect(
          await createDecisionGroupJob(right.db).claim(right.db, {
            limit: 32,
            now: new Date(Date.now() + 86400001),
          }),
        ).toHaveLength(0);
      } finally {
        f.dispose();
      }
    },
  );

  it.each([false, true])(
    "closed-success business holder retains TTL eligibility and private authority (foreign=%s)",
    async (foreign) => {
      const f = await fixture();
      try {
        const otherUserId = await mapOther(f);
        await f.publishSeed("dm", {
          dedupeKeyTemplate: "closed-holder",
          followups: {
            repeats: { enabled: true, message: "Frozen closed repeat: {event.text}", max: 3 },
            replies: { enabled: true, message: "Frozen reply: {event.text}" },
          },
        });
        const original = await f.send("Original private closed holder");
        const taskId = (await row(original.id)).taskId;
        if (!taskId) throw new Error("missing holder task");
        await f.startTask(taskId);
        const { taskStates } = await import("@/server/db/schema");
        const { closeHandoffFixtureTask } = await import("../helpers/handoff-return");
        await closeHandoffFixtureTask(seed.db, taskId);
        await f.expireBurst();
        if (foreign)
          await seed.db
            .update(taskChannels)
            .set({ ownerUserId: otherUserId })
            .where(eq(taskChannels.taskId, taskId));
        const first = await f.send("Resume within frozen holder TTL");
        for (let n = 0; n < 5; n++) {
          await f.outboxPass();
          await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + 10_000),
          });
        }
        const delivery = await row(first.id);
        expect(delivery).toMatchObject({
          status: "settled",
          decision: foreign ? "refused" : "followup",
          decisionReserved: false,
          decisionRetryAttempts: 0,
        });
        const [after] = await seed.db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, taskId));
        if (foreign) {
          expect(delivery.decisionState?.holder).toBeUndefined();
          expect(after?.phase).toBe("closed");
        } else {
          expect(delivery.taskId).toBe(taskId);
          expect(delivery.decisionState?.holder?.outcome.taskId).toBe(taskId);
          expect(after?.phase).not.toBe("closed");
          const inputs = await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, first.id));
          expect(inputs).toHaveLength(1);
          expect(inputs[0]?.payload).toContain("Frozen closed repeat:");
        }
        expect(await f.createdTasks()).toHaveLength(1);
      } finally {
        f.dispose();
      }
    },
  );

  it("expired frozen dedupe holders release to the reserved new task without dropping staged input", async () => {
    const f = await fixture();
    try {
      await f.publishSeed("dm", {
        dedupeKeyTemplate: "expired-dm-holder",
        followups: {
          repeats: { enabled: true, message: "Frozen repeat {event.text}", max: 3 },
          replies: { enabled: true, message: "Reply {event.text}" },
        },
      });
      const initial = await f.send("Conversation whose continuation TTL expires");
      const taskId = (await row(initial.id)).taskId;
      if (!taskId) throw new Error("missing holder task");
      await f.startTask(taskId);
      const { taskStates } = await import("@/server/db/schema");
      const [state] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      if (!state || state.phase === "closed") throw new Error("owner not open");
      const closed = await runGuardedTerminalCommand(seed.db, {
        taskId,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: state.phase,
          closure: { outcome: "success", cause: "user" },
        },
      });
      expect(closed.applied).toBe(true);
      await f.expireBurst();
      await seed.db
        .update(taskSubscriptions)
        .set({ expiresAt: new Date(0) })
        .where(
          and(
            eq(taskSubscriptions.taskId, taskId),
            sql`${taskSubscriptions.keyScope} LIKE '%loop:%'`,
          ),
        );
      const first = await f.send("Fresh input after the ordinary holder TTL");
      const root = await row(first.id);
      const reserved = root.decisionState?.outcome?.taskId;
      expect(reserved).toBeTruthy();
      expect(reserved).not.toBe(taskId);
      const second = await f.send("Ordered successor after the expired holder");
      for (let n = 0; n < 4; n++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10000),
        });
      }
      expect(await row(first.id)).toMatchObject({
        status: "settled",
        decision: "created",
        taskId: reserved,
      });
      expect(await row(second.id)).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId: reserved,
      });
      expect((await row(first.id)).decisionState?.holder).toBeUndefined();
      expect(await f.createdTasks()).toHaveLength(2);
    } finally {
      f.dispose();
    }
  });

  it("chooser continuation uses the selected owner's disabled frozen replies", async () => {
    const f = await fixture();
    try {
      await f.publishSeed("dm", {
        followups: {
          repeats: { enabled: false, message: "", max: 3 },
          replies: { enabled: false, message: "{event.text}" },
        },
      });
      const original = await f.send("Owner with replies disabled");
      const taskId = (await row(original.id)).taskId;
      if (!taskId) throw new Error("missing selected owner");
      await f.expireBurst();
      await f.publishSeed("dm", {
        followups: {
          repeats: { enabled: false, message: "", max: 3 },
          replies: { enabled: true, message: "Changed reply" },
        },
      });
      const member = await f.send("Select the disabled frozen owner");
      const root = await f.root();
      await f.press(left.db, await f.token("existing"));
      for (let n = 0; n < 3; n++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 10000),
        });
      }
      expect(await row(member.id)).toMatchObject({
        taskId,
        decision: "deduped",
        reason: "followup_disabled",
        status: "settled",
      });
      expect(
        await seed.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, taskId)),
      ).toHaveLength(0);
      expect((await row(root.id)).decisionState).toMatchObject({
        phase: "active",
        runtimeThrough: 1,
      });
    } finally {
      f.dispose();
    }
  });

  it.each(["new", "existing"] as const)(
    "reserves %s at press commit, joins before materialization and recovers one ordered drain after restart",
    async (kind) => {
      const f = await fixture(true, { preStart: true });
      try {
        const { first, second, root } = await readyGroup(f);
        const value = await f.token(kind);
        await f.press(left.db, value);
        const selected = await row(root.id);
        expect(["selected", "activating"]).toContain(selected.decisionState?.phase);
        expect(selected.decisionReserved).toBe(true);
        const reservedId = selected.decisionState?.outcome?.taskId;
        if (!reservedId) throw new Error("no reserved target");
        if (kind === "new")
          expect(await seed.db.select().from(tasks).where(eq(tasks.id, reservedId))).toHaveLength(
            0,
          );
        // Stop the pressing worker: only the committed checkpoint survives.
        await left.end();
        left = await env.session("dm-restarted");
        f.restartIngress();
        const later = await f.admit("Third member during activation");
        await processIntegrationDelivery(right.db, later.id);
        expect(await row(later.id)).toMatchObject({
          decisionGroupId: root.id,
          decisionSequence: 3,
        });
        await processDecisionGroup(left.db, root.id); // Checkpoint quote, no append.
        expect((await row(root.id)).decisionState?.phase).toBe("activating");
        expect(
          await seed.db
            .select()
            .from(taskInputMailbox)
            .where(eq(taskInputMailbox.taskId, reservedId)),
        ).toHaveLength(0);
        await f.outboxPass();
        // Deliberately run the latest member before its predecessor's worker.
        await processIntegrationDelivery(right.db, later.id);
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 60_000),
        });
        const members = await seed.db
          .select()
          .from(integrationInboxDeliveries)
          .where(sql`${integrationInboxDeliveries.id} IN (${first.id}, ${second.id}, ${later.id})`)
          .orderBy(asc(integrationInboxDeliveries.decisionSequence));
        expect(members.map((member) => member.taskId)).toEqual([
          reservedId,
          reservedId,
          reservedId,
        ]);
        const expected = kind === "new" ? [second.id, later.id] : [first.id, second.id, later.id];
        const mailbox = await seed.db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, reservedId))
          .orderBy(asc(taskInputMailbox.sequence));
        expect(mailbox.map((input) => input.deliveryId)).toEqual(expected);
        expect((await row(root.id)).decisionState?.drainedThrough).toBe(3);
        expect(await f.createdTasks()).toHaveLength(kind === "new" ? 2 : 1);
        expect(
          await seed.db
            .select()
            .from(slackDmChooserProjections)
            .where(
              and(
                eq(slackDmChooserProjections.installationId, f.installation.id),
                sql`${slackDmChooserProjections.createOpId} IS NOT NULL`,
              ),
            ),
        ).toHaveLength(1);
        // A fresh runtime owner receives the persisted mailbox, including initial assignment ordering.
        runtimeInputs.length = 0;
        const agent = await f.startTask(reservedId);
        await seed.db.transaction((tx) => armTaskInputMailbox(tx, reservedId));
        await drainTaskInputMailbox(reservedId, seed.db);
        const pending = await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, reservedId),
              sql`${pendingAgentInputs.integrationDeliveryId} IS NOT NULL`,
            ),
          )
          .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
        expect(pending.map((input) => input.integrationDeliveryId)).toEqual(expected);
        // Run the successor's physical dispatch candidate first; its durable predecessor still blocks it.
        await seed.db
          .update(pendingAgentInputs)
          .set({ createdAt: new Date(0) })
          .where(eq(pendingAgentInputs.integrationDeliveryId, later.id));
        await left.end();
        left = await env.session("dm-runtime-restarted");
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await dispatchPendingInputsForAgent(left.db, agent.id);
        const ordered = runtimeInputs.join("\n");
        expect(ordered).toContain("Second staged member");
        expect(ordered).toContain("Third member during activation");
        expect(ordered.indexOf("Second staged member")).toBeLessThan(
          ordered.indexOf("Third member during activation"),
        );
        if (kind === "new") {
          const [created] = await seed.db.select().from(tasks).where(eq(tasks.id, reservedId));
          expect(created?.inboxDeliveryId).toBe(first.id);
          expect(created?.content).toContain("First staged member");
          // Canonical assignments carry a task read ref, not an inline copy of its input.
          expect(runtimeInputs[0]).toContain("get your assignment");
          expect(ordered.indexOf("get your assignment")).toBeLessThan(
            ordered.indexOf("Second staged member"),
          );
        } else {
          expect(ordered).toContain("First staged member");
          expect(ordered.indexOf("First staged member")).toBeLessThan(
            ordered.indexOf("Second staged member"),
          );
        }
      } finally {
        f.dispose();
      }
    },
  );

  async function selectedExisting(f: Awaited<ReturnType<typeof fixture>>) {
    const group = await readyGroup(f);
    await f.press(left.db, await f.token("existing"));
    await f.outboxPass();
    await processDecisionGroup(left.db, group.root.id);
    const selected = await row(group.first.id);
    if (!selected.taskId) throw new Error("missing selected owner");
    await f.assertPreStart(selected.taskId);
    return { ...group, taskId: selected.taskId };
  }

  it.each(["before first start", "after ambiguous send"] as const)(
    "materialized leader deletion preserves an ambiguous assignment barrier: %s",
    async (timing) => {
      const f = await fixture(true, { preStart: true });
      try {
        const { first, root } = await readyGroup(f);
        await f.press(left.db, await f.token("new"));
        for (let pass = 1; pass <= 3; pass++) {
          await f.outboxPass();
          await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + pass * 60_000),
          });
        }
        const leader = await row(first.id);
        if (!leader.taskId) throw new Error("missing materialized target");
        const taskId = leader.taskId;
        expect(leader.decision).toBe("created");
        const deleteLeader = async () => {
          const deletion = await f.admit("", { subject: first.message, remove: true });
          await processIntegrationDelivery(left.db, deletion.id);
          expect((await row(deletion.id)).reason).toBe("deleted");
          expect((await row(first.id)).decision).toBe("created");
          expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
          expect((await row(root.id)).decisionState?.runtimeThrough).toBe(0);
        };
        if (timing === "before first start") await deleteLeader();
        runtimeInputs.length = 0;
        loseInitialAssignmentAck = true;
        const agent = await f.startTask(taskId);
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await flushBackgroundWork();
        const [assignment] = await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, taskId),
              sql`${pendingAgentInputs.notificationId} LIKE 'first-start-assignment:%'`,
            ),
          );
        if (!assignment?.deliveryAttemptId || !assignment.sentSpawnIncarnationId)
          throw new Error("missing ambiguous initial assignment claim");
        expect(assignment.integrationDeliveryId).toBeNull();
        expect(runtimeInputs.join("\n")).toContain("get your assignment");
        if (timing === "after ambiguous send") await deleteLeader();
        await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
        await drainTaskInputMailbox(taskId, seed.db);
        await left.end();
        left = await env.session("dm-initial-ack-restarted");
        f.restartIngress();
        runtimeInputs.length = 0;
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await flushBackgroundWork();
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await flushBackgroundWork();
        expect(runtimeInputs.join("\n")).not.toContain("Second staged member");
        expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
        expect((await row(root.id)).decisionState?.runtimeThrough).toBe(0);
        const [retained] = await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, assignment.id));
        expect(retained?.deliveryAttemptId).toBe(assignment.deliveryAttemptId);
        const { consumeDeliveredInput } = await import("@/server/engine/pending-input-outbox");
        expect(
          await consumeDeliveredInput(left.db, {
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: assignment.sentSpawnIncarnationId,
            deliveryAttemptId: assignment.deliveryAttemptId,
          }),
        ).toBe(true);
        loseInitialAssignmentAck = false;
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await flushBackgroundWork();
        expect(runtimeInputs.join("\n")).toContain("Second staged member");
        expect((await row(root.id)).decisionState?.runtimeThrough).toBe(2);
      } finally {
        loseInitialAssignmentAck = false;
        f.dispose();
      }
    },
  );

  it("genuine provider participant drift during an edit refuses and rolls back its grouped content", async () => {
    const f = await fixture();
    let restoreFence: (() => void) | undefined;
    try {
      const { first, taskId, root } = await selectedExisting(f);
      const beforeRoot = await row(root.id);
      const beforeMailbox = await seed.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, taskId))
        .orderBy(asc(taskInputMailbox.id));
      const beforeOutbox = await seed.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.accountId, f.scaffold.accountId))
        .orderBy(asc(integrationOutbox.id));
      const edit = await f.admit("Must not survive participant drift", {
        subject: first.message,
        remove: false,
      });
      const kind = getIntegrationProvider("slack").channelKinds?.dm;
      if (!kind) throw new Error("DM channel kind missing");
      const original = kind.destinationFence.bind(kind);
      const fenceSpy = vi.spyOn(kind, "destinationFence").mockImplementation((input) => ({
        ...original(input),
        lockOwner: "different-current-provider-owner",
      }));
      restoreFence = () => {
        fenceSpy.mockRestore();
      };
      await processIntegrationDelivery(left.db, edit.id);
      expect((await row(edit.id)).decision).not.toBe("followup");
      expect((await row(root.id)).decisionState).toEqual(beforeRoot.decisionState);
      expect(
        await seed.db
          .select()
          .from(taskInputMailbox)
          .where(eq(taskInputMailbox.taskId, taskId))
          .orderBy(asc(taskInputMailbox.id)),
      ).toEqual(beforeMailbox);
      expect(
        await seed.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.accountId, f.scaffold.accountId))
          .orderBy(asc(integrationOutbox.id)),
      ).toEqual(beforeOutbox);
    } finally {
      restoreFence?.();
      f.dispose();
    }
  });

  it.each([
    "mailbox edit",
    "pending edit",
    "mailbox delete",
    "mailbox refusal",
    "mailbox exhausted",
    "correction",
  ] as const)("grouped replacement preserves canonical runtime progress after %s", async (mode) => {
    const f = await fixture(true, { preStart: true });
    try {
      const skipped = ["mailbox delete", "mailbox refusal", "mailbox exhausted"].includes(mode);
      const { first, second, taskId, root } = await selectedExisting(f);
      let agent: Awaited<ReturnType<typeof f.startTask>> | undefined;
      if (mode === "pending edit") {
        agent = await f.startTask(taskId);
        await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
        await drainTaskInputMailbox(taskId, seed.db);
      }
      let replacementId = first.id;
      if (mode !== "mailbox delete") {
        for (const text of ["Intermediate edited predecessor", "Corrected staged predecessor"]) {
          const edit = await f.admit(text, { subject: first.message, remove: false });
          await processIntegrationDelivery(left.db, edit.id);
          replacementId = edit.id;
        }
        expect((await row(replacementId)).canonicalDeliveryId).toBe(first.id);
        expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
      } else {
        const deletion = await f.admit("", { subject: first.message, remove: true });
        await processIntegrationDelivery(left.db, deletion.id);
        expect((await row(deletion.id)).reason).toBe("deleted");
        expect((await row(first.id)).decisionRuntimeSettledAt).not.toBeNull();
      }
      if (mode === "mailbox refusal")
        await seed.db
          .update(taskInputMailbox)
          .set({ sourceChannelIds: [randomUUID()] })
          .where(eq(taskInputMailbox.deliveryId, replacementId))
          .returning()
          .then((changed) => {
            expect(changed).toHaveLength(1);
          });
      if (mode === "mailbox exhausted")
        await seed.db
          .update(taskInputMailbox)
          .set({ retryGaveUpAt: new Date() })
          .where(eq(taskInputMailbox.deliveryId, replacementId))
          .returning()
          .then((changed) => {
            expect(changed).toHaveLength(1);
          });
      await left.end();
      left = await env.session("dm-edited-restarted");
      f.restartIngress();
      agent ??= await f.startTask(taskId);
      await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
      await drainTaskInputMailbox(taskId, seed.db);
      const inputs = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId));
      const predecessor = inputs.find((input) => input.integrationDeliveryId === replacementId);
      if (mode === "mailbox refusal" || mode === "mailbox exhausted") {
        expect((await row(replacementId)).decision).toBe("refused");
        if (mode === "mailbox exhausted")
          expect((await row(replacementId)).reason).toBe("dead_letter");
        expect((await row(first.id)).decisionRuntimeSettledAt).not.toBeNull();
      } else if (mode !== "mailbox delete") {
        if (!predecessor || !agent.turnIncarnationId) throw new Error("missing replacement input");
        expect((await row(first.id)).pendingInputId).toBe(predecessor.id);
        expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
        if (mode === "correction") {
          await seed.db
            .update(pendingAgentInputs)
            .set({
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: randomUUID(),
              sentSpawnIncarnationId: agent.turnIncarnationId,
            })
            .where(eq(pendingAgentInputs.id, predecessor.id));
          const edit = await f.admit("Correction after claim", {
            subject: first.message,
            remove: false,
          });
          await processIntegrationDelivery(left.db, edit.id);
          const { terminallyRemovePendingInput, unclaimPendingInputsForIncarnation } =
            await import("@/server/engine/pending-input-outbox");
          const [correction] = await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, edit.id));
          if (!correction) throw new Error("missing appended correction");
          await terminallyRemovePendingInput(left.db, {
            identity: { id: correction.id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
            reason: "dropped",
          });
          const deletion = await f.admit("", { subject: first.message, remove: true });
          await processIntegrationDelivery(left.db, deletion.id);
          const [deletionInput] = await seed.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.integrationDeliveryId, deletion.id));
          if (!deletionInput) throw new Error("missing appended deletion correction");
          expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
          await terminallyRemovePendingInput(left.db, {
            identity: {
              id: deletionInput.id,
              deliveryAttemptId: null,
              sentSpawnIncarnationId: null,
            },
            reason: "dropped",
          });
          expect((await row(first.id)).pendingInputId).toBe(predecessor.id);
          expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
          await unclaimPendingInputsForIncarnation(left.db, agent.id, agent.turnIncarnationId);
        }
      }
      runtimeInputs.length = 0;
      await dispatchPendingInputsForAgent(left.db, agent.id);
      await flushBackgroundWork();
      if (!skipped) {
        expect(runtimeInputs.join("\n")).toContain("Corrected staged predecessor");
        expect((await row(first.id)).decisionRuntimeSettledAt).not.toBeNull();
      }
      await dispatchPendingInputsForAgent(left.db, agent.id);
      await flushBackgroundWork();
      const sent = runtimeInputs.join("\n");
      expect(sent).toContain("Second staged member");
      if (skipped) expect(sent).not.toContain("Corrected staged predecessor");
      else
        expect(sent.indexOf("Corrected staged predecessor")).toBeLessThan(
          sent.indexOf("Second staged member"),
        );
      expect((await row(second.id)).decisionRuntimeSettledAt).not.toBeNull();
      expect((await row(root.id)).decisionState?.runtimeThrough).toBe(2);
    } finally {
      f.dispose();
    }
  });

  it.each(["mailbox", "closed"] as const)(
    "terminally rearmed grouped deliveries retain their selected owner and predecessor order: %s",
    async (mode) => {
      const f = await fixture(true, { preStart: mode === "mailbox" });
      try {
        await f.publishSeed("dm", { afterClose: { mode: "reopen", ttlDays: 7 } });
        const { first, second, taskId } = await selectedExisting(f);
        if (mode === "closed") {
          // The process never reports: the drained input stays undelivered through the close.
          const agent = await f.startTask(taskId, false);
          await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
          await drainTaskInputMailbox(taskId, seed.db);
          const { taskStates, agents, taskEffects } = await import("@/server/db/schema");
          const [state] = await seed.db
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, taskId));
          if (!state || state.phase === "closed") throw new Error("missing open state");
          await runGuardedTerminalCommand(seed.db, {
            taskId,
            commandId: randomUUID(),
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: state.phase,
              closure: { outcome: "success", cause: "user" },
            },
          });
          const [owner] = await seed.db.select().from(agents).where(eq(agents.id, agent.id));
          if (!owner?.lastLifecycleEventId || !owner.turnIncarnationId)
            throw new Error("missing closed owner");
          const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
          await seed.db.transaction((tx) =>
            appendAndProjectAgentLifecycle(tx, {
              taskId,
              agentId: owner.id,
              previousLifecycleEventId: owner.lastLifecycleEventId,
              dedupeKey: `rearmed-exit:${randomUUID()}`,
              source: "runtime",
              payload: {
                type: "AgentLifecycleExited",
                agentId: owner.id,
                runtimeId: f.runtimeId,
                executionGeneration: owner.executionGeneration,
                spawnIncarnationId: owner.turnIncarnationId ?? "",
                exitCode: 0,
                signal: null,
                reason: "stopped",
              },
            }),
          );
          await seed.db
            .update(taskEffects)
            .set({ state: "succeeded" })
            .where(eq(taskEffects.taskId, taskId));
        }
        const { rearmIntegrationInputsOnTerminal } =
          await import("@/server/integrations/routing/claim-lifecycle");
        if (mode === "mailbox")
          await left.db.transaction(async (tx) => {
            await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("no key update");
            await rearmIntegrationInputsOnTerminal(tx, taskId);
          });
        expect((await row(first.id)).inputRearmedAt).not.toBeNull();
        await left.end();
        left = await env.session("dm-rearmed-restarted");
        await processIntegrationDelivery(right.db, second.id);
        expect(
          await seed.db
            .select()
            .from(taskInputMailbox)
            .where(
              and(eq(taskInputMailbox.taskId, taskId), sql`${taskInputMailbox.drainedAt} IS NULL`),
            ),
        ).toHaveLength(0);
        await processIntegrationDelivery(left.db, first.id);
        await f.inboxPass(new Date(Date.now() + 60_000));
        expect(await f.createdTasks()).toHaveLength(1);
        const queued =
          mode === "mailbox"
            ? (
                await seed.db
                  .select()
                  .from(taskInputMailbox)
                  .where(eq(taskInputMailbox.taskId, taskId))
                  .orderBy(asc(taskInputMailbox.sequence))
              ).map((input) => input.deliveryId)
            : (
                await seed.db
                  .select()
                  .from(pendingAgentInputs)
                  .where(eq(pendingAgentInputs.taskId, taskId))
                  .orderBy(asc(pendingAgentInputs.createdAt))
              ).flatMap((input) =>
                input.integrationDeliveryId ? [input.integrationDeliveryId] : [],
              );
        expect(queued).toEqual([first.id, second.id]);
        expect((await row(first.id)).taskId).toBe(taskId);
        expect((await row(second.id)).taskId).toBe(taskId);
      } finally {
        f.dispose();
      }
    },
  );

  it("canonical incarnation unclaim resets grouped ACK evidence before a replacement can dispatch successors", async () => {
    const f = await fixture();
    try {
      const { first, second, taskId, root } = await selectedExisting(f);
      const agent = await f.startTask(taskId);
      await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
      await drainTaskInputMailbox(taskId, seed.db);
      await dispatchPendingInputsForAgent(left.db, agent.id);
      const inputs = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId));
      const predecessor = inputs.find((input) => input.integrationDeliveryId === first.id);
      const successor = inputs.find((input) => input.integrationDeliveryId === second.id);
      if (!predecessor?.sentSpawnIncarnationId || !successor)
        throw new Error("missing claimed group inputs");
      expect((await row(first.id)).decisionRuntimeSettledAt).not.toBeNull();
      const { unclaimPendingInputsForIncarnation } =
        await import("@/server/engine/pending-input-outbox");
      const incarnation = predecessor.sentSpawnIncarnationId;
      await right.db.transaction((tx) =>
        unclaimPendingInputsForIncarnation(tx, agent.id, incarnation),
      );
      expect((await row(first.id)).decisionRuntimeSettledAt).toBeNull();
      expect((await row(root.id)).decisionState?.runtimeThrough).toBe(0);
      const { decisionRuntimeInputReady } =
        await import("@/server/integrations/routing/decision-runtime-order");
      expect(await decisionRuntimeInputReady(right.db, successor)).toBe(false);
      const [rearmed] = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, predecessor.id));
      expect(rearmed?.dispatchClaimedAt).toBeNull();
    } finally {
      f.dispose();
    }
  });

  it("drop-signal ownership locks the task before state while a dispatcher waits", async () => {
    const f = await fixture();
    const { setTestDb } = await import("@/server/db/client");
    try {
      const { first, taskId } = await selectedExisting(f);
      const agent = await f.startTask(taskId);
      await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
      await drainTaskInputMailbox(taskId, seed.db);
      await dispatchPendingInputsForAgent(left.db, agent.id);
      const [input] = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, first.id));
      if (!input?.deliveryAttemptId || !input.sentSpawnIncarnationId || !agent.runtimeId)
        throw new Error("missing current claim");
      // An unclaimed row behind the claim gives the dispatcher a head to admit,
      // so it takes the task lock instead of returning from its pre-read.
      await seed.db.insert(pendingAgentInputs).values({
        id: `${input.id}:behind`,
        taskId,
        targetAgentId: agent.id,
        payload: "queued behind the claimed DM",
        kind: "review_notice",
      });
      const { taskStates } = await import("@/server/db/schema");
      const entered = barrier(),
        release = barrier();
      const holding = keeper.db.transaction(async (tx) => {
        await tx.select().from(taskStates).where(eq(taskStates.taskId, taskId)).for("update");
        entered.release();
        await release.wait;
      });
      const held = Promise.allSettled([holding]);
      await entered.wait;
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      setTestDb(left.db);
      const before = await deadlockCount(env, [left, right]);
      const signal = handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "InputDeliveryDropped",
          agentId: String(agent.id),
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: input.sentSpawnIncarnationId,
          deliveryAttemptIds: [input.deliveryAttemptId],
        }),
        testSignalContext({
          runtimeId: agent.runtimeId,
          signalId: randomUUID(),
          deferReceiptEffects: true,
        }),
      );
      void Promise.allSettled([signal]);
      let dispatch: ReturnType<typeof dispatchPendingInputsForAgent> | undefined;
      try {
        await env.waitUntilBlocked(left, { operation: signal });
        dispatch = dispatchPendingInputsForAgent(right.db, agent.id);
        void Promise.allSettled([dispatch]);
        await env.waitUntilBlocked(right, { operation: dispatch });
        await env.waitUntilBlockedBy([right], left);
      } finally {
        release.release();
      }
      expect(
        (await Promise.allSettled([signal, dispatch])).every(
          (outcome) => outcome.status === "fulfilled",
        ),
      ).toBe(true);
      await held;
      // The dispatcher framed the row behind the claim; its ACK settles in background work.
      await flushBackgroundWork();
      expect(await deadlockCount(env, [left, right])).toBe(before);
      expect(
        await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, input.id)),
      ).toHaveLength(0);
    } finally {
      setTestDb(null);
      f.dispose();
    }
  });

  it("concurrent direct DMs converge without a second task or chooser", async () => {
    const f = await fixture();
    try {
      const a = await f.admit("First concurrent DM"),
        b = await f.admit("Second concurrent DM");
      // Observe the provider fence with a committed source, then let both routing workers contend.
      const gate = await installTriggerGate(
        keeper,
        "tasks",
        "INSERT",
        `NEW.project_id = '${f.scaffold.projectId}'`,
      );
      await gate.close();
      const one = processIntegrationDelivery(left.db, a.id);
      const observed = Promise.allSettled([one]);
      let two: Promise<void> | undefined;
      try {
        await env.waitUntilBlocked(left, { operation: one });
        two = processIntegrationDelivery(right.db, b.id);
        void Promise.allSettled([two]);
        await env.waitUntilBlocked(right, { operation: two });
      } finally {
        await gate.open();
        await observed;
        await two;
        await gate.drop();
      }
      expect(await f.createdTasks()).toHaveLength(1);
      expect((await row(b.id)).decisionGroupId).toBe(a.id);
      expect(
        (
          await seed.db
            .select()
            .from(slackDmChooserProjections)
            .where(eq(slackDmChooserProjections.installationId, f.installation.id))
        ).every((p) => p.createOpId === null),
      ).toBe(true);
    } finally {
      f.dispose();
    }
  });

  it.each(["same", "different"] as const)(
    "simultaneous %s signed choices checkpoint one outcome",
    async (mode) => {
      const f = await fixture();
      try {
        const { root } = await readyGroup(f);
        const first = await f.token("new"),
          second = mode === "same" ? first : await f.token("existing");
        const held = barrier(),
          entered = barrier();
        const holding = keeper.db.transaction(async (tx) => {
          await lockDecisionGroup(tx, requiredKey(root));
          entered.release();
          await held.wait;
        });
        const holdingObserved = Promise.allSettled([holding]);
        await entered.wait;
        const a = f.press(left.db, first),
          b = f.press(right.db, second),
          observed = Promise.allSettled([a, b]);
        try {
          await env.waitUntilBlocked(left, { operation: a });
          await env.waitUntilBlocked(right, { operation: b });
        } finally {
          held.release();
        }
        expect((await observed).every((r) => r.status === "fulfilled")).toBe(true);
        await holdingObserved;
        expect((await row(root.id)).decisionState?.outcome).toBeTruthy();
        await f.outboxPass();
        await processDecisionGroup(left.db, root.id);
        await f.outboxPass();
        await processDecisionGroup(left.db, root.id);
        expect([1, 2]).toContain((await f.createdTasks()).length);
        expect((await row(root.id)).decisionState?.drainedThrough).toBe(2);
      } finally {
        f.dispose();
      }
    },
  );

  for (const remove of [false, true])
    for (const operation of ["join", "press", "expiry", "activated-join"] as const) {
      it.each(["mutation-first", "other-first"] as const)(
        `${remove ? "delete" : "edit"} versus ${operation}: %s preserves the group gate order`,
        async (order) => {
          const f = await fixture();
          try {
            const { first, root } = await readyGroup(f);
            const value = await f.token("existing");
            if (operation === "activated-join") {
              await f.press(left.db, value);
              await f.outboxPass();
              await processDecisionGroup(left.db, root.id);
            }
            const mutation = await f.admit("Corrected staged input", {
              subject: first.message,
              remove,
            });
            const joining =
              operation === "join" || operation === "activated-join"
                ? await f.admit("Concurrent joining member")
                : null;
            if (operation === "expiry")
              await seed.db
                .update(integrationInboxDeliveries)
                .set({ decisionExpiresAt: new Date(0), decisionDueAt: new Date(0) })
                .where(eq(integrationInboxDeliveries.id, root.id));
            const entered = barrier(),
              release = barrier();
            const holding = keeper.db.transaction(async (tx) => {
              await lockDecisionGroup(tx, requiredKey(root));
              entered.release();
              await release.wait;
            });
            const observedHolding = Promise.allSettled([holding]);
            await entered.wait;
            const mutate = () =>
              processIntegrationDelivery(
                order === "mutation-first" ? left.db : right.db,
                mutation.id,
              );
            const other = () =>
              operation === "join" || operation === "activated-join"
                ? processIntegrationDelivery(
                    order === "other-first" ? left.db : right.db,
                    requiredId(joining),
                  )
                : operation === "press"
                  ? f.press(order === "other-first" ? left.db : right.db, value)
                  : processDecisionGroup(order === "other-first" ? left.db : right.db, root.id);
            const before = await deadlockCount(env, [left, right]);
            const one = order === "mutation-first" ? mutate() : other();
            void Promise.allSettled([one]);
            let two: Promise<void> | undefined;
            try {
              await env.waitUntilBlocked(left, { operation: one });
              two = order === "mutation-first" ? other() : mutate();
              void Promise.allSettled([two]);
              await env.waitUntilBlocked(right, { operation: two });
            } finally {
              release.release();
            }
            const outcomes = await Promise.allSettled([one, two]);
            await observedHolding;
            expect(outcomes.every((result) => result.status === "fulfilled")).toBe(true);
            expect(await deadlockCount(env, [left, right])).toBe(before);
            if (remove && operation !== "activated-join")
              expect((await row(first.id)).reason).toContain("deleted");
            else if (remove) {
              const { integrationSubjects } = await import("@/server/db/schema");
              const [subject] = await seed.db
                .select()
                .from(integrationSubjects)
                .where(eq(integrationSubjects.canonicalDeliveryId, first.id));
              expect(subject?.tombstone).toBe(true);
            } else {
              const { integrationSubjects } = await import("@/server/db/schema");
              const [subject] = await seed.db
                .select()
                .from(integrationSubjects)
                .where(eq(integrationSubjects.canonicalDeliveryId, first.id));
              expect(JSON.stringify(subject?.winningContent)).toContain("Corrected staged input");
            }
            if (operation === "press") {
              await processDecisionGroup(left.db, root.id);
              await f.outboxPass();
              await processDecisionGroup(left.db, root.id);
            }
            const payloads = await seed.db
              .select()
              .from(taskInputMailbox)
              .where(eq(taskInputMailbox.taskId, requiredId((await f.createdTasks())[0])));
            if (remove) expect(payloads.some((input) => input.deliveryId === first.id)).toBe(false);
          } finally {
            f.dispose();
          }
        },
      );
    }

  it("concurrent substantive burst messages promote the placeholder once in durable group order", async () => {
    const f = await fixture();
    try {
      await f.send("hi");
      const task = (await f.createdTasks())[0];
      if (!task) throw new Error("missing placeholder task");
      expect(task.title).toMatch(/^DM with /);
      const first = await f.admit("First concurrent substantive message");
      const second = await f.admit("Second concurrent substantive message");
      await Promise.all([
        processIntegrationDelivery(left.db, first.id),
        processIntegrationDelivery(right.db, second.id),
      ]);
      for (let pass = 1; pass <= 3; pass++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + pass * 60_000),
        });
      }
      // The second worker may have deferred behind the first's intake; its retry joins next.
      if (!(await row(second.id)).decisionSequence) {
        await makeDue(second.id);
        await processIntegrationDelivery(right.db, second.id);
      }
      const firstSequence = (await row(first.id)).decisionSequence;
      const secondSequence = (await row(second.id)).decisionSequence;
      if (!firstSequence || !secondSequence) throw new Error("missing group sequence");
      expect(firstSequence).toBeLessThan(secondSequence);
      const [promoted] = await seed.db.select().from(tasks).where(eq(tasks.id, task.id));
      expect(promoted?.title).toBe("First concurrent substantive message");
      expect(promoted?.textSeq).toBe(task.textSeq + 1);
    } finally {
      f.dispose();
    }
  });

  it("a later message of the conversation defers its join until the earlier one leaves intake", async () => {
    const f = await fixture();
    try {
      await f.send("hi");
      const first = await f.admit("Earlier message still in intake");
      const second = await f.admit("Later message processed first");
      await processIntegrationDelivery(left.db, second.id);
      const deferred = await row(second.id);
      expect(deferred.decisionSequence).toBeNull();
      expect(deferred.routingTrace.at(-1)).toEqual({
        step: "deferred",
        reason: "decision_predecessor_pending",
      });
      expect(deferred.retryNotBefore).not.toBeNull();
      await processIntegrationDelivery(left.db, first.id);
      // The first leaving intake wakes its successor instead of leaving it to its backoff.
      const woken = await row(second.id);
      expect(woken.retryNotBefore).toBeNull();
      expect(woken.dueAt?.getTime()).toBeLessThanOrEqual(Date.now());
      await processIntegrationDelivery(left.db, second.id);
      const firstSequence = (await row(first.id)).decisionSequence;
      const secondSequence = (await row(second.id)).decisionSequence;
      if (!firstSequence || !secondSequence) throw new Error("missing group sequence");
      expect(secondSequence).toBe(firstSequence + 1);
    } finally {
      f.dispose();
    }
  });

  async function retireBurst(taskId: string, retirement: "claim-retired" | "channel-closed") {
    const [claim] = await seed.db
      .select()
      .from(taskSubscriptions)
      .where(
        and(eq(taskSubscriptions.taskId, taskId), eq(taskSubscriptions.keyScope, "decision-group")),
      );
    if (!claim?.channelId) throw new Error("missing bounded continuation");
    const channelId = claim.channelId;
    await right.db.transaction(async (tx) => {
      if (retirement === "channel-closed") {
        await closeTaskChannel(tx, channelId, "channel_archived");
        return;
      }
      await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("no key update");
      const { lockTaskRoutingKeys } = await import("@/server/integrations/routing/claim-lifecycle");
      const { releaseRoutingClaim } = await import("@/server/integrations/routing/claims");
      await lockTaskRoutingKeys(tx, taskId);
      await releaseRoutingClaim(tx, claim.id, "hard_expired");
    });
  }

  it.each(["claim-retired", "channel-closed"] as const)(
    "a burst waiting for its quote cannot bypass a %s continuation",
    async (retirement) => {
      const f = await fixture();
      try {
        const first = await f.send("Original bounded burst conversation");
        const taskId = requiredId((await f.createdTasks())[0]);
        const second = await f.send("Burst admitted before continuation retirement");
        expect((await row(first.id)).activationGate).not.toBeNull();
        expect((await row(second.id)).status).not.toBe("settled");
        await retireBurst(taskId, retirement);
        await f.outboxPass();
        await processDecisionGroup(left.db, first.id);
        expect((await row(second.id)).decision).toBe("refused");
        expect((await row(second.id)).reason).toBe("burst_expired");
        expect(
          await seed.db.select().from(taskInputMailbox).where(eq(taskInputMailbox.taskId, taskId)),
        ).toHaveLength(0);
        expect(await f.createdTasks()).toHaveLength(1);
      } finally {
        f.dispose();
      }
    },
  );

  it.each(["selected", "awaiting"] as const)(
    "restores a %s chooser across an anchor and interior cascade without renewing the deadline",
    async (phase) => {
      const f = await fixture();
      const d = integrationInboxDeliveries;
      try {
        const { root, first, second } = await readyGroup(f);
        const old = await f.token("new");
        // Preserve the inherited positions of a conversation transferred at 4.
        await seed.db.update(d).set({ decisionSequence: 5 }).where(eq(d.id, second.id));
        const before = await row(root.id);
        if (!before.decisionState) throw new Error("Missing original decision");
        await seed.db
          .update(d)
          .set({
            decisionSequence: 4,
            decisionState: {
              ...before.decisionState,
              drainedThrough: 3,
              runtimeThrough: 3,
              fallbackThrough: 3,
              nextSequence: 6,
            },
          })
          .where(eq(d.id, first.id));
        const six = await f.send("Removed interior message");
        const seven = await f.send("Surviving later message");
        if (phase === "selected") await selectWithoutActivation(f, root.id, "new");
        const anchor = await row(root.id);
        expect(anchor.decisionState?.drainedThrough).toBe(3);
        expect(anchor.decisionState?.phase).toBe(phase);
        const removing = [anchor, await row(six.id)];
        const cascade = async (rollback: boolean) =>
          left.db.transaction(async (tx) => {
            await preserveDecisionSurvivors(tx, removing);
            if (rollback) throw new Error("abort promotion");
            await tx.delete(d).where(
              inArray(
                d.id,
                removing.map((row) => row.id),
              ),
            );
          });
        await keeper.query(`
          CREATE FUNCTION fail_install() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'installation interrupted'; END $$;
          CREATE TRIGGER fail_install BEFORE UPDATE ON integration_inbox_deliveries
          FOR EACH ROW WHEN (NEW.id='${second.id}' AND NEW.decision_reserved)
          EXECUTE FUNCTION fail_install();
        `);
        try {
          await expect(cascade(false)).rejects.toThrow();
          expect(await f.root()).toEqual(anchor);
          expect((await row(second.id)).decisionGroupId).toBe(root.id);
        } finally {
          await keeper.query(
            "DROP TRIGGER fail_install ON integration_inbox_deliveries; DROP FUNCTION fail_install()",
          );
        }
        await expect(cascade(true)).rejects.toThrow("abort promotion");
        expect((await f.root()).id).toBe(root.id);
        await cascade(false);
        const promoted = await f.root();
        expect(promoted.id).toBe(second.id);
        expect(promoted.decisionState).toMatchObject({
          phase: "failed",
          drainedThrough: 4,
          expiredSequences: [6],
          replacementCutoff: true,
        });
        await left.end();
        left = await env.session("replan-after-removal");
        f.restartIngress();
        await processDecisionGroup(left.db, promoted.id);
        expect((await f.root()).decisionState?.phase).toBe("awaiting");
        const control = await f.token("new");
        expect(control).not.toBe(old);
        await f.press(left.db, old);
        expect((await f.root()).decisionState?.phase).toBe("awaiting");
        const joined = await f.send("A timely join cannot extend this chooser");
        expect((await row(joined.id)).decisionExpiresAt).toEqual(anchor.decisionExpiresAt);
        expect((await f.root()).decisionExpiresAt).toEqual(anchor.decisionExpiresAt);
        await f.press(left.db, control);
        for (let pass = 0; pass < 3; pass++) {
          await f.outboxPass();
          await processDecisionGroup(left.db, promoted.id);
        }
        const sent = await row(second.id);
        expect(sent.decision).toBe("created");
        expect(sent.decisionState?.drainedThrough).toBe(8);
        expect((await row(seven.id)).taskId).toBe(sent.taskId);
        expect((await row(joined.id)).taskId).toBe(sent.taskId);
      } finally {
        f.dispose();
      }
    },
  );

  it("keeps live siblings between compact member-only deletion runs", async () => {
    const f = await fixture();
    const d = integrationInboxDeliveries;
    try {
      const { first, second, root } = await readyGroup(f);
      const third = await f.send("Adjacent removal");
      const fourth = await f.send("Live after the gap");
      const fifth = await f.send("Trailing removal");
      await selectWithoutActivation(f, root.id, "new");
      const removed = await Promise.all([second, third, fifth].map((item) => row(item.id)));
      await left.db.transaction(async (tx) => {
        await preserveDecisionSurvivors(tx, removed);
        await tx.delete(d).where(
          inArray(
            d.id,
            removed.map((item) => item.id),
          ),
        );
      });
      expect((await row(first.id)).decisionState).toMatchObject({
        expiredSequences: [[2, 3], 5],
        nextSequence: 6,
        drainedThrough: 0,
      });
      await left.end();
      left = await env.session("member-deletion");
      f.restartIngress();
      for (let i = 0; i < 3; i++) {
        await f.outboxPass();
        await processDecisionGroup(left.db, first.id);
      }
      const sent = await row(first.id);
      expect(sent.decision).toBe("created");
      expect(sent.decisionState).toMatchObject({ drainedThrough: 5, expiredSequences: [] });
      expect(await row(fourth.id)).toMatchObject({
        taskId: sent.taskId,
        decision: "followup",
        decisionSequence: 4,
      });
      const next = await f.send("First new message after deletion");
      for (let pass = 0; pass < 3; pass++) {
        await f.outboxPass();
        await processDecisionGroup(left.db, first.id);
      }
      expect(await row(next.id)).toMatchObject({ decisionSequence: 6, taskId: sent.taskId });
    } finally {
      f.dispose();
    }
  });

  it.each([2, 256])(
    "proves delegated completion across %i deleted interior and trailing positions",
    async (gap) => {
      const f = await fixture();
      const d = integrationInboxDeliveries;
      try {
        const { first, second, root } = await readyGroup(f);
        const third = await f.send("Fresh anchor after delegation");
        const fourth = await f.send("After missing messages");
        await selectWithoutActivation(f, root.id, "existing");
        const outcome = (await row(root.id)).decisionState?.outcome;
        if (outcome?.kind !== "existing") throw new Error("Missing owner");
        await right.db.transaction((tx) =>
          closeTaskChannel(tx, outcome.channelId, "channel_archived"),
        );
        const last = 4 + gap;
        const end = last + gap;
        await seed.db.update(d).set({ decisionSequence: last }).where(eq(d.id, fourth.id));
        await seed.db
          .update(d)
          .set({
            decisionState: sql`jsonb_set(decision_state,'{nextSequence}',to_jsonb(${end + 1}::int))`,
          })
          .where(eq(d.id, root.id));
        const poll = async () => {
          await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + 60_000),
          });
          await flushBackgroundWork();
        };
        const restart = async () => {
          await left.end();
          left = await env.session("delegated-restart");
          f.restartIngress();
        };
        const fail = async (id: string) => {
          await seed.db
            .update(d)
            .set({ decisionRetryGaveUpAt: new Date(), decisionDueAt: null })
            .where(eq(d.id, id));
          await poll();
          expect(await row(id)).toMatchObject({
            decision: "refused",
            reason: "decision_retry_exhausted",
            decisionState: { phase: "failed" },
          });
        };
        await fail(first.id);
        await restart();
        for (let i = 0; i < 5 && (await f.root()).id === first.id; i++) await poll();
        const child = await f.root();
        expect(child.id).toBe(second.id);
        expect(child.decisionState).toMatchObject({
          nextSequence: end + 1,
          expiredSequences: [
            [4, last - 1],
            [last + 1, end],
          ],
        });
        expect(JSON.stringify(child.decisionState).length).toBeLessThan(1500);
        expect((await row(first.id)).decisionDueAt).not.toBeNull();
        await fail(child.id);
        await restart();
        for (let i = 0; i < 5 && (await f.root()).id === second.id; i++) await poll();
        expect((await f.root()).id).toBe(third.id);
        for (const id of [first.id, second.id]) {
          const parent = await row(id);
          expect(parent.decisionState?.fallbackThrough).toBeLessThan(end);
          expect(parent.decisionDueAt).not.toBeNull();
        }
        await restart();
        for (let i = 0; i < 6; i++) {
          await f.outboxPass();
          await poll();
        }
        const active = await row(third.id);
        expect(active.decision).toBe("created");
        expect(active.decisionState).toMatchObject({ drainedThrough: end, expiredSequences: [] });
        expect(await row(fourth.id)).toMatchObject({ taskId: active.taskId, decision: "followup" });
        for (const id of [first.id, second.id])
          expect(await row(id)).toMatchObject({
            decisionReserved: false,
            decisionDueAt: null,
            decisionClaimToken: null,
            decisionState: { fallbackThrough: end },
          });
        expect(await f.createdTasks()).toHaveLength(2);
      } finally {
        f.dispose();
      }
    },
  );

  async function retainedHistory(
    live: Awaited<ReturnType<typeof row>>,
    taskId: string,
    end: number,
    skip: number,
  ) {
    await seed.db.execute(sql`
        WITH history AS (
          INSERT INTO integration_inbox
            (account_id,provider,connection_key,occurrence_id,payload_hash,task_id,event_class,event_type,subject_key,actor,envelope,payload,access_target,received_at)
          SELECT account_id,provider,connection_key,occurrence_id||'-retained-'||n,payload_hash,task_id,event_class,event_type,n::text,actor,envelope,payload,access_target,received_at
          FROM integration_inbox,generate_series(2,${end}::int) n
          WHERE id=${live.inboxId} AND n NOT IN (${skip},${skip + 1})
          RETURNING id,account_id,subject_key
        )
        INSERT INTO integration_inbox_deliveries
          (inbox_id,account_id,subject_key,decision_group_id,decision_key,decision_generation,decision_sequence,decision_runtime_settled_at,task_id,status,decision,settled_at)
        SELECT id,account_id,subject_key,${live.id},${live.decisionKey},${live.decisionGeneration},subject_key::int,now(),${taskId},'settled','followup',now()
        FROM history`);
  }
  it("continues paged runtime proof after parking an exhausted missing fallback", async () => {
    const f = await fixture();
    try {
      const { first, second, taskId } = await selectedExisting(f);
      const agent = await f.startTask(taskId);
      await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
      await drainTaskInputMailbox(taskId, seed.db);
      const dispatch = async () => {
        await dispatchPendingInputsForAgent(left.db, agent.id);
        await flushBackgroundWork();
      };
      await dispatch();
      const [input] = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, first.id));
      if (!input?.sentSpawnIncarnationId) throw new Error("Missing first send");
      const live = await row(first.id);
      if (!live.decisionState) throw new Error("Missing group");
      const missing = randomUUID();
      await seed.db
        .update(integrationInboxDeliveries)
        .set({ decisionSequence: 194 })
        .where(eq(integrationInboxDeliveries.id, second.id));
      await retainedHistory(live, taskId, 193, 194);
      await seed.db
        .update(integrationInboxDeliveries)
        .set({
          decisionState: {
            ...live.decisionState,
            phase: "failed",
            nextSequence: 196,
            drainedThrough: 194,
            runtimeThrough: 194,
            fallbackThrough: 194,
            fallbackRootId: missing,
          },
          decisionReserved: false,
          decisionRetryGaveUpAt: new Date(),
          decisionRetryAttempts: 8,
          decisionDueAt: new Date(),
        })
        .where(eq(integrationInboxDeliveries.id, first.id));
      await seed.db.execute(pairLegacyFallbacks);
      const { unclaimPendingInputsForIncarnation } =
        await import("@/server/engine/pending-input-outbox");
      const incarnation = input.sentSpawnIncarnationId;
      await right.db.transaction((tx) =>
        unclaimPendingInputsForIncarnation(tx, agent.id, incarnation),
      );
      const sent = runtimeInputs.length;
      await dispatch();
      expect((await row(first.id)).decisionState?.runtimeThrough).toBe(64);
      await left.end();
      left = await env.session("parked-runtime-restart");
      const poll = async () => {
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db));
        await flushBackgroundWork();
      };
      await poll();
      expect((await row(first.id)).decisionState?.runtimeThrough).toBe(128);
      await dispatch();
      expect((await row(second.id)).decisionRuntimeSettledAt).toBeNull();
      await poll();
      await dispatch();
      expect((await row(second.id)).decisionRuntimeSettledAt).not.toBeNull();
      await poll();
      await poll();
      await dispatch();
      expect(await row(first.id)).toMatchObject({
        decisionState: { missingFallback: missing, fallbackThrough: 194, runtimeThrough: 194 },
        decisionDueAt: null,
        decisionRetryGaveUpAt: expect.any(Date) as Date,
        decisionRetryAttempts: 8,
      });
      expect(
        runtimeInputs.slice(sent).filter((text) => text.includes("Second staged member")),
      ).toHaveLength(1);
    } finally {
      f.dispose();
    }
  });
  it("bounds exhausted recovery and fresh successor drain across retained histories", async () => {
    const baseline = new Map<string, number[]>();
    const mutations = await import("@/server/integrations/routing/mutations");
    for (const count of [4, 1024]) {
      const projections = vi.spyOn(mutations, "readOriginalSubjectProjection");
      async function buffers() {
        for (const connection of [seed, left])
          await connection.query("SELECT pg_stat_force_next_flush()");
        const [stats] = await right.query<{ n: string }>(
          `select sum(coalesce(heap_blks_hit,0)+coalesce(heap_blks_read,0)+coalesce(idx_blks_hit,0)+coalesce(idx_blks_read,0)+coalesce(toast_blks_hit,0)+coalesce(toast_blks_read,0))::text n from pg_statio_user_tables where relname in ('integration_inbox','integration_inbox_deliveries')`,
        );
        return Number(stats?.n);
      }
      async function measure<T>(phase: string, run: () => Promise<T>) {
        await flushBackgroundWork();
        const before = await buffers();
        const recorders = [seed, left].map((session) => instrumentPostgresPool(session.db.$client));
        projections.mockClear();
        try {
          for (const meter of recorders) meter.start();
          const result = await run();
          await flushBackgroundWork();
          for (const meter of recorders) meter.stop();
          const queries = recorders.flatMap((m) => m.queries);
          const work = [
            queries.length,
            recorders.flatMap((m) => m.checkouts).length,
            projections.mock.calls.length,
            queries
              .filter((q) => /select [\s\S]*integration_inbox_deliveries/i.test(q.sql))
              .reduce((sum, q) => sum + (q.rowCount ?? 0), 0),
            (await buffers()) - before,
          ];
          if (count === 4) {
            const prior = baseline.get(phase);
            baseline.set(
              phase,
              work.map((n, i) => Math.max(n, prior?.[i] ?? 0)),
            );
          } else {
            const small = baseline.get(phase);
            if (!small) throw new Error("Unmeasured phase " + phase);
            // Row allowance covers two 64-row evidence pages. The block margin covers index-depth variation.
            const [statements, checkouts, projected, rows, blocks] = small;
            const limits = [
              (statements ?? 0) + 16,
              (checkouts ?? 0) + 5,
              (projected ?? 0) + 1,
              (rows ?? 0) + 128,
              (blocks ?? 0) * 1.25 + 512,
            ];
            work.forEach((value, i) => {
              expect(value, phase + " " + JSON.stringify({ small, work })).toBeLessThanOrEqual(
                limits[i] ?? 0,
              );
            });
          }
          return result;
        } finally {
          for (const meter of recorders) meter.restore();
        }
      }
      const f = await fixture(true, { preStart: true });
      const d = integrationInboxDeliveries;
      const release = barrier();
      let holder: Promise<void> | undefined;
      try {
        const { first, second, root } = await readyGroup(f);
        const third = await f.send("Last owner-bound handoff");
        await f.press(left.db, await f.token("existing"));
        await f.outboxPass();
        await processDecisionGroup(left.db, root.id);
        const live = await row(first.id);
        const taskId = live.taskId;
        if (!taskId || !live.decisionState) throw new Error("Missing activated group");
        await seed.db
          .update(taskInputMailbox)
          .set({ drainedAt: new Date(), dueAt: null })
          .where(eq(taskInputMailbox.deliveryId, first.id));
        const waiting = await f.admit("Fresh message waiting on rearmed members");
        const [preparing] = await seed.db
          .update(d)
          .set({ claimToken: randomUUID(), claimUntil: new Date(Date.now() + 60000) })
          .where(eq(d.id, waiting.id))
          .returning();
        if (!preparing) throw new Error("Missing fresh member");
        const [source] = await seed.db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.id, preparing.inboxId));
        if (!source) throw new Error("Missing fresh source");
        const { prepareOccurrence } =
          await import("@/server/integrations/routing/occurrence-preparation");
        const inbox = await prepareOccurrence(seed.db, source, preparing);
        await mutations.prepareOriginalSubject(seed.db, {
          inbox,
          delivery: preparing,
          witness: null,
        });
        const end = 2 * count + 3;
        await seed.db
          .update(d)
          .set({ decisionSequence: count + 3 })
          .where(eq(d.id, third.id));
        await seed.db
          .update(d)
          .set({ decisionSequence: count + 2 })
          .where(eq(d.id, second.id));
        await retainedHistory(live, taskId, end, count + 2);
        await seed.query("VACUUM ANALYZE integration_inbox");
        await seed.query("VACUUM ANALYZE integration_inbox_deliveries");
        await seed.db
          .update(d)
          .set({
            decisionReserved: true,
            decisionRuntimeSettledAt: new Date(),
            decisionState: {
              ...live.decisionState,
              nextSequence: end + 2,
              drainedThrough: end,
              runtimeThrough: count + 1,
            },
          })
          .where(eq(d.id, first.id));
        await seed.db
          .update(d)
          .set({
            claimToken: null,
            claimUntil: null,
            decisionKey: live.decisionKey,
            decisionGroupId: first.id,
            decisionSequence: end + 1,
            decisionGeneration: live.decisionGeneration,
            decisionExpiresAt: live.decisionExpiresAt,
            status: "awaiting_decision",
            decision: "awaiting_decision",
            dueAt: null,
          })
          .where(eq(d.id, waiting.id));
        const { rearmIntegrationInputsOnTerminal } =
          await import("@/server/integrations/routing/claim-lifecycle");
        await left.db.transaction(async (tx) => {
          await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("no key update");
          await rearmIntegrationInputsOnTerminal(tx, taskId);
        });
        for (const id of [second.id, third.id])
          expect((await row(id)).inputRearmedAt).not.toBeNull();
        const entered = barrier();
        holder = keeper.db.transaction(async (tx) => {
          await tx
            .select()
            .from(d)
            .where(and(eq(d.decisionGroupId, first.id), eq(d.decisionSequence, 2)))
            .for("update");
          entered.release();
          await release.wait;
        });
        await entered.wait;
        await seed.db
          .update(d)
          .set({ decisionDueAt: null, decisionRetryGaveUpAt: new Date() })
          .where(eq(d.id, first.id));
        const poll = (phase = "decision") =>
          measure(phase, async () => {
            await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
              now: new Date(Date.now() + 60_000),
            });
            await flushBackgroundWork();
          });
        await poll("exhaustion");
        expect(await row(second.id)).toMatchObject({
          status: "settled",
          decision: "refused",
          reason: "decision_retry_exhausted",
        });
        const { integrationReceipts } = await import("@/server/db/schema");
        const receipt = (await row(second.id)).receiptId;
        if (!receipt) throw new Error("Missing refusal receipt");
        expect(
          await seed.db
            .select()
            .from(integrationReceipts)
            .where(eq(integrationReceipts.id, receipt)),
        ).toMatchObject([{ decision: "refused", reason: "decision_retry_exhausted" }]);
        expect((await f.root()).id).toBe(first.id);
        expect((await row(first.id)).decisionDueAt).not.toBeNull();
        expect((await row(third.id)).inputRearmedAt).not.toBeNull();
        expect((await row(waiting.id)).taskId).toBeNull();
        await left.end();
        left = await env.session("retained-rearm-restart");
        await measure("handoff", () => processIntegrationDelivery(left.db, third.id));
        expect(await row(third.id)).toMatchObject({
          taskId,
          status: "settled",
          decision: "followup",
        });
        for (let i = 0; i < 3 && (await f.root()).id === first.id; i++) await poll("transfer");
        expect((await f.root()).id).toBe(waiting.id);
        expect(await row(first.id)).toMatchObject({
          decisionReserved: false,
          decisionState: { fallbackRootId: waiting.id },
        });
        expect((await row(third.id)).decisionRuntimeSettledAt).toBeNull();
        const sent = runtimeInputs.length;
        await measure("old start", async () => {
          const agent = await f.startTask(taskId);
          await seed.db.transaction((tx) => armTaskInputMailbox(tx, taskId));
          await drainTaskInputMailbox(taskId, seed.db);
          await dispatchPendingInputsForAgent(left.db, agent.id);
          await flushBackgroundWork();
        });
        expect((await row(third.id)).decisionRuntimeSettledAt).not.toBeNull();
        expect(
          runtimeInputs.slice(sent).filter((text) => text.includes("Last owner-bound handoff")),
        ).toHaveLength(1);
        await left.end();
        left = await env.session("retained-after-transfer");
        f.restartIngress();
        await f.expireBurst();
        const sibling = await measure("join", () => f.send("Ordered fresh sibling"));
        const control = await measure("chooser", () => f.token("new", waiting.id));
        await measure("press", () => f.press(left.db, control));
        for (let i = 0; i < 4; i++) {
          await measure("choice outbox", () => f.outboxPass());
          await poll();
        }
        const fresh = await row(waiting.id);
        const freshId = fresh.taskId;
        if (!freshId || freshId === taskId) throw new Error("Missing distinct successor task");
        expect(fresh).toMatchObject({
          decision: "created",
          decisionState: { drainedThrough: end + 2 },
        });
        const freshAgent = await measure("fresh start", () => f.resumeTask(freshId));
        const dispatch = async () => {
          await seed.db.transaction((tx) => armTaskInputMailbox(tx, freshId));
          await drainTaskInputMailbox(freshId, seed.db);
          await dispatchPendingInputsForAgent(left.db, freshAgent.id);
        };
        await measure("fresh dispatch", dispatch);
        expect((await row(waiting.id)).decisionRuntimeSettledAt).not.toBeNull();
        expect(await row(sibling.id)).toMatchObject({
          taskId: freshId,
          decisionSequence: end + 2,
          decisionRuntimeSettledAt: expect.any(Date) as Date,
        });
        const next = await measure("new intake", () => f.send("New after inherited boundary"));
        for (let i = 0; i < 4; i++) {
          await measure("new outbox", () => f.outboxPass());
          await poll();
        }
        await measure("new dispatch", dispatch);
        expect(await row(next.id)).toMatchObject({
          decision: "followup",
          taskId: freshId,
          decisionGroupId: waiting.id,
          decisionSequence: end + 3,
          decisionRuntimeSettledAt: expect.any(Date) as Date,
        });
        for (let i = 0; i < 24 && (await row(first.id)).decisionDueAt; i++) await poll();
        expect(await row(first.id)).toMatchObject({
          decisionReserved: false,
          decisionClaimToken: null,
          decisionDueAt: null,
          decisionState: { fallbackThrough: end + 1 },
        });
        await measure("replay", async () => {
          await processIntegrationDelivery(left.db, next.id);
          await dispatch();
          await f.outboxPass();
        });
        await poll();
        expect((await row(waiting.id)).decisionState?.runtimeThrough).toBe(end + 3);
        expect(
          runtimeInputs
            .slice(sent)
            .flatMap((text) =>
              ["Ordered fresh sibling", "New after inherited boundary"].filter((value) =>
                text.includes(value),
              ),
            ),
        ).toEqual(["Ordered fresh sibling", "New after inherited boundary"]);
      } finally {
        release.release();
        await holder;
        projections.mockRestore();
        f.dispose();
      }
    }
  }, 60000);

  const pairLegacyFallbacks = sql.raw(
    readFileSync(
      new URL(
        "../../drizzle/migrations/20261217135312_pair_decision_fallbacks/migration.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );

  it.each(["parent", "child", "covered", "exhausted", "rearmed"] as const)(
    "migrates a parked legacy chain and releases both anchors (%s first)",
    async (mode) => {
      const f = await fixture();
      const d = integrationInboxDeliveries;
      try {
        const { root, second } = await readyGroup(f);
        const state = root.decisionState;
        if (!state) throw new Error("Missing state");
        const covered = mode === "covered" || mode === "rearmed";
        const missing = randomUUID();
        const retry = {
          decisionRetryAttempts: 2,
          decisionRetryGaveUpAt:
            mode === "exhausted" || mode === "rearmed" ? new Date(Date.now() - 1000) : null,
          decisionRetryLastError: "decision_deferred",
          decisionRetryNotBefore: new Date(Date.now() - 10000),
          decisionRetryFirstFailedAt: new Date(Date.now() - 20000),
        };
        const failed = {
          status: "settled" as const,
          settledAt: new Date(),
          decision: "refused" as const,
          decisionReserved: false,
          decisionDueAt: new Date(Date.now() - 10000),
        };
        await seed.db.transaction(async (tx) => {
          await tx
            .update(d)
            .set({
              ...failed,
              decisionState: {
                ...state,
                phase: "failed",
                drainedThrough: 1,
                runtimeThrough: 1,
                fallbackThrough: 1,
                nextSequence: covered ? 11 : 12,
                fallbackRootId: second.id,
              },
            })
            .where(eq(d.id, root.id));
          await tx
            .update(d)
            .set({
              ...failed,
              ...retry,
              decisionGroupId: null,
              decisionKey: root.decisionKey,
              decisionGeneration: root.decisionGeneration + 1,
              decisionState: {
                ...state,
                phase: "failed",
                failure: "legacy_failure",
                drainedThrough: 2,
                runtimeThrough: 2,
                fallbackThrough: 10,
                nextSequence: 12,
                fallbackRootId: missing,
              },
            })
            .where(eq(d.id, second.id));
        });
        await expect(
          left.db.transaction(async (tx) => {
            await tx.execute(pairLegacyFallbacks);
            throw new Error("abort pairing");
          }),
        ).rejects.toThrow("abort pairing");
        expect((await row(second.id)).decisionState?.fallbackParent).toBeUndefined();
        await left.db.execute(pairLegacyFallbacks);
        await left.db.execute(pairLegacyFallbacks);
        await left.end();
        left = await env.session("legacy-cleanup");
        f.restartIngress();
        expect((await row(root.id)).decisionState).toMatchObject({
          fallbackRootId: second.id,
          fallbackGeneration: root.decisionGeneration + 1,
        });
        expect(await row(second.id)).toMatchObject({
          ...retry,
          decisionState: { fallbackParent: { id: root.id }, missingFallback: missing },
        });
        const remove = async (id: string) => {
          const anchor = await row(id);
          if (id === second.id) {
            const { runTasklessExpiry } = await import("@/server/scheduler/taskless-expiry");
            await seed.query(
              "UPDATE integration_inbox SET created_at=now()-interval '25 hours' WHERE id=$1",
              [anchor.inboxId],
            );
            await runTasklessExpiry(left.db, { now: new Date(), tables: ["integration_inbox"] });
            expect(await seed.db.select({ id: d.id }).from(d).where(eq(d.id, id))).toHaveLength(0);
            return;
          }
          await left.db.transaction(async (tx) => {
            await preserveDecisionSurvivors(tx, [anchor]);
            await tx.delete(d).where(eq(d.id, id));
          });
        };
        const poll = async () =>
          (await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db))).filter(
            (r) => r.id === root.id || r.id === second.id,
          );
        if (mode === "parent") {
          await remove(root.id);
          expect((await row(second.id)).decisionState?.fallbackParent).toBeUndefined();
        }
        if (mode === "rearmed") {
          await seed.db
            .update(d)
            .set({
              status: "pending",
              decision: null,
              settledAt: null,
              inputRearmedAt: new Date(),
              dueAt: new Date(),
            })
            .where(eq(d.id, second.id));
          expect((await poll()).map((r) => r.id)).toContain(root.id);
          expect(await row(second.id)).toMatchObject({
            status: "settled",
            decision: "refused",
            reason: "decision_retry_exhausted",
            inputRearmedAt: null,
            decisionReserved: false,
            decisionDueAt: null,
            decisionState: { missingFallback: missing, drainedThrough: 2, fallbackThrough: 10 },
          });
          expect(await row(root.id)).toMatchObject({
            decisionState: { fallbackThrough: 10 },
            decisionDueAt: null,
          });
        } else {
          const claims = await poll();
          if (mode === "exhausted") expect(claims).toHaveLength(0);
          else expect(claims.map((r) => r.id)).toContain(second.id);
          expect(await row(second.id)).toMatchObject({
            ...retry,
            decisionDueAt: null,
            decisionClaimToken: null,
            decisionState: { missingFallback: missing, failure: "legacy_failure" },
          });
        }
        expect(await poll()).toHaveLength(0);
        await remove(second.id);
        if (mode !== "parent") {
          await poll();
          const parent = await row(root.id);
          expect(parent.decisionState?.fallbackThrough).toBe(10);
          expect(parent.decisionState?.missingFallback).toBe(covered ? undefined : missing);
          expect(parent.decisionDueAt).toBeNull();
          await remove(root.id);
        }
        expect(await poll()).toHaveLength(0);
      } finally {
        f.dispose();
      }
    },
  );

  it("settles a pre-upgrade rearm and parks the incomplete ancestor behind its proven prefix", async () => {
    const f = await fixture(true, { preStart: true });
    const d = integrationInboxDeliveries;
    try {
      const { first, second, taskId } = await selectedExisting(f);
      const parent = await row(first.id);
      const state = parent.decisionState;
      if (!state) throw new Error("Missing activated group");
      const missing = randomUUID();
      const due = new Date(Date.now() - 10_000);
      await seed.db.transaction(async (tx) => {
        await tx
          .update(taskInputMailbox)
          .set({ drainedAt: new Date(), dueAt: null })
          .where(eq(taskInputMailbox.deliveryId, first.id));
        const failed = {
          ...state,
          phase: "failed" as const,
          nextSequence: 12,
          drainedThrough: 1,
          runtimeThrough: 1,
          fallbackThrough: 1,
        };
        await tx
          .update(d)
          .set({
            decisionState: { ...failed, fallbackRootId: second.id },
            decisionDueAt: due,
          })
          .where(eq(d.id, first.id));
        await tx
          .update(d)
          .set({
            decisionGroupId: null,
            decisionGeneration: parent.decisionGeneration + 1,
            decisionState: {
              ...failed,
              drainedThrough: 2,
              fallbackThrough: 10,
              fallbackRootId: missing,
            },
            decisionDueAt: due,
          })
          .where(eq(d.id, second.id));
      });
      const { rearmIntegrationInputsOnTerminal } =
        await import("@/server/integrations/routing/claim-lifecycle");
      await left.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("no key update");
        await rearmIntegrationInputsOnTerminal(tx, taskId);
      });
      expect((await row(second.id)).inputRearmedAt).not.toBeNull();
      await left.db.execute(pairLegacyFallbacks);
      await left.db.execute(pairLegacyFallbacks);
      await left.end();
      left = await env.session("legacy-rearm");
      f.restartIngress();
      const parked = {
        decisionDueAt: null,
        decisionState: {
          fallbackRootId: second.id,
          fallbackGeneration: parent.decisionGeneration + 1,
          missingFallback: missing,
          fallbackThrough: 10,
        },
      };
      expect(await row(second.id)).toMatchObject({
        decisionDueAt: due,
        status: "pending",
        taskId,
        decisionState: { fallbackParent: { id: first.id }, missingFallback: missing },
      });
      const poll = async () =>
        (
          await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + 5000),
          })
        )
          .map((r) => r.id)
          .filter((id) => id === first.id || id === second.id);
      expect(await row(first.id)).toMatchObject(parked);
      expect(await poll()).toEqual([second.id]);
      expect((await row(second.id)).inputRearmedAt).not.toBeNull();
      await processIntegrationDelivery(left.db, second.id);
      expect(await row(second.id)).toMatchObject({
        status: "settled",
        decision: "followup",
        inputRearmedAt: null,
        taskId,
      });
      expect(await poll()).toEqual([second.id]);
      expect(await row(first.id)).toMatchObject(parked);
      expect((await row(second.id)).decisionDueAt).toBeNull();
      expect(await poll()).toEqual([]);
    } finally {
      f.dispose();
    }
  });

  it("keeps a fresh chooser reserved while exhausting the oldest of two legacy rearms", async () => {
    const f = await fixture(true, { preStart: true });
    const d = integrationInboxDeliveries;
    try {
      const { first, second, root } = await readyGroup(f);
      await f.press(left.db, await f.token("existing"));
      await f.outboxPass();
      await processDecisionGroup(left.db, root.id);
      const old = await row(first.id);
      const taskId = old.taskId;
      if (!old.decisionState || !taskId) throw new Error("Missing activated group");
      expect(old.decisionReserved).toBe(false);
      const missing = randomUUID();
      await seed.db
        .update(d)
        .set({
          decisionRetryAttempts: 2,
          decisionRetryGaveUpAt: new Date(),
          decisionDueAt: null,
          decisionState: {
            ...old.decisionState,
            phase: "failed",
            nextSequence: 12,
            fallbackRootId: missing,
            fallbackThrough: 10,
          },
        })
        .where(eq(d.id, first.id));
      await left.db.execute(pairLegacyFallbacks);
      expect((await row(first.id)).decisionState?.missingFallback).toBe(missing);
      await f.expireBurst();
      const fresh = await f.send("New chooser after the old holder expires");
      expect(await f.root()).toMatchObject({ id: fresh.id, decisionKey: old.decisionKey });
      const { rearmIntegrationInputsOnTerminal } =
        await import("@/server/integrations/routing/claim-lifecycle");
      await left.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, taskId)).for("no key update");
        await rearmIntegrationInputsOnTerminal(tx, taskId);
      });
      for (const id of [first.id, second.id]) expect((await row(id)).inputRearmedAt).not.toBeNull();
      const claims = await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db));
      expect(claims.map((r) => r.id)).toContain(first.id);
      expect(await row(first.id)).toMatchObject({
        status: "settled",
        decision: "refused",
        reason: "decision_retry_exhausted",
        inputRearmedAt: null,
        decisionReserved: false,
        decisionRetryGaveUpAt: null,
        decisionState: { missingFallback: missing, fallbackThrough: 10 },
      });
      expect((await row(first.id)).decisionDueAt).not.toBeNull();
      expect(await row(second.id)).toMatchObject({
        status: "pending",
        taskId,
        decisionGroupId: first.id,
      });
      expect((await row(second.id)).inputRearmedAt).not.toBeNull();
      expect(await f.root()).toMatchObject({ id: fresh.id, decisionState: { phase: "awaiting" } });
      await processIntegrationDelivery(left.db, second.id);
      expect(await row(second.id)).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId,
      });
      expect((await f.root()).id).toBe(fresh.id);
    } finally {
      f.dispose();
    }
  });

  async function promotedChooser(f: Awaited<ReturnType<typeof fixture>>) {
    const { root, second } = await readyGroup(f);
    const third = await f.send("Last original member");
    await f.outboxPass();
    await left.db.transaction(async (tx) => {
      await preserveDecisionSurvivors(tx, [root]);
      await tx.delete(integrationInboxDeliveries).where(eq(integrationInboxDeliveries.id, root.id));
    });
    await processDecisionGroup(left.db, second.id);
    const live = await row(second.id);
    if (!live.decisionExpiresAt || !live.decisionState?.replacementCutoff)
      throw new Error("Missing cutoff");
    const expire = await replacementClock(live.decisionExpiresAt);
    await seed.query("SET search_path TO dm_cutoff,public,pg_catalog");
    return {
      head: second.id,
      message: second.message,
      tail: third.id,
      cutoff: live.decisionExpiresAt,
      expire,
    };
  }

  async function clearClock() {
    await left.query("RESET search_path");
    await seed.query("RESET search_path");
    await keeper.query("DROP SCHEMA IF EXISTS dm_cutoff CASCADE");
  }

  it.each(["post", "update", "reconcile"])(
    "closes a replacement at physical %s after the delivery lock",
    async (mode) => {
      const f = await fixture();
      const chooser = await import("@/server/integrations/slack/dm-chooser");
      const candidates = chooser.slackDmCandidates;
      const spy = vi.spyOn(chooser, "slackDmCandidates");
      try {
        const { head, cutoff } = await promotedChooser(f);
        if (mode !== "post") {
          expect(await f.token("new", head)).toContain("unc.dm.v1.");
          await f.send("Trigger replacement update");
        }
        const [op] = await seed.query<{ id: string }>(
          `UPDATE integration_outbox SET attempts=7,
        status=CASE WHEN $2 THEN 'unconfirmed' ELSE 'pending' END,
        reconcile_due_at=CASE WHEN $2 THEN now() END
        WHERE delivery_id=$1 AND status='pending' AND idempotency_key LIKE 'dm-chooser:%' RETURNING id`,
          [head, mode === "reconcile"],
        );
        if (!op) throw new Error("No replacement write");
        const before = f.client.calls.length;
        await keeper.query("BEGIN");
        spy.mockImplementationOnce(async (...args) => {
          const result = await candidates(...args);
          await keeper.query("SELECT FROM integration_inbox_deliveries WHERE id=$1 FOR UPDATE", [
            head,
          ]);
          return result;
        });
        const operation = mode === "reconcile" ? f.reconcilePass() : f.outboxPass();
        void Promise.allSettled([operation]);
        try {
          expect(await env.waitUntilBlocked(seed, { operation })).toContain(keeper.pid);
          await keeper.query("SELECT setval('dm_cutoff.ms',$1)", [cutoff.getTime()]);
        } finally {
          await keeper.query("COMMIT");
          await operation;
        }
        const writes = f.client.calls
          .slice(before)
          .filter((c) => c.method === (mode === "post" ? "chat.postMessage" : "chat.update"));
        expect(writes).toHaveLength(1);
        expect(JSON.stringify(writes)).toContain("chooser is closed");
        expect(JSON.stringify(writes)).not.toContain("unc.dm.v1.");
        expect(
          await seed.query("SELECT status FROM integration_outbox WHERE id=$1", [op.id]),
        ).toEqual([{ status: "sent" }]);
      } finally {
        spy.mockRestore();
        await clearClock();
        f.dispose();
      }
    },
  );

  it.each(["ordinary", "exhausted", "outstanding", "unconfirmed"])(
    "orders replacement expiry after a failed refresh (%s)",
    async (mode) => {
      const f = await fixture();
      try {
        const { head, expire, cutoff } = await promotedChooser(f);
        const confirmed = mode !== "unconfirmed";
        if (confirmed) expect(await f.token("new", head)).toContain("unc.dm.v1.");
        await f.send("Refresh replacement");
        const [projection] = await seed.db
          .select()
          .from(slackDmChooserProjections)
          .where(eq(slackDmChooserProjections.rootDeliveryId, head));
        if (!projection?.lastOpId || projection.lastOpId === projection.createOpId)
          throw new Error("Missing refresh");
        const refresh = projection.lastOpId;
        const status = (id: string) =>
          seed.query("SELECT status FROM integration_outbox WHERE id=$1", [id]);
        const job = createIntegrationOutboxDispatchJob(seed.db);
        const held =
          mode === "outstanding" ? await job.claim(seed.db, { limit: 32, now: cutoff }) : [];
        if (confirmed) {
          expect(projection.createTs).toBeTruthy();
          f.rejectNextRefresh();
          if (mode === "outstanding") expect(held.map((op) => op.id)).toContain(refresh);
          else {
            await f.outboxPass();
            expect(await status(refresh)).toEqual([{ status: "failed" }]);
          }
        } else {
          expect(projection.createTs).toBeNull();
          await seed.query(
            "UPDATE integration_outbox SET status='unconfirmed',due_at=null WHERE id=$1",
            [projection.createOpId],
          );
          await seed.query(
            "UPDATE integration_outbox SET status='failed',due_at=null WHERE id=$1",
            [refresh],
          );
        }
        if (mode === "exhausted")
          await seed.query(
            "UPDATE integration_inbox_deliveries SET decision_retry_gave_up_at=now(),decision_due_at=null WHERE id=$1",
            [head],
          );
        await expire();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), { now: cutoff });
        const [close] = await seed.query<{ id: string }>(
          "SELECT id FROM integration_outbox WHERE delivery_id=$1 AND depends_on_op_id=$2 AND op='update'",
          [head, refresh],
        );
        if (!close) throw new Error("Missing expiry update");
        const writes = () =>
          f.client.calls.filter(
            (call) =>
              call.method.startsWith("chat.") &&
              isJsonObject(call.args) &&
              call.args.channel === f.channel,
          );
        if (mode === "outstanding") {
          const before = writes().length;
          await f.outboxPass();
          expect(writes()).toHaveLength(before);
          expect(await status(close.id)).toEqual([{ status: "pending" }]);
          for (const op of held) await job.complete(op, await job.run(op));
          expect(await status(refresh)).toEqual([{ status: "failed" }]);
        }
        await left.end();
        left = await env.session("refresh-restart");
        const before = writes().length;
        const drain = () =>
          runSlackCoreJobPass(left.db, createIntegrationOutboxDispatchJob(left.db), {
            now: new Date(cutoff.getTime() + 120_000),
          });
        await drain();
        expect(await status(close.id)).toEqual([{ status: confirmed ? "sent" : "failed" }]);
        expect((await drain()).filter((op) => op.deliveryId === head)).toEqual([]);
        const terminal = writes().slice(before);
        expect(terminal).toHaveLength(confirmed ? 1 : 0);
        if (confirmed)
          expect(terminal[0]).toMatchObject({
            method: "chat.update",
            args: {
              ts: projection.createTs,
              channel: projection.channelId,
              metadata: { event_payload: { marker: projection.createMarker } },
              blocks: [],
              text: "This chooser is closed. Send a new message to start again.",
            },
          });
      } finally {
        await clearClock();
        f.dispose();
      }
    },
  );
  it.each(["ordinary", "ordinary deleted", "exhausted", "exhausted deleted", "early"])(
    "closes the posted replacement and expires only survivors (%s)",
    async (mode) => {
      const f = await fixture();
      try {
        const { head, message, tail, cutoff, expire } = await promotedChooser(f);
        expect(await f.token("new", head)).toContain("unc.dm.v1.");
        const deleted = mode.endsWith("deleted");
        const withdrawal = { decision: "ignored", reason: "deleted_before_decision" };
        const receipt = async () =>
          seed.query("select decision,reason from integration_receipts where id=$1", [
            (await row(head)).receiptId,
          ]);
        if (deleted) {
          const mutation = await f.admit("", { subject: message, remove: true });
          await processIntegrationDelivery(left.db, mutation.id);
          expect(await row(head)).toMatchObject({ ...withdrawal, status: "awaiting_decision" });
          expect(await receipt()).toEqual([withdrawal]);
          await f.outboxPass();
        }
        const before = f.client.calls.length;
        if (!mode.startsWith("ordinary"))
          await seed.query(
            "UPDATE integration_inbox_deliveries SET decision_retry_gave_up_at=now(),decision_due_at=null WHERE id=$1",
            [head],
          );
        const poll = (now: Date) =>
          runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), { now });
        if (mode === "early") {
          expect((await poll(new Date(cutoff.getTime() - 1))).map((r) => r.id)).toContain(head);
          expect(await row(head)).toMatchObject({
            status: "settled",
            decisionReserved: true,
            decisionDueAt: cutoff,
            decisionRetryNotBefore: null,
            decisionRetryAttempts: 0,
            decisionClaimToken: null,
          });
          expect((await row(tail)).status).toBe("awaiting_decision");
        }
        await expire();
        await left.end();
        left = await env.session("replacement-expiry-restart");
        await left.query("SET search_path TO dm_cutoff,public,pg_catalog");
        await poll(cutoff);
        expect(await row(head)).toMatchObject({
          decisionReserved: false,
          decisionDueAt: null,
          decisionClaimToken: null,
          status: "settled",
          ...(deleted
            ? withdrawal
            : { reason: mode === "early" ? "decision_retry_exhausted" : "decision_expired" }),
        });
        expect(await row(tail)).toMatchObject({
          status: "settled",
          decision: "refused",
          reason: "decision_expired",
        });
        if (deleted) expect(await receipt()).toEqual([withdrawal]);
        for (let i = 0; i < 3; i++) await f.outboxPass();
        const updates = f.client.calls.slice(before).filter((c) => c.method === "chat.update");
        expect(JSON.stringify(updates)).toContain("chooser is closed");
        expect(JSON.stringify(updates)).not.toContain("unc.dm.v1.");
        const fresh = await f.send("Independent fresh arrival");
        expect((await f.root()).id).toBe(fresh.id);
        await poll(cutoff);
        expect((await row(tail)).reason).toBe("decision_expired");
      } finally {
        await clearClock();
        f.dispose();
      }
    },
  );
  async function replacementClock(cutoff: Date) {
    await left.query(`
      CREATE SCHEMA dm_cutoff;
      CREATE SEQUENCE dm_cutoff.ms;
      CREATE FUNCTION dm_cutoff.clock_timestamp() RETURNS timestamptz LANGUAGE SQL AS
        $$ SELECT to_timestamp(last_value/1000.0) FROM dm_cutoff.ms $$;
      SET search_path TO dm_cutoff,public,pg_catalog;
    `);
    await seed.query("SELECT setval('dm_cutoff.ms',$1)", [cutoff.getTime() - 1]);
    return async () => {
      await seed.query("SELECT setval('dm_cutoff.ms',$1)", [cutoff.getTime()]);
      expect(
        await seed.query("SELECT dm_cutoff.clock_timestamp()=$1::timestamptz as exact", [
          cutoff.toISOString(),
        ]),
      ).toEqual([{ exact: true }]);
    };
  }

  it.each(["render", "press"])(
    "closes a replacement during blocked %s at the exact deadline",
    async (mode) => {
      const f = await fixture();
      const chooser = await import("@/server/integrations/slack/dm-chooser");
      const candidates = chooser.slackDmCandidates;
      const spy = vi.spyOn(chooser, "slackDmCandidates");
      try {
        const { root, second } = await readyGroup(f);
        await f.outboxPass();
        await left.db.transaction(async (tx) => {
          await preserveDecisionSurvivors(tx, [root]);
          await tx
            .delete(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, root.id));
        });
        await processDecisionGroup(left.db, second.id);
        const cutoff = (await row(second.id)).decisionExpiresAt;
        if (!cutoff) throw new Error("Missing replacement deadline");
        const token = mode === "press" ? await f.token("new", second.id) : null;
        await replacementClock(cutoff);
        await seed.query("SET search_path TO dm_cutoff,public,pg_catalog");
        const before = f.client.calls.length;
        const key = requiredKey(await row(second.id));
        if (token)
          await keeper.query("SELECT pg_advisory_lock(hashtextextended($1,1145524816))", [key]);
        else {
          await keeper.query("SELECT pg_advisory_lock(68126)");
          spy.mockImplementationOnce(async (...args) => {
            const result = await candidates(...args);
            await args[0].execute(sql`SELECT pg_advisory_xact_lock(68126)`);
            return result;
          });
        }
        const operation = token ? f.press(left.db, token) : f.outboxPass();
        void Promise.allSettled([operation]);
        try {
          expect(await env.waitUntilBlocked(token ? left : seed, { operation })).toContain(
            keeper.pid,
          );
          await keeper.query("SELECT setval('dm_cutoff.ms',$1)", [cutoff.getTime()]);
        } finally {
          await keeper.query("SELECT pg_advisory_unlock_all()");
          await operation;
        }
        expect(await row(second.id)).toMatchObject({
          decisionState: { phase: "awaiting", outcome: null },
          decisionExpiresAt: cutoff,
        });
        const sent = JSON.stringify(f.client.calls.slice(before));
        expect(sent).not.toContain("unc.dm.v1.");
        if (!token) expect(sent).toContain("chooser is closed");
      } finally {
        spy.mockRestore();
        await left.query("RESET search_path");
        await seed.query("RESET search_path");
        await keeper.query("DROP SCHEMA IF EXISTS dm_cutoff CASCADE");
        f.dispose();
      }
    },
  );

  for (const automatic of [true, false]) {
    it.each(["timely", "equal", "past"] as const)(
      "reserved replan " + (automatic ? "automatic" : "chooser") + " at %s cutoff",
      async (timing) => {
        const f = await fixture();
        const d = integrationInboxDeliveries;
        const mutations = await import("@/server/integrations/routing/mutations");
        const original = mutations.lockOriginalDestination;
        const lock = vi.spyOn(mutations, "lockOriginalDestination");
        try {
          const { root, second } = await readyGroup(f);
          if (automatic) {
            await selectWithoutActivation(f, root.id, "existing");
            const outcome = (await row(root.id)).decisionState?.outcome;
            if (outcome?.kind !== "existing") throw new Error("Missing existing choice");
            await right.db.transaction((tx) =>
              closeTaskChannel(tx, outcome.channelId, "channel_archived"),
            );
          }
          await left.db.transaction(async (tx) => {
            await preserveDecisionSurvivors(tx, [root]);
            await tx.delete(d).where(eq(d.id, root.id));
          });
          const open = await f.root();
          const cutoff = open.decisionExpiresAt;
          if (!cutoff || !open.decisionState) throw new Error("Missing cutoff");
          const expire = await replacementClock(cutoff);
          await right.query("SET search_path TO dm_cutoff,public,pg_catalog");
          const intake = await f.admit("Next conversation while replanning");
          const receipt = (await row(intake.id)).receiptId;
          expect(receipt).toBeTruthy();
          const state = open.decisionState;
          if (timing === "past")
            await seed.db
              .update(d)
              .set({ decisionState: { ...state, policy: { ...state.policy, maxMessages: 1 } } })
              .where(eq(d.id, second.id));
          lock.mockImplementation(async (tx, input) => {
            if (input.stage === "decision_fallback")
              await tx.execute(sql`SELECT pg_advisory_xact_lock(68125)`);
            return original(tx, input);
          });
          await keeper.query("SELECT pg_advisory_lock(68125)");
          const replan = processDecisionGroup(left.db, second.id);
          void Promise.allSettled([replan]);
          try {
            expect(await env.waitUntilBlocked(left, { operation: replan })).toContain(keeper.pid);
            if (timing !== "timely") {
              await expire();
              if (timing === "past") await seed.query("SELECT nextval('dm_cutoff.ms')");
              await processIntegrationDelivery(right.db, intake.id);
              expect(await row(intake.id)).toMatchObject({
                status: "pending",
                decisionSequence: null,
                taskId: null,
                receiptId: receipt,
              });
              expect(await f.root()).toMatchObject({
                decisionState: {
                  phase: "failed",
                  nextSequence: state.nextSequence,
                  drainedThrough: state.drainedThrough,
                },
                decisionExpiresAt: cutoff,
              });
            }
          } finally {
            await keeper.query("SELECT pg_advisory_unlock(68125)");
            await replan;
          }
          if (timing === "timely") {
            if (!automatic) {
              expect((await f.root()).decisionState?.phase).toBe("awaiting");
              await selectWithoutActivation(f, second.id, "new");
            }
            expect((await row(second.id)).decisionState).toMatchObject({
              phase: "selected",
              outcome: { kind: "new" },
            });
            return;
          }
          expect(await row(second.id)).toMatchObject({
            decision: "refused",
            reason: "decision_expired",
            decisionReserved: false,
            decisionState: { outcome: null },
          });
          expect(
            await seed.db
              .select()
              .from(slackDmChooserProjections)
              .where(eq(slackDmChooserProjections.rootDeliveryId, second.id)),
          ).toHaveLength(0);
          await left.query("RESET search_path");
          await f.inboxPass(new Date(Date.now() + 60000));
          if ((await row(intake.id)).decisionState?.phase === "awaiting")
            await selectWithoutActivation(f, intake.id, "new");
          for (let i = 0; i < 3; i++) {
            await f.outboxPass();
            await processDecisionGroup(left.db, intake.id);
          }
          const sent = await row(intake.id);
          expect(sent).toMatchObject({
            decision: "created",
            receiptId: receipt,
            decisionSequence: 1,
          });
          await processIntegrationDelivery(left.db, intake.id);
          expect((await row(intake.id)).taskId).toBe(sent.taskId);
          expect(await f.createdTasks()).toHaveLength(2);
        } finally {
          lock.mockRestore();
          await left.query("RESET search_path");
          await right.query("RESET search_path");
          await keeper.query("DROP SCHEMA IF EXISTS dm_cutoff CASCADE");
          f.dispose();
        }
      },
    );
  }

  it("expires a promoted replan waiting at the group gate across its original cutoff", async () => {
    const f = await fixture();
    const d = integrationInboxDeliveries;
    const release = barrier(),
      held = barrier();
    let holder: Promise<void> | undefined;
    try {
      const { root, second } = await readyGroup(f);
      await left.db.transaction(async (tx) => {
        await preserveDecisionSurvivors(tx, [root]);
        await tx.delete(d).where(eq(d.id, root.id));
      });
      const open = await f.root();
      if (!open.decisionExpiresAt) throw new Error("Missing cutoff");
      const expire = await replacementClock(open.decisionExpiresAt);
      holder = keeper.db.transaction(async (tx) => {
        await lockDecisionGroup(tx, requiredKey(open));
        held.release();
        await release.wait;
      });
      await held.wait;
      const replan = processDecisionGroup(left.db, second.id);
      void Promise.allSettled([replan]);
      try {
        expect(await env.waitUntilBlocked(left, { operation: replan })).toContain(keeper.pid);
        await expire();
      } finally {
        release.release();
        await replan;
      }
      expect(await row(second.id)).toMatchObject({
        status: "settled",
        decision: "refused",
        reason: "decision_expired",
        decisionReserved: false,
        decisionState: { outcome: null },
      });
      expect(
        await seed.db
          .select()
          .from(slackDmChooserProjections)
          .where(eq(slackDmChooserProjections.rootDeliveryId, second.id)),
      ).toHaveLength(0);
      expect(await f.createdTasks()).toHaveLength(1);
    } finally {
      release.release();
      await holder;
      await left.query("RESET search_path");
      await keeper.query("DROP SCHEMA IF EXISTS dm_cutoff CASCADE");
      f.dispose();
    }
  });

  it.each(["join", "overflow"] as const)(
    "rolls back a replacement %s crossing its original cutoff and routes the intake once",
    async (mode) => {
      const f = await fixture();
      const d = integrationInboxDeliveries;
      try {
        const { root, second } = await readyGroup(f);
        await left.db.transaction(async (tx) => {
          await preserveDecisionSurvivors(tx, [root]);
          await tx.delete(d).where(eq(d.id, root.id));
        });
        await processDecisionGroup(left.db, second.id);
        const token = await f.token("new");
        const joined = await f.send("Before the inherited cutoff");
        const open = await f.root();
        const cutoff = open.decisionExpiresAt;
        if (!cutoff || !open.decisionState) throw new Error("Missing open chooser");
        expect(cutoff).toEqual(root.decisionExpiresAt);
        expect(open.decisionDueAt).toEqual(cutoff);
        expect((await row(joined.id)).decisionExpiresAt).toEqual(cutoff);
        if (mode === "overflow")
          await seed.db
            .update(d)
            .set({
              decisionState: {
                ...open.decisionState,
                policy: { ...open.decisionState.policy, maxMessages: 2 },
              },
            })
            .where(eq(d.id, open.id));
        const intake = await f.admit("New conversation at cutoff");
        const receipt = (await row(intake.id)).receiptId;
        if (!receipt) throw new Error("Missing intake receipt");
        const expire = await replacementClock(cutoff);
        const gate = await installTriggerGate(
          keeper,
          mode === "overflow" ? "integration_receipts" : "integration_inbox_deliveries",
          "UPDATE",
          mode === "overflow"
            ? `NEW.id='${receipt}' AND NEW.reason='decision_capacity_exceeded'`
            : `NEW.id='${intake.id}' AND NEW.decision_sequence IS NOT NULL`,
        );
        await gate.close();
        const operation = processIntegrationDelivery(left.db, intake.id);
        void Promise.allSettled([operation]);
        try {
          expect(await env.waitUntilBlocked(left, { operation })).toContain(keeper.pid);
          await expire();
        } finally {
          await gate.open();
          await operation;
          await gate.drop();
        }
        expect(await row(intake.id)).toMatchObject({
          status: "pending",
          decisionSequence: null,
          taskId: null,
          receiptId: receipt,
        });
        expect((await f.root()).decisionState?.nextSequence).toBe(open.decisionState.nextSequence);
        await f.press(left.db, token);
        expect((await f.root()).decisionState?.outcome).toBeNull();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(cutoff.getTime() + 1),
        });
        expect(await row(second.id)).toMatchObject({
          decision: "refused",
          reason: "decision_expired",
          decisionReserved: false,
        });
        await left.query("RESET search_path");
        await f.inboxPass(new Date(Date.now() + 60_000));
        expect((await f.root()).id).toBe(intake.id);
        const fresh = (await f.root()).id;
        await selectWithoutActivation(f, fresh, "new");
        for (let pass = 0; pass < 3; pass++) {
          await f.outboxPass();
          await processDecisionGroup(left.db, fresh);
        }
        const sent = await row(intake.id);
        expect(sent).toMatchObject({
          decision: "created",
          receiptId: receipt,
          decisionSequence: 1,
        });
        await processIntegrationDelivery(left.db, intake.id);
        expect((await row(intake.id)).taskId).toBe(sent.taskId);
        expect(await f.createdTasks()).toHaveLength(2);
      } finally {
        await left.query("RESET search_path");
        await keeper.query("DROP SCHEMA IF EXISTS dm_cutoff CASCADE");
        f.dispose();
      }
    },
  );

  it.each([false, true])(
    "terminal active burst failure transfers the fresh suffix after holder retirement (competing chooser: %s)",
    async (competing) => {
      const f = await fixture();
      const d = integrationInboxDeliveries;
      try {
        const first = await f.send("Active burst");
        const root = await row(first.id);
        expect(root).toMatchObject({ decisionReserved: false, decisionState: { phase: "active" } });
        const taskId = requiredId((await f.createdTasks())[0]);
        await seed.db
          .update(d)
          .set({
            decisionClaimToken: randomUUID(),
            decisionClaimUntil: new Date(Date.now() + 60000),
          })
          .where(eq(d.id, first.id));
        const failed = await f.send("First followup before holder retirement");
        const next = await f.send("Fresh suffix before holder retirement");
        for (const id of [failed.id, next.id])
          expect(await row(id)).toMatchObject({
            decisionGroupId: first.id,
            status: "awaiting_decision",
            taskId: null,
          });
        await retireBurst(taskId, "claim-retired");
        const other = competing ? await f.send("Separate fresh chooser") : null;
        if (other) expect((await f.root()).id).toBe(other.id);
        await f.outboxPass();
        await seed.db
          .update(d)
          .set({ decisionClaimToken: null, decisionClaimUntil: null })
          .where(eq(d.id, first.id));
        const poll = async () =>
          runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
            now: new Date(Date.now() + 5000),
          });
        await poll();
        expect(await row(failed.id)).toMatchObject({
          decision: "refused",
          reason: "burst_expired",
        });
        expect(await row(next.id)).toMatchObject({ status: "awaiting_decision", taskId: null });
        expect(await row(first.id)).toMatchObject({
          decisionReserved: !competing,
          decisionState: { phase: "failed" },
        });
        if (other) {
          await poll();
          expect((await f.root()).id).toBe(other.id);
          expect((await row(first.id)).decisionRetryAttempts).toBe(0);
          await f.press(left.db, await f.token("existing", other.id));
          await f.outboxPass();
          await processDecisionGroup(left.db, other.id);
          expect((await row(other.id)).decisionReserved).toBe(false);
          await poll();
        }
        await poll();
        expect(await row(first.id)).toMatchObject({
          decisionReserved: false,
          decisionRetryLastError: null,
          decisionState: { fallbackRootId: next.id },
        });
        expect(await f.root()).toMatchObject({
          id: next.id,
          decisionGroupId: null,
          decisionKey: root.decisionKey,
          decisionSequence: 3,
        });
      } finally {
        f.dispose();
      }
    },
  );

  it("terminal activation failure keeps an ordered suffix reserved across restart", async () => {
    const f = await fixture();
    try {
      const { first, second, root } = await readyGroup(f);
      await f.press(left.db, await f.token("existing"));
      const outcome = (await row(root.id)).decisionState?.outcome;
      if (outcome?.kind !== "existing") throw new Error("missing existing outcome");
      await right.db.transaction((tx) =>
        closeTaskChannel(tx, outcome.channelId, "channel_archived"),
      );
      await processDecisionGroup(left.db, root.id);
      expect((await row(first.id)).decision).toBe("refused");
      expect((await row(root.id)).decisionState?.phase).toBe("failed");
      expect((await row(root.id)).decisionReserved).toBe(true);
      const third = await f.send("Later member after terminal activation failure");
      expect((await row(third.id)).decisionSequence).toBe(3);
      expect((await row(third.id)).taskId).toBeNull();
      await left.end();
      left = await env.session("dm-fallback-restarted");
      f.restartIngress();
      for (let pass = 1; pass <= 5; pass++) {
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + pass * 60_000),
        });
      }
      const recovered = await row(second.id);
      expect(recovered.decision).toBe("created");
      expect((await row(third.id)).taskId).toBe(recovered.taskId);
      expect((await row(third.id)).decision).toBe("followup");
      expect((await row(root.id)).decisionState?.fallbackRootId).toBe(second.id);
      expect((await row(root.id)).decisionReserved).toBe(false);
      expect(await f.createdTasks()).toHaveLength(2);
      if (!recovered.taskId) throw new Error("missing recovered task");
      const mailbox = await seed.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, recovered.taskId))
        .orderBy(asc(taskInputMailbox.sequence));
      expect(mailbox.map((input) => input.deliveryId)).toEqual([third.id]);
    } finally {
      f.dispose();
    }
  });

  it("deleting every selected member settles skips without materializing the reserved task", async () => {
    const f = await fixture();
    try {
      const { first, second, root } = await readyGroup(f);
      await f.press(left.db, await f.token("new"));
      await f.outboxPass();
      for (const member of [first, second]) {
        const mutation = await f.admit("", { subject: member.message, remove: true });
        await processIntegrationDelivery(right.db, mutation.id);
      }
      await processDecisionGroup(left.db, root.id);
      const settled = await row(root.id);
      expect(settled.decisionReserved).toBe(false);
      expect(settled.decisionState?.drainedThrough).toBe(2);
      expect(settled.decisionState?.phase).toBe("settled");
      expect((await row(second.id)).reason).toContain("deleted");
      expect(await f.createdTasks()).toHaveLength(1);
      await f.outboxPass();
      const quotes = await seed.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.deliveryId, root.id),
            sql`${integrationOutbox.idempotencyKey} LIKE 'dm-quote:%'`,
          ),
        )
        .orderBy(asc(integrationOutbox.createdAt));
      expect(quotes.at(-1)?.status).toBe("sent");
      expect(JSON.stringify(quotes.at(-1)?.payload)).toContain("deleted");
      expect(quotes.at(-1)?.destination.coordinates).toEqual(quotes[0]?.destination.coordinates);
    } finally {
      f.dispose();
    }
  });

  it.each(["join", "press"] as const)(
    "stale expiry demand versus %s revalidates the current group under the common gate",
    async (operation) => {
      const f = await fixture();
      try {
        const { root } = await readyGroup(f);
        const value = await f.token("existing");
        const joining =
          operation === "join" ? await f.admit("Sliding deadline joining message") : null;
        await seed.db
          .update(integrationInboxDeliveries)
          .set({ decisionDueAt: new Date(0) })
          .where(eq(integrationInboxDeliveries.id, root.id));
        const entered = barrier(),
          release = barrier();
        const holding = keeper.db.transaction(async (tx) => {
          await lockDecisionGroup(tx, requiredKey(root));
          entered.release();
          await release.wait;
        });
        const held = Promise.allSettled([holding]);
        await entered.wait;
        const expiry = processDecisionGroup(left.db, root.id);
        void Promise.allSettled([expiry]);
        let concurrent: Promise<void> | undefined;
        try {
          await env.waitUntilBlocked(left, { operation: expiry });
          concurrent =
            operation === "join"
              ? processIntegrationDelivery(right.db, requiredId(joining))
              : f.press(right.db, value);
          void Promise.allSettled([concurrent]);
          await env.waitUntilBlocked(right, { operation: concurrent });
        } finally {
          release.release();
        }
        expect(
          (await Promise.allSettled([expiry, concurrent])).every((r) => r.status === "fulfilled"),
        ).toBe(true);
        await held;
        const live = await row(root.id);
        expect(live.reason).not.toBe("decision_expired");
        if (operation === "join") {
          expect(live.decisionState?.phase).toBe("awaiting");
          if (!live.decisionExpiresAt || !root.decisionExpiresAt)
            throw new Error("missing deadline");
          expect(live.decisionExpiresAt.getTime()).toBeGreaterThan(
            root.decisionExpiresAt.getTime(),
          );
          expect((await row(requiredId(joining))).decisionGroupId).toBe(root.id);
        } else expect(live.decisionState?.outcome?.kind).toBe("existing");
      } finally {
        f.dispose();
      }
    },
  );

  it("an edit committed during provider preparation invalidates the whole drain and its quote snapshot", async () => {
    const f = await fixture();
    try {
      const { first, root } = await readyGroup(f);
      await f.press(left.db, await f.token("existing"));
      const entered = barrier(),
        release = barrier();
      const original = f.client.usersInfo.bind(f.client);
      const spy = vi.spyOn(f.client, "usersInfo").mockImplementationOnce(async (user) => {
        entered.release();
        await release.wait;
        return original(user);
      });
      const preparing = processDecisionGroup(left.db, root.id);
      const observed = Promise.allSettled([preparing]);
      try {
        await entered.wait;
        const { assertSessionConnectionFree } = await import("../helpers/postgres");
        await assertSessionConnectionFree(left);
        const mutation = await f.admit("Newest prepared revision", {
          subject: first.message,
          remove: false,
        });
        await processIntegrationDelivery(right.db, mutation.id);
      } finally {
        release.release();
      }
      await observed;
      spy.mockRestore();
      await f.outboxPass();
      await runSlackCoreJobPass(right.db, createDecisionGroupJob(right.db), {
        now: new Date(Date.now() + 60_000),
      });
      await f.outboxPass();
      await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
        now: new Date(Date.now() + 120_000),
      });
      const taskId = (await row(root.id)).decisionState?.outcome?.taskId;
      if (!taskId) throw new Error("missing selected task");
      const mailbox = (await activeInputs(taskId)).filter((input) => input.deliveryId === first.id);
      expect(mailbox).toHaveLength(1);
      expect(mailbox[0]?.payload).toContain("Newest prepared revision");
      expect(mailbox[0]?.payload).not.toContain("First staged member");
      const quotes = await seed.db
        .select()
        .from(integrationOutbox)
        .where(
          and(
            eq(integrationOutbox.accountId, f.scaffold.accountId),
            sql`${integrationOutbox.idempotencyKey} LIKE 'dm-quote:%'`,
          ),
        )
        .orderBy(asc(integrationOutbox.createdAt));
      expect(JSON.stringify(quotes.at(-1)?.payload)).toContain("Newest prepared revision");
    } finally {
      f.dispose();
    }
  });

  it.each(["new", "existing"] as const)(
    "a document ref edited into the %s chooser during preparation grants natively without Canvas output",
    async (mode) => {
      const f = await fixture();
      try {
        const { createDocumentAsHuman } = await import("@/server/engine/documents");
        const {
          canvasSyncRequests,
          canvasImportRequests,
          documentBindings,
          documentBindingWork,
          integrationActionReceipts,
          taskAttachments,
        } = await import("@/server/db/schema");
        const { runCanvasMirrorLanes } = await import("../helpers/canvas-due-work");
        const { assertSessionConnectionFree } = await import("../helpers/postgres");
        const document = await createDocumentAsHuman(
          seed.db,
          { projectId: f.scaffold.projectId, userId: f.scaffold.userId },
          {
            placement: "library",
            title: "Preparation Library B",
            kind: "general",
            body: "Native document survives the chooser preparation retry",
            rationale: "Original-message provenance race fixture",
          },
        );
        const { first, root } = await readyGroup(f);
        await f.press(left.db, await f.token(mode));
        const entered = barrier(),
          release = barrier();
        const original = f.client.usersInfo.bind(f.client);
        const spy = vi.spyOn(f.client, "usersInfo").mockImplementationOnce(async (user) => {
          entered.release();
          await release.wait;
          return original(user);
        });
        const preparing = processDecisionGroup(left.db, root.id);
        const observed = Promise.allSettled([preparing]);
        const editedText = `Edited prepared request <${document.wire}|Library B>`;
        let mutationId: string;
        try {
          await entered.wait;
          await assertSessionConnectionFree(left);
          const mutation = await f.admit(editedText, { subject: first.message, remove: false });
          mutationId = mutation.id;
          await processIntegrationDelivery(right.db, mutation.id);
          const [source] = await seed.db
            .select({ inbox: integrationInbox })
            .from(integrationInboxDeliveries)
            .innerJoin(
              integrationInbox,
              eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
            )
            .where(eq(integrationInboxDeliveries.id, first.id));
          expect(source?.inbox.envelope.text).toBe("First staged member");
          expect(source?.inbox.envelope.text).not.toContain(document.wire);
          expect(
            await seed.db
              .select()
              .from(taskAttachments)
              .where(eq(taskAttachments.documentId, document.id)),
          ).toHaveLength(0);
        } finally {
          release.release();
          await observed;
          spy.mockRestore();
        }
        expect(await observed).toEqual([{ status: "fulfilled", value: undefined }]);
        await right.end();
        right = await env.session("dm-document-edit-restarted");
        f.restartIngress();
        await f.outboxPass();
        await runSlackCoreJobPass(right.db, createDecisionGroupJob(right.db), {
          now: new Date(Date.now() + 60_000),
        });
        await f.outboxPass();
        await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
          now: new Date(Date.now() + 120_000),
        });
        const taskId = (await row(root.id)).decisionState?.outcome?.taskId;
        if (!taskId) throw new Error("missing selected document task");
        const mailbox = (await activeInputs(taskId)).filter(
          (input) => input.deliveryId === first.id,
        );
        if (mode === "new") {
          const [materialized] = await seed.db.select().from(tasks).where(eq(tasks.id, taskId));
          expect(materialized).toMatchObject({ inboxDeliveryId: first.id });
          expect(materialized?.content).toContain("Edited prepared request");
          expect(materialized?.content).not.toContain("First staged member");
          expect(mailbox).toHaveLength(0);
        } else {
          expect(mailbox).toHaveLength(1);
          expect(mailbox[0]).toMatchObject({ taskId });
          expect(mailbox[0]?.payload).toContain("Edited prepared request");
          expect(mailbox[0]?.payload).not.toContain("First staged member");
        }
        expect(
          await seed.db
            .select()
            .from(taskAttachments)
            .where(
              and(eq(taskAttachments.taskId, taskId), eq(taskAttachments.documentId, document.id)),
            ),
        ).toEqual([
          expect.objectContaining({
            consumedRevisionId: document.revision.id,
            firstConsumedRevisionId: document.revision.id,
            grantedByUserId: f.scaffold.userId,
            revokedAt: null,
          }),
        ]);
        expect(
          await seed.db
            .select()
            .from(canvasSyncRequests)
            .where(eq(canvasSyncRequests.documentId, document.id)),
        ).toHaveLength(0);
        const beforeReplayInputs = await activeInputs(taskId);
        const beforeReplayPending = await seed.db
          .select({
            id: pendingAgentInputs.id,
            deliveryId: pendingAgentInputs.integrationDeliveryId,
            notificationId: pendingAgentInputs.notificationId,
            payload: pendingAgentInputs.payload,
          })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, taskId))
          .orderBy(asc(pendingAgentInputs.id));
        const beforeReplayGrants = await seed.db
          .select()
          .from(taskAttachments)
          .where(eq(taskAttachments.taskId, taskId))
          .orderBy(asc(taskAttachments.id));
        await processIntegrationDelivery(right.db, mutationId);
        await processDecisionGroup(right.db, root.id);
        await runCanvasMirrorLanes(seed.db, { clientFactory: () => f.client });
        await runCanvasMirrorLanes(seed.db, { clientFactory: () => f.client });
        expect(
          await seed.db
            .select()
            .from(canvasSyncRequests)
            .where(eq(canvasSyncRequests.documentId, document.id)),
        ).toHaveLength(0);
        expect(
          await seed.db
            .select()
            .from(canvasImportRequests)
            .where(eq(canvasImportRequests.projectId, f.scaffold.projectId)),
        ).toHaveLength(0);
        expect(
          await seed.db
            .select()
            .from(documentBindings)
            .where(eq(documentBindings.documentId, document.id)),
        ).toHaveLength(0);
        expect(
          await seed.db
            .select()
            .from(documentBindingWork)
            .where(eq(documentBindingWork.projectId, f.scaffold.projectId)),
        ).toHaveLength(0);
        expect(
          await seed.db
            .select()
            .from(integrationActionReceipts)
            .where(eq(integrationActionReceipts.projectId, f.scaffold.projectId)),
        ).toHaveLength(0);
        expect(f.client.calls.filter((call) => call.method.startsWith("canvases."))).toEqual([]);
        expect(JSON.stringify(f.client.callsTo("chat.postMessage"))).not.toContain(
          "slack.com/docs/",
        );
        expect(await activeInputs(taskId)).toEqual(beforeReplayInputs);
        expect(
          await seed.db
            .select({
              id: pendingAgentInputs.id,
              deliveryId: pendingAgentInputs.integrationDeliveryId,
              notificationId: pendingAgentInputs.notificationId,
              payload: pendingAgentInputs.payload,
            })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, taskId))
            .orderBy(asc(pendingAgentInputs.id)),
        ).toEqual(beforeReplayPending);
        expect(
          await seed.db
            .select()
            .from(taskAttachments)
            .where(eq(taskAttachments.taskId, taskId))
            .orderBy(asc(taskAttachments.id)),
        ).toEqual(beforeReplayGrants);
        expect(
          (await activeInputs(taskId)).filter((input) => input.deliveryId === first.id),
        ).toEqual(mailbox);
      } finally {
        f.dispose();
      }
    },
  );

  it("a deleted selected leader keeps its reservation while survivors materialize in sequence", async () => {
    const f = await fixture();
    try {
      const { first, second, root } = await readyGroup(f);
      await f.press(left.db, await f.token("new"));
      const target = (await row(root.id)).decisionState?.outcome?.taskId;
      if (!target) throw new Error("missing reserved task");
      const mutation = await f.admit("", { subject: first.message, remove: true });
      await processIntegrationDelivery(right.db, mutation.id);
      expect((await row(root.id)).decisionReserved).toBe(true);
      const third = await f.admit("Surviving ordered successor");
      await processIntegrationDelivery(left.db, third.id);
      await f.outboxPass();
      await runSlackCoreJobPass(left.db, createDecisionGroupJob(left.db), {
        now: new Date(Date.now() + 60_000),
      });
      await f.outboxPass();
      await runSlackCoreJobPass(right.db, createDecisionGroupJob(right.db), {
        now: new Date(Date.now() + 60_000),
      });
      expect((await row(first.id)).reason).toContain("deleted");
      expect((await row(second.id)).decision).toBe("created");
      expect((await row(second.id)).taskId).toBe(target);
      const mailbox = await seed.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.taskId, target))
        .orderBy(asc(taskInputMailbox.sequence));
      expect(mailbox.map((input) => input.deliveryId)).toEqual([third.id]);
      expect((await row(root.id)).decisionState?.drainedThrough).toBe(3);
    } finally {
      f.dispose();
    }
  });

  it.each(["completion", "channel-close"] as const)(
    "burst versus %s has no shared-key/task cycle in either winner order",
    async (operation) => {
      for (const order of ["burst-first", "lifecycle-first"] as const) {
        const f = await fixture();
        try {
          await f.send("Existing burst conversation");
          const [task] = await f.createdTasks();
          if (!task) throw new Error("missing task");
          await flushBackgroundWork();
          const [state] = await seed.db
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, task.id));
          expect(state).toMatchObject({ phase: "plan", cycle: 1 });
          if (state?.phase !== "plan") throw new Error("missing started task state");
          const fromPhase = state.phase;
          const burst = await f.admit("Concurrent burst followup");
          const [channel] = await seed.db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.taskId, task.id));
          if (!channel) throw new Error("missing channel");
          const entered = barrier(),
            release = barrier();
          const holding = keeper.db.transaction(async (tx) => {
            await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("no key update");
            entered.release();
            await release.wait;
          });
          const held = Promise.allSettled([holding]);
          await entered.wait;
          const before = await deadlockCount(env, [left, right]);
          const lifecycle = (session: PostgresSession) =>
            operation === "channel-close"
              ? session.db.transaction((tx) => closeTaskChannel(tx, channel.id, "channel_archived"))
              : runGuardedTerminalCommand(session.db, {
                  taskId: task.id,
                  commandId: randomUUID(),
                  ingress: "browser",
                  actionOwner: { ownerKind: "task", ownerId: null },
                  expectedRevision: state.lifecycleVersion,
                  expectedCycle: state.cycle,
                  proposal: {
                    type: "close",
                    fromPhase,
                    closure: { outcome: "success", cause: "user" },
                  },
                });
          const one =
            order === "burst-first"
              ? processIntegrationDelivery(left.db, burst.id)
              : lifecycle(left);
          void Promise.allSettled([one]);
          let two: ReturnType<typeof lifecycle> | Promise<void> | undefined;
          try {
            await env.waitUntilBlocked(left, { operation: one });
            two =
              order === "burst-first"
                ? lifecycle(right)
                : processIntegrationDelivery(right.db, burst.id);
            void Promise.allSettled([two]);
            await env.waitUntilBlocked(right, { operation: two });
          } finally {
            release.release();
          }
          const outcomes = await Promise.allSettled([one, two]);
          await held;
          expect(outcomes.every((result) => result.status === "fulfilled")).toBe(true);
          expect(await deadlockCount(env, [left, right])).toBe(before);
          const claims = await seed.db
            .select()
            .from(taskSubscriptions)
            .where(
              and(
                eq(taskSubscriptions.taskId, task.id),
                eq(taskSubscriptions.keyScope, "decision-group"),
              ),
            );
          expect(claims[0]?.hardExpiresAt?.getTime()).toBe(task.createdAt.getTime() + 90_000);
          expect((await row(burst.id)).claimToken).toBeNull();
        } finally {
          f.dispose();
        }
      }
    },
  );

  it("completion and reopen preserve the original burst ceiling and ordinary thread TTL", async () => {
    const f = await fixture();
    try {
      await f.send("Conversation with immutable burst ceiling");
      const [task] = await f.createdTasks();
      if (!task) throw new Error("missing task");
      const startedAgent = await f.startTask(task.id);
      const { taskStates } = await import("@/server/db/schema");
      const [state] = await seed.db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      if (!state || state.phase === "closed") throw new Error("task not open");
      const result = await runGuardedTerminalCommand(seed.db, {
        taskId: task.id,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: state.phase,
          closure: { outcome: "success", cause: "user" },
        },
      });
      expect(result).toBeTruthy();
      const { agents, taskEffects } = await import("@/server/db/schema");
      const [owner] = await seed.db.select().from(agents).where(eq(agents.id, startedAgent.id));
      if (!owner?.lastLifecycleEventId || !owner.turnIncarnationId)
        throw new Error("missing runtime owner");
      const { appendAndProjectAgentLifecycle } = await import("@/server/lifecycle/projector");
      await seed.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.id,
          agentId: owner.id,
          previousLifecycleEventId: owner.lastLifecycleEventId,
          dedupeKey: `dm-exit:${randomUUID()}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: owner.id,
            runtimeId: f.runtimeId,
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId ?? "",
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      await seed.db
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(eq(taskEffects.taskId, task.id));
      const before = await seed.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, task.id));
      const hard = before.find((claim) => claim.keyScope === "decision-group")?.hardExpiresAt;
      if (!hard) throw new Error("missing hard ceiling");
      expect(
        before.find((claim) => claim.keyScope !== "decision-group")?.expiresAt?.getTime(),
      ).toBeGreaterThan(hard.getTime());
      const source = await scaffoldTask(seed.db, {
        accountId: f.scaffold.accountId,
        userId: f.scaffold.userId,
      });
      const ref = formatTaskRef(source.projectSlug, source.taskNumber);
      const pins = () =>
        seed.db
          .select()
          .from(taskAttachments)
          .where(and(eq(taskAttachments.taskId, task.id), eq(taskAttachments.kind, "task")));
      const follow = await f.send(`Reopen inside original burst window and use ${ref}`);
      expect(await pins()).toEqual([]);
      expect(
        (await seed.db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0]?.phase,
      ).toBe("closed");
      await f.outboxPass();
      await processDecisionGroup(left.db, (await row(follow.id)).decisionGroupId ?? follow.id);
      const reopenedDelivery = await row(follow.id);
      expect(await pins()).toEqual([
        expect.objectContaining({
          retentionSourceTaskId: source.taskId,
          independent: true,
        }),
      ]);
      expect({
        taskId: reopenedDelivery.taskId,
        reason: reopenedDelivery.reason,
        trace: reopenedDelivery.routingTrace,
      }).toMatchObject({ taskId: task.id });
      const reopened = await seed.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, task.id));
      expect(reopened.find((claim) => claim.keyScope === "decision-group")?.hardExpiresAt).toEqual(
        hard,
      );
      const clock = await import("@/server/scheduler/due-work-time");
      const spy = vi.spyOn(clock, "dueWorkTime").mockResolvedValue(new Date(hard.getTime() + 1));
      try {
        const after = await f.send("Separate thought after the fixed burst deadline");
        expect((await row(after.id)).status).toBe("awaiting_decision");
        expect((await row(after.id)).taskId).toBeNull();
      } finally {
        spy.mockRestore();
      }
    } finally {
      f.dispose();
    }
  });

  it("concurrent identity-only intents and repeated mapping wake settle once without task activation", async () => {
    const f = await fixture(false);
    try {
      const { requestSlackIdentityLink } =
        await import("@/server/integrations/slack/identity-intake");
      const { withSlackRoutingClientFactory } =
        await import("@/server/integrations/slack/routing-provider");
      const request = (session: PostgresSession, origin: "home" | "link") =>
        withSlackRoutingClientFactory(
          () => f.client,
          () =>
            requestSlackIdentityLink(
              session.db,
              f.installation,
              { user: { id: SLACK_CORE.humanUserId }, trigger_id: origin },
              origin,
            ),
        );
      const results = await Promise.allSettled([request(left, "home"), request(right, "link")]);
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);
      expect(
        await seed.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.accountId, f.scaffold.accountId)),
      ).toHaveLength(1);
      const { seedExternalIdentity } = await import("../helpers/slack");
      await seedExternalIdentity(seed.db, f.scaffold, {
        externalUserId: SLACK_CORE.humanUserId,
        workspaceId: SLACK_CORE.workspaceId,
      });
      const { resumeSlackIdentityHolds } =
        await import("@/server/integrations/slack/identity-holds");
      const key = {
        accountId: f.scaffold.accountId,
        provider: "slack" as const,
        externalWorkspaceId: SLACK_CORE.workspaceId,
        externalUserId: SLACK_CORE.humanUserId,
      };
      await Promise.all([
        resumeSlackIdentityHolds(left.db, key),
        resumeSlackIdentityHolds(right.db, key),
      ]);
      await f.inboxPass(new Date(Date.now() + 60_000));
      const rows = await seed.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.accountId, f.scaffold.accountId));
      expect(rows).toHaveLength(2);
      expect(
        rows.map((r) => ({
          status: r.status,
          reason: r.reason,
          taskId: r.taskId,
          trace: r.routingTrace,
        })),
      ).toEqual([
        expect.objectContaining({ status: "settled", reason: "identity_linked", taskId: null }),
        expect.objectContaining({ status: "settled", reason: "identity_linked", taskId: null }),
      ]);
      expect(await f.createdTasks()).toHaveLength(0);
    } finally {
      f.dispose();
    }
  });
});
