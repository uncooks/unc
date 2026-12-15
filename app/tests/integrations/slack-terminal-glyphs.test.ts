import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { ChannelStatusPresentation, ChannelStatusSnapshot } from "@/server/db/json-types";
import {
  agents,
  integrationOutbox,
  integrationStatusRefreshes,
  taskChannels,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { createSlackOutbound } from "@/server/integrations/slack/outbox-handlers";
import {
  markChannelAddressedAnswered,
  refreshChannelStatusSnapshots,
} from "@/server/integrations/outbound/status-snapshot";
import {
  BEFORE_SETTLE_TIMEOUT_MS,
  createIntegrationOutboxDispatchJob,
} from "@/server/integrations/outbound/processor";
import {
  runGuardedTerminalCommand,
  runGuardedReopenCommand,
} from "@/server/task-state/terminal-writers";
import { resolveTaskState } from "@/server/task-state/resolve";
import type { TaskClosure } from "@/lib/task-state/axes";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackIntegration, withClaimedOutboxRow } from "../helpers/slack";
import {
  createSlackCoreOffers,
  createSlackCoreHarness,
  runSlackCoreJobPass,
  slackCoreMessage,
  requireFixtureValue as required,
  SLACK_CORE,
} from "../helpers/slack-core";
import { isJsonObject } from "@/lib/json-value";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  createFakeSlackClient,
  type FakeSlackWriteOutcome,
  type FakeSlackOptions,
} from "../helpers/fake-slack";

async function fixture(options: FakeSlackOptions = {}) {
  const database = await createTestDatabase();
  const { db } = database;
  const s = await scaffoldTask(db, { taskStatus: "running" });
  const integration = await seedSlackIntegration(db, s);
  const snapshot: ChannelStatusSnapshot = {
    phase: "execute",
    outcome: null,
    activity: "working",
    messageText: null,
    targets: [
      { messageId: "1.1", role: "origin", answered: false, state: "working" },
      { messageId: "1.2", role: "addressed", answered: false, state: "queued" },
    ],
    composer: null,
  };
  const [storedChannel] = await db
    .insert(taskChannels)
    .values({
      taskId: s.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: randomUUID(),
      coordinates: { installationId: integration.integration.id, channel: "C1", thread_ts: "1.0" },
      statusSnapshot: snapshot,
    })
    .returning();
  if (!storedChannel) throw new Error("channel missing");
  const channel = storedChannel;
  await db
    .update(tasks)
    .set({ integrationOriginChannelKey: channel.logicalKey })
    .where(eq(tasks.id, s.taskId));
  const client = createFakeSlackClient(options);
  const outbound = createSlackOutbound(() => client);
  async function refresh() {
    await db.transaction((tx) => refreshChannelStatusSnapshots(tx, s.taskId));
  }
  async function latest() {
    const [op] = await db
      .select()
      .from(integrationOutbox)
      .where(and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "status")))
      .orderBy(desc(integrationOutbox.lifecycleSeq))
      .limit(1);
    if (!op) throw new Error("status op missing");
    return op;
  }
  async function apply(input?: typeof integrationOutbox.$inferSelect) {
    return withClaimedOutboxRow(db, input ?? (await latest()), (op) =>
      outbound.handlers.status.dispatch(
        op,
        {
          subject: "task_channel",
          accountId: s.accountId,
          projectId: s.projectId,
          channelRow: channel,
          outboxRow: op,
        },
        { db, signal: new AbortController().signal, checkpoint: () => Promise.resolve() },
      ),
    );
  }
  async function close(closure: TaskClosure) {
    const state = await resolveTaskState(db, s.taskId);
    if (!state) throw new Error("state missing");
    await runGuardedTerminalCommand(db, {
      taskId: s.taskId,
      commandId: randomUUID(),
      expectedRevision: state.revision,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: { type: "close", fromPhase: "execute", closure },
      ...(closure.outcome === "error" ? { failureReason: "ran out of disk" } : {}),
    });
  }
  return { ...database, s, integration, channel, client, snapshot, latest, refresh, apply, close };
}

describe("core channel status terminal glyphs", () => {
  it("keeps the initial origin queued when the task projection does not exist yet", async () => {
    const f = await fixture();
    try {
      const { taskStates } = await import("@/server/db/schema");
      const { completeChannelStatusSnapshot } =
        await import("@/server/integrations/outbound/status-snapshot");
      await f.db.delete(taskStates).where(eq(taskStates.taskId, f.s.taskId));
      await f.db.update(agents).set({ state: "unknown" }).where(eq(agents.taskId, f.s.taskId));
      const target = {
        messageId: "1.1",
        role: "origin" as const,
        answered: false,
        state: "queued" as const,
      };
      const snapshot = await f.db.transaction((tx) =>
        completeChannelStatusSnapshot(tx, {
          ...f.channel,
          statusSnapshot: { ...f.snapshot, targets: [target] },
        }),
      );
      expect(snapshot).toMatchObject({
        phase: "setup",
        outcome: null,
        activity: "queued",
        targets: [target],
        composer: null,
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    [{ outcome: "success", cause: "user" }, []],
    [{ outcome: "abandoned", cause: "user" }, []],
    [{ outcome: "error", cause: "agent_exit" }, ["x"]],
  ] as const)("converges terminal %j and clears addressed receipts", async (closure, glyphs) => {
    const f = await fixture();
    try {
      await f.refresh();
      await f.apply();
      await f.close(closure);
      await f.apply();
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual(glyphs);
      expect([...(f.client.reactions.get("C1:1.2") ?? [])]).toEqual([]);
      const [op] = await f.db
        .select()
        .from(integrationOutbox)
        .where(
          and(eq(integrationOutbox.channelId, f.channel.id), eq(integrationOutbox.op, "status")),
        )
        .orderBy(desc(integrationOutbox.lifecycleSeq))
        .limit(1);
      expect(op?.payload).toMatchObject({
        op: "status",
        snapshot: { phase: "closed", outcome: closure.outcome },
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a delayed working writer reads the newest closed snapshot", async () => {
    const f = await fixture();
    try {
      await f.refresh();
      const working = await f.latest();
      await f.close({ outcome: "abandoned", cause: "user" });
      await f.apply(working);
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("partial reaction failure converges the complete newest diff on retry", async () => {
    const f = await fixture({ reactionsAddErrors: ["timeout"] });
    try {
      await f.refresh();
      expect(await f.apply()).toMatchObject({
        ambiguous: true,
        external: {
          admission: { key: { workKind: "slack_outbox:reactions.add" } },
          failure: { disposition: "transient", errorClass: "timeout" },
        },
      });
      await f.close({ outcome: "error", cause: "agent_exit" });
      expect(await f.apply()).toMatchObject({ sent: true });
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual(["x"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("held older HTTP outcome is repaired by the newest snapshot", async () => {
    let entered: () => void = () => {
      throw new Error("barrier not initialized");
    };
    let release: () => void = () => {
      throw new Error("barrier not initialized");
    };
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let once = true;
    const f = await fixture({
      afterReaction: async (call) => {
        if (once && call.method === "add") {
          once = false;
          entered();
          await held;
        }
      },
    });
    try {
      await f.refresh();
      const older = f.apply();
      await reached;
      await f.close({ outcome: "abandoned", cause: "user" });
      await f.apply();
      release();
      await older;
      await f.apply();
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual([]);
      expect([...(f.client.reactions.get("C1:1.2") ?? [])]).toEqual([]);
    } finally {
      release();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a next-cycle reopen clears the failed glyph without replaying the closed phase", async () => {
    const f = await fixture();
    try {
      await f.close({ outcome: "error", cause: "agent_exit" });
      const failed = await f.latest();
      await f.apply(failed);
      const state = await resolveTaskState(f.db, f.s.taskId);
      if (!state) throw new Error("state missing");
      await runGuardedReopenCommand(f.db, {
        taskId: f.s.taskId,
        terminalEventId: state.transitionId,
        commandId: randomUUID(),
        expectedRevision: state.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "execute" },
      });
      await f.db.update(agents).set({ state: "working" }).where(eq(agents.taskId, f.s.taskId));
      await f.refresh();
      await f.apply(failed);
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual(["eyes"]);
      const [channel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      expect(channel?.statusSnapshot?.phase).toBe("execute");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("core composer and addressed status demand", () => {
  it("settings-only policy change keeps send authority and commits a leaf demand without rebinding", async () => {
    const {
      accountIntegrations,
      projectIntegrations,
      integrationStatusRefreshes,
      integrationChannelRebinds,
    } = await import("@/server/db/schema");
    const { updateSlackBindingPolicy } =
      await import("@/server/integrations/slack/provider-storage");
    const { acquireOutboxSendAuthority, prepareOutboxAccountAuthority } =
      await import("@/server/integrations/outbound/processor");
    const f = await fixture();
    try {
      const [binding] = await f.db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.projectId, f.s.projectId));
      const [installation] = binding
        ? await f.db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, binding.accountIntegrationId))
        : [];
      if (!binding || !installation) throw new Error("binding missing");
      await f.db
        .update(taskChannels)
        .set({
          accessRevision: installation.accessRevision,
          bindingRevision: binding.bindingRevision,
        })
        .where(eq(taskChannels.id, f.channel.id));
      await f.refresh();
      const op = await f.latest();
      const [channel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      if (!channel) throw new Error("channel missing");
      const destination = {
        subject: "task_channel" as const,
        accountId: f.s.accountId,
        projectId: f.s.projectId,
        channelRow: channel,
        outboxRow: op,
      };
      await f.db.transaction(async (tx) => {
        await prepareOutboxAccountAuthority(tx, op);
        return acquireOutboxSendAuthority(tx, destination);
      });
      await f.apply(op);
      await f.db
        .delete(integrationStatusRefreshes)
        .where(eq(integrationStatusRefreshes.taskId, f.s.taskId));
      expect(
        await updateSlackBindingPolicy(
          f.db,
          {
            accountIntegrationId: installation.id,
            accountId: f.s.accountId,
            lifecycleRevision: installation.lifecycleRevision,
            accessRevision: installation.accessRevision,
            bindingId: binding.id,
            bindingRevision: binding.bindingRevision,
            projectId: f.s.projectId,
          },
          { taskNotificationsEnabled: false },
        ),
      ).toMatchObject({
        changed: true,
        bindingRevision: binding.bindingRevision,
        settingsRevision: binding.settingsRevision + 1,
      });
      expect(
        await f.db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, f.s.taskId)),
      ).toHaveLength(1);
      await f.db.transaction(async (tx) => {
        await prepareOutboxAccountAuthority(tx, op);
        return acquireOutboxSendAuthority(tx, destination);
      });
      expect(await f.db.select().from(integrationChannelRebinds)).toHaveLength(0);
      const [unchanged] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      expect(unchanged?.bindingRevision).toBe(binding.bindingRevision);
      expect(unchanged?.statusSnapshot).toEqual(channel.statusSnapshot);
      const { materializeChannelStatusRefresh } =
        await import("@/server/integrations/outbound/status-refresh");
      await materializeChannelStatusRefresh(f.db, f.s.taskId);
      await f.apply();
      await f.apply(op);
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual([]);
      expect([...(f.client.reactions.get("C1:1.2") ?? [])]).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("settings-only policy disable clears a signed unchecked-origin receipt without lifecycle text", async () => {
    const { db, pglite } = await createTestDatabase();
    const { integrationStatusRefreshes, projectIntegrations } = await import("@/server/db/schema");
    const { updateSlackBindingPolicy } =
      await import("@/server/integrations/slack/provider-storage");
    const { materializeChannelStatusRefresh } =
      await import("@/server/integrations/outbound/status-refresh");
    const f = await createSlackCoreHarness(db);
    try {
      await f.publishSeed("mention", { channels: [{ triggerOrigin: true, result: false }] });
      const message = slackCoreMessage();
      f.seedRemoteMessage(message);
      expect((await f.receive(message)).status).toBe(200);
      await f.inboxPass();
      const task = required((await f.createdTasks())[0]);
      const [channel] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, task.id));
      expect(channel?.result).toBe(false);
      await f.outboxPass();
      const receiptKey = `${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`;
      expect([...(f.client.reactions.get(receiptKey) ?? [])]).toEqual(["hourglass_flowing_sand"]);
      await flushBackgroundWork();
      const baseline = required(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0],
      );
      expect(baseline).toMatchObject({
        taskId: task.id,
        cycle: 1,
        phase: "plan",
        outcome: null,
        closureCause: null,
        planGate: "authoring",
        assessMode: "none",
        pausedAt: null,
        pausedBy: null,
        lastLifecycleSubjectKind: "task",
      });
      expect(baseline.lifecycleVersion).toBeGreaterThan(1);
      expect(baseline.lastLifecycleEventId).not.toBe("");
      const [binding] = await db
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, f.binding.bindingId ?? ""));
      if (!binding) throw new Error("binding missing");
      await updateSlackBindingPolicy(
        db,
        {
          accountIntegrationId: f.installation.id,
          accountId: f.scaffold.accountId,
          lifecycleRevision: f.installation.lifecycleRevision,
          accessRevision: f.installation.accessRevision,
          bindingId: binding.id,
          bindingRevision: binding.bindingRevision,
          projectId: task.projectId,
        },
        { taskNotificationsEnabled: false },
      );
      expect(
        await db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, task.id)),
      ).toHaveLength(1);
      await materializeChannelStatusRefresh(db, task.id);
      for (let pass = 0; pass < 5; pass++) await f.outboxPass();
      expect(
        await db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, task.id)),
      ).toHaveLength(0);
      expect([...(f.client.reactions.get(receiptKey) ?? [])]).toEqual([]);
      expect(f.client.callsTo("reactions.remove").map((call) => call.args)).toContainEqual(
        expect.objectContaining({
          channel: SLACK_CORE.channelId,
          timestamp: SLACK_CORE.rootTs,
          name: "hourglass_flowing_sand",
        }),
      );
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
      expect((await db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0]).toEqual(
        baseline,
      );
      const [refreshed] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, channel?.id ?? ""));
      expect(refreshed?.statusSnapshot).toMatchObject({
        phase: baseline.phase,
        messageText: null,
        targets: [
          expect.objectContaining({
            messageId: SLACK_CORE.rootTs,
            role: "origin",
            answered: false,
          }),
        ],
      });
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("respects the destination binding notification policy", async () => {
    const { slackProjectBindingSettings } = await import("@/server/db/schema");
    const f = await fixture();
    try {
      await f.db
        .update(slackProjectBindingSettings)
        .set({ taskNotificationsEnabled: false })
        .where(eq(slackProjectBindingSettings.projectId, f.s.projectId));
      await f.refresh();
      await f.apply();
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual([]);
      expect([...(f.client.reactions.get("C1:1.2") ?? [])]).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("does not materialize public roots for automatic status on a DM-origin task", async () => {
    const { tasks } = await import("@/server/db/schema");
    const f = await fixture();
    try {
      await f.db
        .update(tasks)
        .set({
          integrationOriginChannelKey: "dm-origin",
          automaticResultChannelKey: "dm-origin",
        })
        .where(eq(tasks.id, f.s.taskId));
      const installationId = f.channel.coordinates.installationId;
      if (typeof installationId !== "string") throw new Error("installation missing");
      await f.db
        .update(taskChannels)
        .set({ kind: "channel", coordinates: { installationId, channel: "C_PUBLIC" } })
        .where(eq(taskChannels.id, f.channel.id));
      await f.refresh();
      expect(
        await f.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.channelId, f.channel.id)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    "a confirmed older reply only answers its frozen targets, lost response=%s, legacy payload=%s",
    async (lost, legacy) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const outcomes: FakeSlackWriteOutcome[] = [];
        const f = await createSlackCoreOffers(db, {
          fake: { postOutcomes: outcomes, trackPostedMessages: true },
        });
        await f.drain();
        const read = async () =>
          required(
            (await db.select().from(taskChannels).where(eq(taskChannels.id, f.channel.id)))[0],
          );
        const snapshot = required((await read()).statusSnapshot);
        snapshot.targets.push({
          messageId: "1800000001.000100",
          role: "addressed",
          answered: false,
          state: "working",
        });
        await db
          .update(taskChannels)
          .set({ statusSnapshot: snapshot })
          .where(eq(taskChannels.id, f.channel.id));
        outcomes.push(
          ...Array.from({ length: f.client.callsTo("chat.postMessage").length }, () => ({
            kind: "success" as const,
          })),
          lost ? { kind: "applied_then_timeout" } : { kind: "success" },
        );
        const op = await db.transaction((tx) =>
          enqueueOutboxOp(tx, {
            subject: { taskId: f.task.id, channelId: f.channel.id },
            op: "post",
            payload: { op: "post", text: "Answer to A" },
            actor: { kind: "agent", agentId: f.agent.id },
            idempotencyKey: "old-answer",
          }),
        );
        expect(op.payload).toMatchObject({
          addressedMessageIds: [SLACK_CORE.rootTs, "1800000001.000100"],
        });
        if (legacy)
          await db
            .update(integrationOutbox)
            .set({ payload: { op: "post", text: "Answer to A" } })
            .where(eq(integrationOutbox.id, op.id));
        if (lost) {
          await f.outboxPass();
          expect(
            (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id)))[0]
              ?.status,
          ).toBe("unconfirmed");
        }
        const withB = required((await read()).statusSnapshot);
        withB.targets.push({
          messageId: "1800000002.000100",
          role: "addressed",
          answered: false,
          state: "queued",
        });
        await db
          .update(taskChannels)
          .set({ statusSnapshot: withB })
          .where(eq(taskChannels.id, f.channel.id));
        if (lost) {
          f.client.conversationsReplies = () =>
            Promise.resolve({
              messages: [
                {
                  ts: "1800000001.000101",
                  thread_ts: SLACK_CORE.rootTs,
                  bot_id: "BCORE",
                  metadata: {
                    event_type: "unc_outbox",
                    event_payload: { marker: op.marker ?? op.idempotencyKey },
                  },
                },
              ],
              nextCursor: null,
            });
          await f.reconcilePass();
        } else await f.outboxPass();
        expect(
          (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id)))[0]
            ?.status,
        ).toBe("sent");
        const targets = required((await read()).statusSnapshot).targets;
        expect(targets.find((target) => target.messageId === SLACK_CORE.rootTs)).toMatchObject({
          answered: !legacy,
        });
        expect(targets.find((t) => t.messageId === "1800000001.000100")).toMatchObject({
          answered: !legacy,
        });
        expect(targets.find((t) => t.messageId === "1800000002.000100")).toMatchObject({
          answered: false,
          state: "queued",
        });
      } finally {
        setSlackRoutingClientFactory();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("an agent post carried by a new DM root retains the same frozen answer coverage", async () => {
    const f = await fixture();
    try {
      await f.db
        .update(taskChannels)
        .set({
          kind: "dm",
          coordinates: { installationId: f.integration.integration.id, channel: "D1" },
          privacy: "private",
          ownerUserId: f.s.userId,
        })
        .where(eq(taskChannels.id, f.channel.id));
      const root = await f.db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: f.s.taskId, channelId: f.channel.id },
          op: "post",
          payload: { op: "post", text: "Answer" },
          actor: { kind: "agent", agentId: f.s.coordinator.id },
          idempotencyKey: "root-answer",
        }),
      );
      expect(root).toMatchObject({
        op: "create_root",
        payload: { addressedMessageIds: ["1.1", "1.2"] },
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("only a confirmed agent post clears addressed receipts through a neutral fact", async () => {
    const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
    const { markChannelAddressedAnswered } =
      await import("@/server/integrations/outbound/status-snapshot");
    const f = await fixture();
    try {
      await f.db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: f.s.taskId, channelId: f.channel.id },
          op: "post",
          payload: { op: "post", text: "Answer" },
          actor: { kind: "agent", agentId: f.s.coordinator.id },
          idempotencyKey: "answered",
        }),
      );
      const [queuedChannel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      expect(
        queuedChannel?.statusSnapshot?.targets.find((target) => target.role === "addressed")
          ?.answered,
      ).toBe(false);
      await f.db.transaction((tx) => markChannelAddressedAnswered(tx, f.channel.id, ["1.2"]));
      const [channel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      expect(
        channel?.statusSnapshot?.targets.find((target) => target.role === "addressed")?.answered,
      ).toBe(true);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("scoped DM composer expiry and lifecycle departure both clear, never refresh", async () => {
    const { demandChannelComposer } =
      await import("@/server/integrations/outbound/status-snapshot");
    const f = await fixture();
    try {
      await f.db
        .update(taskChannels)
        .set({ kind: "dm", privacy: "private", ownerUserId: f.s.userId })
        .where(eq(taskChannels.id, f.channel.id));
      await f.db.update(agents).set({ state: "working" }).where(eq(agents.taskId, f.s.taskId));
      // The destination snapshot is a DM too; the logical route's live privacy owns the demand.
      f.channel.kind = "dm";
      f.channel.privacy = "private";
      f.channel.ownerUserId = f.s.userId;
      await f.db.transaction((tx) =>
        demandChannelComposer(tx, {
          taskId: f.s.taskId,
          channelId: f.channel.id,
          text: "is checking the result",
        }),
      );
      await f.apply();
      expect(f.client.composerStatuses.get("C1:1.0")).toBe("is checking the result");
      const [channel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      if (!channel?.statusSnapshot?.composer) throw new Error("composer missing");
      await f.db
        .update(taskChannels)
        .set({
          statusSnapshot: {
            ...channel.statusSnapshot,
            composer: { ...channel.statusSnapshot.composer, expiresAt: new Date(0).toISOString() },
          },
        })
        .where(eq(taskChannels.id, f.channel.id));
      await f.apply();
      expect(f.client.composerStatuses.get("C1:1.0")).toBe("");
      await f.close({ outcome: "abandoned", cause: "user" });
      await f.apply();
      expect(f.client.composerStatuses.get("C1:1.0")).toBe("");
      await expect(
        f.db.transaction((tx) =>
          demandChannelComposer(tx, {
            taskId: f.s.taskId,
            channelId: f.channel.id,
            text: "is working",
          }),
        ),
      ).rejects.toThrow("composer_unavailable");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("projector leaf status refresh demand", () => {
  it("materializes a committed demand under the task prefix and consumes it", async () => {
    const { integrationStatusRefreshes } = await import("@/server/db/schema");
    const { requestChannelStatusRefresh, materializeChannelStatusRefresh } =
      await import("@/server/integrations/outbound/status-refresh");
    const f = await fixture();
    try {
      await requestChannelStatusRefresh(f.db, f.s.taskId);
      await f.close({ outcome: "error", cause: "agent_exit" });
      await materializeChannelStatusRefresh(f.db, f.s.taskId);
      expect(await f.db.select().from(integrationStatusRefreshes)).toEqual([]);
      expect((await f.latest()).payload).toMatchObject({
        op: "status",
        snapshot: { phase: "closed", activity: "failed" },
      });
      await f.apply();
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual(["x"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("rolls back leaf demand with its lifecycle owner and removes orphan demands", async () => {
    const { integrationStatusRefreshes } = await import("@/server/db/schema");
    const { requestChannelStatusRefresh, materializeChannelStatusRefresh } =
      await import("@/server/integrations/outbound/status-refresh");
    const f = await fixture();
    try {
      await materializeChannelStatusRefresh(f.db, f.s.taskId);
      await expect(
        f.db.transaction(async (tx) => {
          await requestChannelStatusRefresh(tx, f.s.taskId);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await f.db.select().from(integrationStatusRefreshes)).toEqual([]);
      await requestChannelStatusRefresh(f.db, "missing-task");
      await materializeChannelStatusRefresh(f.db, "missing-task");
      expect(await f.db.select().from(integrationStatusRefreshes)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("owner channel status settlement", () => {
  async function statusOps(db: AppDb | Tx, channelId: string) {
    return db
      .select()
      .from(integrationOutbox)
      .where(and(eq(integrationOutbox.channelId, channelId), eq(integrationOutbox.op, "status")))
      .orderBy(desc(integrationOutbox.lifecycleSeq));
  }

  it("flushes one final-state status op per eligible channel after the whole commit body", async () => {
    const f = await fixture();
    try {
      const [quiet] = await f.db
        .insert(taskChannels)
        .values({
          taskId: f.s.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: randomUUID(),
          result: false,
          coordinates: {
            installationId: f.integration.integration.id,
            channel: "C2",
            thread_ts: "2.0",
          },
        })
        .returning();
      if (!quiet) throw new Error("quiet channel missing");
      await f.db.update(agents).set({ state: "idle" }).where(eq(agents.taskId, f.s.taskId));
      const before = (await statusOps(f.db, f.channel.id)).length;

      await f.db.transaction(async (raw) => {
        const tx = raw as Tx;
        for (const payload of ["first", "second"])
          await insertPendingAgentInput(
            tx,
            {
              kind: "review_notice",
              id: ulid(),
              taskId: f.s.taskId,
              targetAgentId: f.s.coordinator.id,
              payload,
            },
            { emit: { kind: "review_notice" } },
          );
        // Nothing is enqueued inline: the settlement runs once, before commit.
        expect((await statusOps(tx, f.channel.id)).length).toBe(before);
        await tx
          .update(agents)
          .set({ state: "working", stopReason: null })
          .where(eq(agents.id, f.s.coordinator.id));
      });

      const ops = await statusOps(f.db, f.channel.id);
      expect(ops).toHaveLength(before + 1);
      expect(ops[0]?.payload).toMatchObject({ op: "status", snapshot: { activity: "working" } });
      expect(await statusOps(f.db, quiet.id)).toEqual([]);

      await expect(
        f.db.transaction(async (raw) => {
          const tx = raw as Tx;
          await insertPendingAgentInput(
            tx,
            {
              kind: "review_notice",
              id: ulid(),
              taskId: f.s.taskId,
              targetAgentId: f.s.coordinator.id,
              payload: "x",
            },
            { emit: { kind: "review_notice" } },
          );
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await statusOps(f.db, f.channel.id)).toHaveLength(before + 1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("task-channel access revision repair", () => {
  async function ready(f: Awaited<ReturnType<typeof fixture>>) {
    const { taskChannels, integrationStatusRefreshes } = await import("@/server/db/schema");
    const { setSlackRoutingClientFactory } =
      await import("@/server/integrations/slack/routing-provider");
    setSlackRoutingClientFactory(() => f.client);
    await f.db
      .update(taskChannels)
      .set({
        accessRevision: f.integration.integration.accessRevision,
        bindingRevision: f.integration.binding.bindingRevision,
      })
      .where(eq(taskChannels.id, f.channel.id));
    await f.db
      .delete(integrationStatusRefreshes)
      .where(eq(integrationStatusRefreshes.taskId, f.s.taskId));
  }
  async function post(f: Awaited<ReturnType<typeof fixture>>, key: string) {
    const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
    return f.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.s.taskId, channelId: f.channel.id },
        op: "post",
        payload: { op: "post", text: key },
        actor: { kind: "agent", agentId: f.s.coordinator.id },
        idempotencyKey: key,
      }),
    );
  }
  async function dispatch(f: Awaited<ReturnType<typeof fixture>>) {
    const { createIntegrationOutboxDispatchJob } =
      await import("@/server/integrations/outbound/processor");
    const job = createIntegrationOutboxDispatchJob(f.db);
    for (const op of await job.claim(f.db, { limit: 50 })) await job.run(op);
  }
  async function current(f: Awaited<ReturnType<typeof fixture>>) {
    const [channel] = await f.db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, f.channel.id));
    if (!channel) throw new Error("channel missing");
    return channel;
  }
  async function bump(f: Awaited<ReturnType<typeof fixture>>, disable = false) {
    const { projectIntegrations } = await import("@/server/db/schema");
    const { requestBindingChannelRebind } =
      await import("@/server/integrations/outbound/channel-rebind-demand");
    await f.db.transaction(async (tx) => {
      const { lockSlackAccountIntegration } =
        await import("@/server/integrations/slack/provider-storage");
      await lockSlackAccountIntegration(tx, f.integration.integration.id);
      await tx
        .update(projectIntegrations)
        .set({
          bindingRevision: f.integration.binding.bindingRevision + 1,
          ...(disable ? { disabledAt: new Date(), disabledReason: "access_revoked" as const } : {}),
        })
        .where(eq(projectIntegrations.id, f.integration.binding.id));
      await requestBindingChannelRebind(tx, f.integration.binding.id, { disableBinding: disable });
    });
  }
  async function sweep(f: Awaited<ReturnType<typeof fixture>>) {
    const { materializeChannelRebind } =
      await import("@/server/integrations/outbound/channel-rebind");
    await materializeChannelRebind(f.db, f.integration.binding.id);
  }

  it("rebinds a continuously authorized destination and converges status without duplicating its send", async () => {
    const f = await fixture();
    try {
      await ready(f);
      const before = await post(f, "old-authority");
      await bump(f);
      await dispatch(f);
      const [refused] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, before.id));
      expect(refused).toMatchObject({ status: "sent", lastErrorCode: null });
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      expect(f.client.callsTo("chat.postMessage")[0]?.args).toMatchObject({
        channel: "C1",
        thread_ts: "1.0",
        text: "old-authority",
      });
      await sweep(f);
      expect(await current(f)).toMatchObject({
        status: "active",
        bindingRevision: f.integration.binding.bindingRevision + 1,
      });
      const { integrationChannelRebinds, integrationStatusRefreshes } =
        await import("@/server/db/schema");
      expect(await f.db.select().from(integrationChannelRebinds)).toHaveLength(0);
      expect(
        await f.db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, f.s.taskId)),
      ).toHaveLength(1);
      const { materializeChannelStatusRefresh } =
        await import("@/server/integrations/outbound/status-refresh");
      await materializeChannelStatusRefresh(f.db, f.s.taskId);
      await dispatch(f);
      await f.apply();
      expect([...(f.client.reactions.get("C1:1.1") ?? [])]).toEqual(["eyes"]);
      const fresh = await post(f, "fresh-authority");
      await dispatch(f);
      const [sent] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, fresh.id));
      expect(sent).toMatchObject({ status: "sent" });
      expect(sent?.providerMessageId).toBeTruthy();
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(2);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("rebinds multiple channels under the same authority and requires the retained DM owner identity", async () => {
    const f = await fixture();
    try {
      await ready(f);
      const { seedExternalIdentity } = await import("../helpers/slack");
      const identity = await seedExternalIdentity(f.db, f.s, {
        externalUserId: "UDMOWNER",
        workspaceId: f.integration.integration.externalWorkspaceId,
      });
      const [dm] = await f.db
        .insert(taskChannels)
        .values({
          taskId: f.s.taskId,
          provider: "slack",
          kind: "dm",
          logicalKey: randomUUID(),
          privacy: "private",
          ownerUserId: f.s.userId,
          side: true,
          coordinates: {
            installationId: f.integration.integration.id,
            channel: "D1",
            ownerProviderUserId: "UDMOWNER",
          },
          accessRevision: f.integration.integration.accessRevision,
          bindingRevision: f.integration.binding.bindingRevision,
        })
        .returning();
      if (!dm) throw new Error("DM channel missing");
      await bump(f);
      await sweep(f);
      const read = async () =>
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, dm.id)))[0];
      expect(await read()).toMatchObject({
        status: "active",
        privacy: "private",
        ownerUserId: f.s.userId,
        bindingRevision: f.integration.binding.bindingRevision + 1,
      });
      expect((await current(f)).status).toBe("active");
      const { externalIdentities, projectIntegrations } = await import("@/server/db/schema");
      const { requestBindingChannelRebind } =
        await import("@/server/integrations/outbound/channel-rebind-demand");
      await f.db.transaction(async (tx) => {
        const { lockSlackAccountIntegration } =
          await import("@/server/integrations/slack/provider-storage");
        await lockSlackAccountIntegration(tx, f.integration.integration.id);
        await tx.delete(externalIdentities).where(eq(externalIdentities.id, identity.id));
        await tx
          .update(projectIntegrations)
          .set({ bindingRevision: f.integration.binding.bindingRevision + 2 })
          .where(eq(projectIntegrations.id, f.integration.binding.id));
        await requestBindingChannelRebind(tx, f.integration.binding.id);
      });
      await sweep(f);
      expect(await read()).toMatchObject({ status: "closed", ownerUserId: f.s.userId });
      expect((await current(f)).status).toBe("active");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("closes revoked destinations visibly and fails pending sends without concluding the task", async () => {
    const f = await fixture();
    try {
      await ready(f);
      const queued = await post(f, "cannot-send");
      const phase = (await resolveTaskState(f.db, f.s.taskId))?.phase;
      const { disconnectSlackInstallationStorage } =
        await import("@/server/integrations/slack/provider-storage");
      await disconnectSlackInstallationStorage(f.db, {
        accountIntegrationId: f.integration.integration.id,
        accountId: f.s.accountId,
        lifecycleRevision: f.integration.integration.lifecycleRevision,
        accessRevision: f.integration.integration.accessRevision,
      });
      await sweep(f);
      expect(await current(f)).toMatchObject({ status: "closed" });
      const { events } = await import("@/server/db/schema");
      const notices = await f.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "TaskChannelClosed")));
      expect(notices).toHaveLength(1);
      expect(notices[0]?.payload).toMatchObject({
        channelId: f.channel.id,
        reason: "channel_authority_disabled",
      });
      expect((await resolveTaskState(f.db, f.s.taskId))?.phase).toBe(phase);
      const [failed] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, queued.id));
      expect(failed).toMatchObject({
        status: "failed",
        lastErrorCode: "channel_authority_disabled",
      });
      await dispatch(f);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps the disable revision floor across a re-enable before sweeping and never resurrects closed channels", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await bump(f, true);
      const { integrationChannelRebinds, projectIntegrations } = await import("@/server/db/schema");
      const { requestBindingChannelRebind } =
        await import("@/server/integrations/outbound/channel-rebind-demand");
      const [first] = await f.db.select().from(integrationChannelRebinds);
      await f.db.transaction(async (tx) => {
        const { lockSlackAccountIntegration } =
          await import("@/server/integrations/slack/provider-storage");
        await lockSlackAccountIntegration(tx, f.integration.integration.id);
        await tx
          .update(projectIntegrations)
          .set({
            disabledAt: null,
            disabledReason: null,
            bindingRevision: f.integration.binding.bindingRevision + 2,
          })
          .where(eq(projectIntegrations.id, f.integration.binding.id));
        await requestBindingChannelRebind(tx, f.integration.binding.id);
        await requestBindingChannelRebind(tx, f.integration.binding.id);
      });
      const [coalesced] = await f.db.select().from(integrationChannelRebinds);
      expect(coalesced?.bindingRevision).toBe(f.integration.binding.bindingRevision + 2);
      expect(first?.disableBindingRevFloor).toBe(f.integration.binding.bindingRevision + 1);
      expect(coalesced?.disableBindingRevFloor).toEqual(first?.disableBindingRevFloor);
      expect(coalesced?.disableAccessRevFloor).toBeNull();
      await sweep(f);
      expect((await current(f)).status).toBe("closed");
      await f.db.transaction((tx) => requestBindingChannelRebind(tx, f.integration.binding.id));
      await sweep(f);
      expect((await current(f)).status).toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("records a confirmed already-admitted post even when rebind closes its channel before settlement", async () => {
    let enter!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = await fixture({
      afterPostMessage: async () => {
        enter();
        await held;
      },
    });
    try {
      await ready(f);
      const admitted = await post(f, "admitted-before-bump");
      const running = dispatch(f);
      await reached;
      await bump(f, true);
      await sweep(f);
      release();
      await running;
      const [sent] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, admitted.id));
      expect(sent?.status).toBe("sent");
      expect(sent?.providerMessageId).toBeTruthy();
      expect((await current(f)).status).toBe("closed");
      expect(
        (await current(f)).statusSnapshot?.targets.find((target) => target.role === "addressed")
          ?.answered,
      ).toBe(true);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
    } finally {
      release();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("repairs sibling project bindings after a parent access revision changes", async () => {
    const f = await fixture();
    try {
      await ready(f);
      const sibling = await scaffoldTask(f.db, {
        accountId: f.s.accountId,
        userId: f.s.userId,
        taskStatus: "running",
      });
      const { seedSlackBinding, seedSlackProjectAccess } = await import("../helpers/slack");
      const binding = await seedSlackBinding(f.db, sibling, f.integration.integration);
      await seedSlackProjectAccess(f.db, f.integration.integration, sibling.projectId);
      const [channel] = await f.db
        .insert(taskChannels)
        .values({
          taskId: sibling.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: randomUUID(),
          coordinates: {
            installationId: f.integration.integration.id,
            channel: "C2",
            thread_ts: "2.0",
          },
          accessRevision: f.integration.integration.accessRevision,
          bindingRevision: binding.bindingRevision,
        })
        .returning();
      if (!channel) throw new Error("sibling channel missing");
      const { accountIntegrations, integrationChannelRebinds } = await import("@/server/db/schema");
      const { requestInstallationChannelRebind } =
        await import("@/server/integrations/outbound/channel-rebind-demand");
      await f.db.transaction(async (tx) => {
        const { lockSlackAccountIntegration } =
          await import("@/server/integrations/slack/provider-storage");
        await lockSlackAccountIntegration(tx, f.integration.integration.id);
        await tx
          .update(accountIntegrations)
          .set({ accessRevision: f.integration.integration.accessRevision + 1 })
          .where(eq(accountIntegrations.id, f.integration.integration.id));
        await requestInstallationChannelRebind(tx, f.integration.integration.id);
      });
      expect(await f.db.select().from(integrationChannelRebinds)).toHaveLength(2);
      const { materializeChannelRebind } =
        await import("@/server/integrations/outbound/channel-rebind");
      await sweep(f);
      await materializeChannelRebind(f.db, binding.id);
      const [rebound] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, channel.id));
      expect((await current(f)).accessRevision).toBe(f.integration.integration.accessRevision + 1);
      expect(rebound?.accessRevision).toBe(f.integration.integration.accessRevision + 1);
      const { enqueueOutboxOp } = await import("@/server/integrations/outbound/enqueue");
      const fresh = await f.db.transaction((tx) =>
        enqueueOutboxOp(tx, {
          subject: { taskId: sibling.taskId, channelId: channel.id },
          op: "post",
          payload: { op: "post", text: "sibling after rebind" },
          actor: { kind: "system" },
          idempotencyKey: "sibling-rebound",
        }),
      );
      await dispatch(f);
      const [sent] = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, fresh.id));
      expect(sent?.status).toBe("sent");
      const { disconnectSlackInstallationStorage } =
        await import("@/server/integrations/slack/provider-storage");
      await disconnectSlackInstallationStorage(f.db, {
        accountIntegrationId: f.integration.integration.id,
        accountId: f.s.accountId,
        lifecycleRevision: f.integration.integration.lifecycleRevision,
        accessRevision: f.integration.integration.accessRevision + 1,
      });
      const disabled = await f.db.select().from(integrationChannelRebinds);
      expect(disabled).toHaveLength(2);
      for (const demand of disabled) {
        expect(demand.disableAccessRevFloor).toBe(f.integration.integration.accessRevision + 2);
        expect(demand.disableBindingRevFloor).toBeNull();
      }
      await sweep(f);
      await materializeChannelRebind(f.db, binding.id);
      expect((await current(f)).status).toBe("closed");
      expect(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]?.status,
      ).toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("status reaction presentation", () => {
  const vocabulary = ["hourglass_flowing_sand", "eyes", "x"];
  async function ready(f: Awaited<ReturnType<typeof fixture>>) {
    setSlackRoutingClientFactory(() => f.client);
    await f.db
      .update(taskChannels)
      .set({
        accessRevision: f.integration.integration.accessRevision,
        bindingRevision: f.integration.binding.bindingRevision,
      })
      .where(eq(taskChannels.id, f.channel.id));
    await f.db
      .delete(integrationStatusRefreshes)
      .where(eq(integrationStatusRefreshes.taskId, f.s.taskId));
  }
  async function pass(f: Awaited<ReturnType<typeof fixture>>) {
    return runSlackCoreJobPass(f.db, createIntegrationOutboxDispatchJob(f.db));
  }
  /** Reach a row's not-before on the database clock the processor reads. */
  async function due(f: Awaited<ReturnType<typeof fixture>>, id: string) {
    await f.db
      .update(integrationOutbox)
      .set({
        dueAt: sql`date_trunc('milliseconds', now()) - interval '1 second'`,
        retryAfter: null,
      })
      .where(eq(integrationOutbox.id, id));
  }
  async function outboxRow(f: Awaited<ReturnType<typeof fixture>>, id: string) {
    return required(
      (await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, id)))[0],
    );
  }
  /** `method target glyph` for each reaction call after `from`. */
  function reactionCalls(f: Awaited<ReturnType<typeof fixture>>, from = 0) {
    return f.client.calls
      .slice(from)
      .flatMap((call) =>
        (call.method === "reactions.add" || call.method === "reactions.remove") &&
        isJsonObject(call.args) &&
        typeof call.args.timestamp === "string" &&
        typeof call.args.name === "string"
          ? [`${call.method} ${call.args.timestamp} ${call.args.name}`]
          : [],
      );
  }
  function physical(f: Awaited<ReturnType<typeof fixture>>) {
    return {
      "1.1": [...(f.client.reactions.get("C1:1.1") ?? [])].sort(),
      "1.2": [...(f.client.reactions.get("C1:1.2") ?? [])].sort(),
    };
  }
  async function presentation(f: Awaited<ReturnType<typeof fixture>>) {
    const [channel] = await f.db
      .select({ value: taskChannels.statusPresentation })
      .from(taskChannels)
      .where(eq(taskChannels.id, f.channel.id));
    return channel?.value ?? null;
  }
  async function seedPresentation(
    f: Awaited<ReturnType<typeof fixture>>,
    value: ChannelStatusPresentation,
  ) {
    await f.db
      .update(taskChannels)
      .set({ statusPresentation: value })
      .where(eq(taskChannels.id, f.channel.id));
  }
  async function converge(f: Awaited<ReturnType<typeof fixture>>, trustPresentation: boolean) {
    const status = await f.latest();
    const [row] = await f.db
      .insert(integrationOutbox)
      .values({
        accountId: status.accountId,
        projectId: status.projectId,
        taskId: status.taskId,
        channelId: f.channel.id,
        destination: status.destination,
        accessRevision: status.accessRevision,
        bindingRevision: status.bindingRevision,
        op: "status",
        payload: trustPresentation
          ? { converge: true, trustPresentation: true }
          : { converge: true },
        actor: { kind: "system" },
        idempotencyKey: `converge:${f.channel.id}:${randomUUID()}`,
        laneRole: "converge",
        dueAt: new Date(0),
      })
      .returning();
    return required(row);
  }
  async function pendingConverge(f: Awaited<ReturnType<typeof fixture>>) {
    const [row] = await f.db
      .select()
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.channelId, f.channel.id),
          eq(integrationOutbox.laneRole, "converge"),
          eq(integrationOutbox.status, "pending"),
        ),
      );
    return required(row);
  }
  const scope = (f: Awaited<ReturnType<typeof fixture>>) => `${f.integration.integration.id}:C1`;
  const painted = { "1.1": ["eyes"], "1.2": ["hourglass_flowing_sand"] };

  it("replays an unchanged snapshot without calls and clears an answered receipt once", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      expect(physical(f)).toEqual(painted);
      expect(reactionCalls(f)).toHaveLength(6);
      expect(await presentation(f)).toEqual({
        scope: scope(f),
        reactions: { "1.1": "eyes", "1.2": "hourglass_flowing_sand" },
      });
      let from = f.client.calls.length;
      await f.refresh();
      await pass(f);
      expect((await f.latest()).status).toBe("sent");
      expect(reactionCalls(f, from)).toEqual([]);
      from = f.client.calls.length;
      await f.db.transaction((tx) => markChannelAddressedAnswered(tx, f.channel.id, ["1.2"]));
      await pass(f);
      expect(reactionCalls(f, from)).toEqual(["reactions.remove 1.2 hourglass_flowing_sand"]);
      from = f.client.calls.length;
      await f.refresh();
      await pass(f);
      expect(reactionCalls(f, from)).toEqual([]);
      expect(physical(f)).toEqual({ "1.1": ["eyes"], "1.2": [] });
      for (const call of f.client.callsTo("reactions.remove"))
        expect(vocabulary).toContain(isJsonObject(call.args) ? call.args.name : null);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps a Result origin's activity glyph once answered while a repair sweeps every target", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      let from = f.client.calls.length;
      await f.db.transaction((tx) =>
        markChannelAddressedAnswered(tx, f.channel.id, ["1.1", "1.2"]),
      );
      await pass(f);
      const [answered] = await f.db
        .select({ snapshot: taskChannels.statusSnapshot })
        .from(taskChannels)
        .where(eq(taskChannels.id, f.channel.id));
      expect(answered?.snapshot?.targets.every((target) => target.answered)).toBe(true);
      expect(reactionCalls(f, from)).toEqual(["reactions.remove 1.2 hourglass_flowing_sand"]);
      expect(physical(f)).toEqual({ "1.1": ["eyes"], "1.2": [] });
      from = f.client.calls.length;
      await converge(f, false);
      await pass(f);
      expect(reactionCalls(f, from)).toEqual([
        "reactions.remove 1.1 hourglass_flowing_sand",
        "reactions.remove 1.1 x",
        "reactions.add 1.1 eyes",
        "reactions.remove 1.2 hourglass_flowing_sand",
        "reactions.remove 1.2 eyes",
        "reactions.remove 1.2 x",
      ]);
      expect(physical(f)).toEqual({ "1.1": ["eyes"], "1.2": [] });
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("retries a throttled dispatch only for the target it did not complete", async () => {
    const f = await fixture({ reactionsAddErrors: [undefined, "rate_limited"] });
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      const op = await f.latest();
      expect(op.status).toBe("pending");
      expect(op.retryAfter).not.toBeNull();
      expect(await presentation(f)).toEqual({ scope: scope(f), reactions: { "1.1": "eyes" } });
      const from = f.client.calls.length;
      await due(f, op.id);
      await pass(f);
      expect((await f.latest()).status).toBe("sent");
      expect(reactionCalls(f, from)).toEqual([
        "reactions.remove 1.2 eyes",
        "reactions.remove 1.2 x",
        "reactions.add 1.2 hourglass_flowing_sand",
      ]);
      expect(physical(f)).toEqual(painted);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("paints the newest snapshot from an older op with only the changed glyphs", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      await f.refresh();
      const older = await f.latest();
      await f.close({ outcome: "abandoned", cause: "user" });
      const from = f.client.calls.length;
      expect(await f.apply(older)).toMatchObject({ sent: true });
      expect(reactionCalls(f, from)).toEqual([
        "reactions.remove 1.1 eyes",
        "reactions.remove 1.2 hourglass_flowing_sand",
      ]);
      expect(physical(f)).toEqual({ "1.1": [], "1.2": [] });
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("paints and records nothing without a live claim", async () => {
    const f = await fixture();
    try {
      await f.refresh();
      const op = await f.latest();
      const outbound = createSlackOutbound(() => f.client);
      await outbound.handlers.status.dispatch(
        op,
        {
          subject: "task_channel",
          accountId: f.s.accountId,
          projectId: f.s.projectId,
          channelRow: f.channel,
          outboxRow: op,
        },
        { db: f.db, signal: new AbortController().signal, checkpoint: () => Promise.resolve() },
      );
      expect(reactionCalls(f)).toEqual([]);
      expect(await presentation(f)).toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps the sent outcome and the composer call when the final record write fails", async () => {
    const f = await fixture();
    try {
      await f.refresh();
      const op = await f.latest();
      const original = f.db.transaction.bind(f.db);
      const transaction = vi
        .spyOn(f.db, "transaction")
        .mockImplementation((...args) =>
          f.client.callsTo("reactions.add").length === 2
            ? Promise.reject(new Error("connection reset"))
            : original(...args),
        );
      try {
        const outcome = await withClaimedOutboxRow(f.db, op, (claimed) =>
          createSlackOutbound(() => f.client).handlers.status.dispatch(
            claimed,
            {
              subject: "task_channel",
              accountId: f.s.accountId,
              projectId: f.s.projectId,
              channelRow: { ...f.channel, kind: "dm" },
              outboxRow: claimed,
            },
            { db: f.db, signal: new AbortController().signal, checkpoint: () => Promise.resolve() },
          ),
        );
        expect(outcome).toMatchObject({ sent: true });
      } finally {
        transaction.mockRestore();
      }
      expect(f.client.callsTo("assistant.threads.setStatus")).toHaveLength(1);
      expect(physical(f)).toEqual(painted);
      expect(await presentation(f)).toEqual({ scope: scope(f), reactions: {} });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["rejects", "stalls"] as const)(
    "settles a confirmed dispatch as sent when the final record write %s",
    async (failure) => {
      const f = await fixture();
      const original = f.db.transaction.bind(f.db);
      const schedule = globalThis.setTimeout;
      let intercepted = false;
      const transaction = vi.spyOn(f.db, "transaction").mockImplementation((...args) => {
        if (intercepted || f.client.callsTo("reactions.add").length < 2) return original(...args);
        intercepted = true;
        return failure === "rejects"
          ? Promise.reject(new Error("connection reset"))
          : new Promise<never>(() => undefined);
      });
      // Only the bookkeeping budget elapses at once; the provider deadline keeps its length.
      const timer = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation((callback, delay) =>
          schedule(callback, intercepted && delay === BEFORE_SETTLE_TIMEOUT_MS ? 0 : delay),
        );
      try {
        await ready(f);
        await f.refresh();
        const op = await f.latest();
        await pass(f);
        expect(intercepted).toBe(true);
        expect((await outboxRow(f, op.id)).status).toBe("sent");
        expect(physical(f)).toEqual(painted);
        expect(await presentation(f)).toEqual({ scope: scope(f), reactions: {} });
        const converge = await f.db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, f.channel.id),
              eq(integrationOutbox.laneRole, "converge"),
            ),
          );
        expect(converge).toEqual([]);
      } finally {
        timer.mockRestore();
        transaction.mockRestore();
        setSlackRoutingClientFactory();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("calls the composer and returns before the deferred record write runs", async () => {
    const f = await fixture();
    try {
      await f.refresh();
      const op = await f.latest();
      const deferred: (() => Promise<void>)[] = [];
      const outcome = await withClaimedOutboxRow(f.db, op, async (claimed) => {
        const result = await createSlackOutbound(() => f.client).handlers.status.dispatch(
          claimed,
          {
            subject: "task_channel",
            accountId: f.s.accountId,
            projectId: f.s.projectId,
            channelRow: { ...f.channel, kind: "dm" },
            outboxRow: claimed,
          },
          {
            db: f.db,
            signal: new AbortController().signal,
            checkpoint: () => Promise.resolve(),
            beforeSettle: (work) => deferred.push(work),
          },
        );
        expect(f.client.callsTo("assistant.threads.setStatus")).toHaveLength(1);
        expect(await presentation(f)).toEqual({ scope: scope(f), reactions: {} });
        expect(deferred).toHaveLength(1);
        for (const work of deferred) await work();
        return result;
      });
      expect(outcome).toMatchObject({ sent: true });
      expect(await presentation(f)).toEqual({
        scope: scope(f),
        reactions: { "1.1": "eyes", "1.2": "hourglass_flowing_sand" },
      });
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("sweeps every target when the recorded scope is another destination", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await seedPresentation(f, {
        scope: "another-installation:C1",
        reactions: { "1.1": "eyes", "1.2": "hourglass_flowing_sand" },
      });
      await f.refresh();
      await pass(f);
      expect(reactionCalls(f)).toHaveLength(6);
      expect(physical(f)).toEqual(painted);
      expect((await presentation(f))?.scope).toBe(scope(f));
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("repairs a timed-out add that lands after a newer glyph was confirmed", async () => {
    const f = await fixture({ reactionsAddErrors: ["timeout"] });
    const activity = async (phase: "setup" | "execute", state: "idle" | "working") => {
      await f.db.update(taskStates).set({ phase }).where(eq(taskStates.taskId, f.s.taskId));
      await f.db.update(agents).set({ state }).where(eq(agents.taskId, f.s.taskId));
      await f.refresh();
    };
    try {
      await ready(f);
      await activity("setup", "idle");
      const queued = await f.latest();
      await pass(f);
      expect((await outboxRow(f, queued.id)).status).toBe("unconfirmed");
      const attempted = reactionCalls(f).filter((call) => call.startsWith("reactions.add"));
      expect(attempted).toEqual(["reactions.add 1.1 hourglass_flowing_sand"]);
      const repair = await pendingConverge(f);
      expect(repair.payload).toEqual({ converge: true });
      await activity("execute", "working");
      await pass(f);
      expect(physical(f)).toEqual(painted);
      expect(await presentation(f)).toEqual({
        scope: scope(f),
        reactions: { "1.1": "eyes", "1.2": "hourglass_flowing_sand" },
      });
      // The timed-out add lands after the working glyph was confirmed.
      f.client.reactions.get("C1:1.1")?.add("hourglass_flowing_sand");
      let from = f.client.calls.length;
      await f.refresh();
      await pass(f);
      expect(reactionCalls(f, from)).toEqual([]);
      expect((await outboxRow(f, repair.id)).status).toBe("pending");
      from = f.client.calls.length;
      await due(f, repair.id);
      await pass(f);
      expect(await outboxRow(f, repair.id)).toMatchObject({
        status: "sent",
        payload: { converge: true, trustPresentation: true },
      });
      expect(reactionCalls(f, from)).toContain("reactions.remove 1.1 hourglass_flowing_sand");
      expect(physical(f)).toEqual(painted);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps a throttled repair's completed targets on retry", async () => {
    const f = await fixture({ reactionsAddErrors: ["timeout", undefined, "rate_limited"] });
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      const repair = await pendingConverge(f);
      await due(f, repair.id);
      await pass(f);
      expect(await outboxRow(f, repair.id)).toMatchObject({
        status: "pending",
        payload: { converge: true, trustPresentation: true },
      });
      expect(await presentation(f)).toEqual({ scope: scope(f), reactions: { "1.1": "eyes" } });
      const from = f.client.calls.length;
      await due(f, repair.id);
      await pass(f);
      expect((await outboxRow(f, repair.id)).status).toBe("sent");
      expect(reactionCalls(f, from)).toEqual([
        "reactions.remove 1.2 eyes",
        "reactions.remove 1.2 x",
        "reactions.add 1.2 hourglass_flowing_sand",
      ]);
      expect(physical(f)).toEqual(painted);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("an unmarked converge row repairs a populated stale record", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await seedPresentation(f, {
        scope: scope(f),
        reactions: { "1.1": "eyes", "1.2": "hourglass_flowing_sand" },
      });
      await f.refresh();
      await pass(f);
      expect(reactionCalls(f)).toEqual([]);
      expect(physical(f)).toEqual({ "1.1": [], "1.2": [] });
      const legacy = await converge(f, false);
      await pass(f);
      expect((await outboxRow(f, legacy.id)).status).toBe("sent");
      expect(physical(f)).toEqual(painted);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("a keepalive converge with an unchanged snapshot makes no reaction calls", async () => {
    const f = await fixture();
    try {
      await ready(f);
      await f.refresh();
      await pass(f);
      const keepalive = await converge(f, true);
      const from = f.client.calls.length;
      await pass(f);
      expect((await outboxRow(f, keepalive.id)).status).toBe("sent");
      expect(reactionCalls(f, from)).toEqual([]);
      expect(physical(f)).toEqual(painted);
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(f.pglite);
    }
  });
});
