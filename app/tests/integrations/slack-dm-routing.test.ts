import * as dueWorkPoke from "@/server/scheduler/due-work-poke";
import type { AppDb } from "@/server/db/client";
import { flushBackgroundWork } from "@/server/engine/background";
import { must } from "../helpers/assert";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loopRouter } from "@/server/trpc/routers/loop";
import { armChannelTerminalResult } from "@/server/integrations/outbound/lifecycle";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import { reconcileIntegrationLoopSeeds } from "@/server/integrations/routing/loop-seeds";
import { mapIdentityByAdmin } from "@/server/integrations/slack/identity";
import type { NormalizedOccurrence } from "@/server/integrations/routing/registry";
import {
  createSlackCoreHarness,
  createSlackCoreMcpRawCaller,
  requireFixtureValue as required,
  slackCoreMessage,
  SLACK_CORE,
} from "../helpers/slack-core";
import * as runtimeCommands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { acceptRuntimeCommandWithProcessEvidence } from "../helpers/runtime-command-lifecycle";
import {
  appendAndProjectAgentLifecycle,
  appendAndProjectTaskLifecycle,
} from "@/server/lifecycle/projector";
import {
  requestChannelStatusRefresh,
  materializeChannelStatusRefresh,
} from "@/server/integrations/outbound/status-refresh";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
/** Signed core DM transport, grouped chooser decisions and private-channel continuation. */
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import {
  agents,
  runtimes,
  taskStates,
  projectLoops,
  projectSubscriptions,
  integrationStatusRefreshes,
  events,
  members,
  users,
  integrationOutbox,
  integrationInbox,
  taskInputMailbox,
  integrationInboxDeliveries,
  taskChannels,
  taskSubscriptions,
  pendingAgentInputs,
  tasks,
} from "@/server/db/schema";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { createTestDatabase, destroyTestDatabase as destroyDb } from "../helpers/db";

/** Signed core DM transport, grouped chooser decisions and private-channel continuation. */

/** Signed core DM transport, grouped chooser decisions and private-channel continuation. */

vi.mock("@/server/scheduler/due-work-poke", { spy: true });

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
    isRuntimeConnected: vi.fn(() => false),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

/** textSeq of each task as each committed card publication saw it, in order. */
const publishedTextSeqs = new Map<string, number[]>();

vi.mock("@/server/ui/user-hub", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ui/user-hub")>();
  const { eq: eqOp } = await import("drizzle-orm");
  const { tasks: taskTable } = await import("@/server/db/schema");
  return {
    ...actual,
    hasAnyUserSubscribers: () => true,
    publishUserSignal: vi.fn(async (...args: Parameters<typeof actual.publishUserSignal>) => {
      const [db, , signal] = args;
      if (signal.type === "taskCardChanged") {
        const [row] = await db
          .select({ textSeq: taskTable.textSeq })
          .from(taskTable)
          .where(eqOp(taskTable.id, signal.taskId));
        if (row)
          publishedTextSeqs.set(signal.taskId, [
            ...(publishedTextSeqs.get(signal.taskId) ?? []),
            row.textSeq,
          ]);
      }
      await actual.publishUserSignal(...args);
    }),
  };
});

async function destroyTestDatabase(pglite: Parameters<typeof destroyDb>[0]) {
  await flushBackgroundWork();
  await destroyDb(pglite);
}

/** Routed creation admits canonical first start without a scheduler pass. */
async function routedCoordinator(f: { db: AppDb; runtimeId: string }, taskId: string) {
  await flushBackgroundWork();
  const [task] = await f.db.select().from(tasks).where(eq(tasks.id, taskId));
  expect(task).toMatchObject({
    runtimeId: f.runtimeId,

    autoStartRequestedAt: null,
  });
  const [coordinator] = await f.db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, taskId), eq(agents.wireName, "coordinator")));
  if (!coordinator) throw new Error("routed coordinator missing");
  expect(coordinator.runtimeId).toBe(f.runtimeId);
  const admitted = await f.db
    .select()
    .from(events)
    .where(
      and(
        eq(events.taskId, taskId),
        eq(events.dedupeKey, `task-first-start:routing-start:${taskId}`),
        inArray(events.eventType, ["TaskPlanningStarted", "TaskExecutionStarted"]),
      ),
    );
  expect(admitted).toHaveLength(1);
  return coordinator;
}

/** Follow-ups have moved through the live coordinator, not the pre-start mailbox. */
async function routedFollowups(db: AppDb) {
  expect(
    (await db.select().from(taskInputMailbox)).filter((row) => row.drainedAt === null),
  ).toHaveLength(0);
  return (await db.select().from(pendingAgentInputs)).filter(
    (row) => row.refId !== "initial-task-assignment" && row.integrationDeliveryId !== null,
  );
}

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
});

describe("SLK core DM transport", () => {
  const dmChannel = "DCORE";
  function dm(overrides: JsonObject = {}) {
    return slackCoreMessage({
      type: "message",
      channel: dmChannel,
      channel_type: "im",
      text: "private work",
      ...overrides,
    });
  }
  async function coreDm(
    mapped = true,
    postOutcomes?: import("../helpers/fake-slack").FakeSlackOptions["postOutcomes"],
  ) {
    const database = await createTestDatabase();
    const original = dm();
    const followup = dm({
      ts: "1800000001.000100",
      thread_ts: SLACK_CORE.rootTs,
      text: "private follow-up",
    });
    try {
      const f = await createSlackCoreHarness(database.db, {
        mapped,
        fake: {
          postOutcomes,
          members: { [dmChannel]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
          replies: { [`${dmChannel}:${SLACK_CORE.rootTs}`]: [original, followup] },
        },
      });
      return { ...database, ...f, original, followup };
    } catch (error) {
      await destroyTestDatabase(database.pglite);
      throw error;
    }
  }

  it("the intake-key backfill reproduces the admission key for unjoined DMs only", async () => {
    const f = await coreDm();
    try {
      await f.receive(f.original, "DM_INTAKE_TOP");
      await f.receive(f.followup, "DM_INTAKE_THREAD");
      await f.receive(dm({ ts: "1800000004.000100" }), "DM_INTAKE_JOINED");
      const keys = async () =>
        Object.fromEntries(
          (
            await f.db
              .select({
                occurrence: integrationInbox.occurrenceId,
                key: integrationInboxDeliveries.decisionIntakeKey,
              })
              .from(integrationInboxDeliveries)
              .innerJoin(
                integrationInbox,
                eq(integrationInbox.id, integrationInboxDeliveries.inboxId),
              )
          ).map((row) => [row.occurrence, row.key]),
        );
      const admitted = await keys();
      expect(admitted.DM_INTAKE_TOP).toEqual(expect.any(String));
      // A threaded reply never joins a DM group.
      expect(admitted.DM_INTAKE_THREAD).toBeNull();
      await f.db.update(integrationInboxDeliveries).set({ decisionIntakeKey: null });
      const [joined] = await f.db
        .select({ id: integrationInbox.id })
        .from(integrationInbox)
        .where(eq(integrationInbox.occurrenceId, "DM_INTAKE_JOINED"));
      // A delivery that already joined a group has left intake.
      await f.db
        .update(integrationInboxDeliveries)
        .set({ decisionSequence: 1 })
        .where(eq(integrationInboxDeliveries.inboxId, must(joined, "joined delivery").id));
      const migration = await readFile(
        resolve("drizzle/migrations/20261111071642_decision_intake_key_backfill/migration.sql"),
        "utf8",
      );
      await f.db.execute(sql.raw(migration));
      expect(await keys()).toEqual({ ...admitted, DM_INTAKE_JOINED: null });
      expect(admitted.DM_INTAKE_JOINED).toBe(admitted.DM_INTAKE_TOP);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("fails closed on revoked DM permission reads and blocks fresh delivery lookups", async () => {
    const { SlackApiError } = await import("@/server/integrations/slack/client");
    const { externalFailureCauses } = await import("@/server/db/schema");
    const f = await coreDm();
    try {
      const error = new SlackApiError("users.info", "invalid_auth");
      error.message = "PRIVATE_PROVIDER_SENTINEL";
      const read = vi.fn(() => Promise.reject(error));
      f.client.usersInfo = read;
      await f.receive(f.original, "DM_AUTH_FAILURE");
      await f.inboxPass();
      const count = read.mock.calls.length;
      const causes = await f.db.select().from(externalFailureCauses);
      expect(
        causes.some(
          (cause) =>
            cause.workKind === "slack_inbound_permission:users.info" && cause.blockedAt !== null,
        ),
      ).toBe(true);
      expect(JSON.stringify(causes)).not.toContain("PRIVATE_PROVIDER_SENTINEL");
      await f.receive(dm({ ts: "1800000003.000100" }), "DM_AUTH_NEW");
      await f.inboxPass();
      expect(read.mock.calls.length).toBe(count);
      expect(await f.createdTasks()).toEqual([]);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("preserves explicit progress and the unchecked DM receipt through durable refresh until an answer", async () => {
    const f = await coreDm();
    const peer = checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation((...args) =>
      acceptRuntimeCommandWithProcessEvidence(f.db, ...args),
    );
    try {
      await f.publishSeed("dm", { channels: [{ triggerOrigin: true, result: false }] });
      const seed = await f.seedLoop("dm");
      await f.loops.setEnabled({ loopId: seed.id, enabled: true });
      expect((await f.receive(f.original, "EVDMPROGRESS")).status).toBe(200);
      await f.inboxPass();
      const task = required((await f.createdTasks())[0]);
      const channel = required(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.taskId, task.id)))[0],
      );
      expect(channel).toMatchObject({ kind: "dm", result: false, privacy: "private" });
      await f.outboxPass();
      const key = `${dmChannel}:${SLACK_CORE.rootTs}`;
      expect([...(f.client.reactions.get(key) ?? [])]).toEqual(["hourglass_flowing_sand"]);
      const started = await routedCoordinator(f, task.id);
      const state = required(
        (await f.db.select().from(taskStates).where(eq(taskStates.taskId, task.id)))[0],
      );
      await f.db.transaction(async (tx) => {
        expect(
          (
            await appendAndProjectTaskLifecycle(tx, {
              taskId: task.id,
              previousLifecycleEventId: state.lastLifecycleEventId,
              dedupeKey: randomUUID(),
              source: "system",
              payload: { type: "TaskExecutionStarted", cycle: state.cycle, planId: null },
            })
          ).applied,
        ).toBe(true);
      });
      const agent = required(
        (await f.db.select().from(agents).where(eq(agents.id, started.id)))[0],
      );
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: task.id,
          agentId: agent.id,
          previousLifecycleEventId: agent.lastLifecycleEventId,
          dedupeKey: randomUUID(),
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
      const call = await createSlackCoreMcpRawCaller({
        projectId: task.projectId,
        taskNumber: task.number,
        wireName: agent.wireName,
        executionGeneration: agent.executionGeneration,
      });
      expect(
        (await call("set_progress", { status: "is investigating", to: channel.id })).isError,
      ).not.toBe(true);
      for (let pass = 0; pass < 5; pass++) await f.outboxPass();
      expect(f.client.composerStatuses.get(key)).toBe("is investigating");
      const before = required(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]
          ?.statusSnapshot,
      );
      expect(before).toMatchObject({ phase: "execute", activity: "working" });
      const statusCalls = f.client.callsTo("assistant.threads.setStatus").length;
      await requestChannelStatusRefresh(f.db, task.id);
      await materializeChannelStatusRefresh(f.db, task.id);
      for (let pass = 0; pass < 5; pass++) await f.outboxPass();
      const refreshed = required(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]
          ?.statusSnapshot,
      );
      expect(refreshed.composer).toEqual(before.composer);
      expect(refreshed.targets).toEqual(before.targets);
      expect(refreshed.messageText).toBeNull();
      expect(f.client.composerStatuses.get(key)).toBe("is investigating");
      expect([...(f.client.reactions.get(key) ?? [])]).toEqual(["hourglass_flowing_sand"]);
      const refreshCalls = f.client.callsTo("assistant.threads.setStatus").slice(statusCalls);
      expect(refreshCalls.length).toBeGreaterThan(0);
      expect(
        refreshCalls.every(
          (call) => isJsonObject(call.args) && call.args.status === "is investigating",
        ),
      ).toBe(true);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);

      expect(
        (await call("post_to_channel", { channel: channel.id, text: "Explicit answer" })).isError,
      ).not.toBe(true);
      const answer = required(
        (
          await f.db
            .select()
            .from(integrationOutbox)
            .where(
              and(eq(integrationOutbox.channelId, channel.id), eq(integrationOutbox.op, "post")),
            )
        )[0],
      );
      expect(answer.payload).toMatchObject({
        addressedMessageIds: [SLACK_CORE.rootTs],
        composerRevision: required(before.composer).revision,
      });
      for (let pass = 0; pass < 5; pass++) await f.outboxPass();
      expect(
        (await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, answer.id)))[0]
          ?.status,
      ).toBe("sent");
      await requestChannelStatusRefresh(f.db, task.id);
      await materializeChannelStatusRefresh(f.db, task.id);
      for (let pass = 0; pass < 5; pass++) await f.outboxPass();
      expect(
        (await f.db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]
          ?.statusSnapshot,
      ).toMatchObject({
        composer: null,
        messageText: null,
        targets: [expect.objectContaining({ messageId: SLACK_CORE.rootTs, answered: true })],
      });
      expect(f.client.composerStatuses.get(key)).toBe("");
      expect([...(f.client.reactions.get(key) ?? [])]).toEqual([]);
      expect(
        f.client
          .callsTo("chat.postMessage")
          .map((call) => (isJsonObject(call.args) ? jsonStringField(call.args, "text") : null)),
      ).toEqual(["Explicit answer"]);
      expect(
        await f.db
          .select()
          .from(integrationStatusRefreshes)
          .where(eq(integrationStatusRefreshes.taskId, task.id)),
      ).toEqual([]);
    } finally {
      peer.mockRestore();
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["mapped", "open-task", "unmapped"] as const)(
    "SLK-T05 fresh DM seed works out of the box (%s)",
    async (variant) => {
      const f = await coreDm(variant !== "unmapped");
      try {
        const seed = await f.seedLoop("dm");
        expect(seed).toMatchObject({ enabled: true, seedVersion: 2, seedEnabledOverride: null });
        if (variant === "open-task") {
          await f.receive(f.original, "EVDMFIRST");
          await f.inboxPass();
          expect(await f.createdTasks()).toHaveLength(1);
        }
        const message = variant === "open-task" ? dm({ ts: "1800000002.000100" }) : f.original;
        f.seedRemoteMessage(message);
        expect((await f.receive(message, "EVDMDEFAULT")).status).toBe(200);
        await f.inboxPass();
        await f.outboxPass();
        const deliveries = await f.db.select().from(integrationInboxDeliveries);
        if (variant === "unmapped") {
          expect(deliveries).toEqual([
            expect.objectContaining({ status: "awaiting_identity", identityHoldActive: true }),
          ]);
          expect(await f.db.select().from(integrationOutbox)).toContainEqual(
            expect.objectContaining({ op: "identity_prompt", status: "sent" }),
          );
          const prompts = [
            ...f.client.callsTo("chat.postMessage"),
            ...f.client.callsTo("chat.postEphemeral"),
          ];
          expect(prompts).toHaveLength(1);
          expect(JSON.stringify(prompts[0]?.args)).toContain("link your Slack account");
          expect(await f.createdTasks()).toHaveLength(0);
        } else if (variant === "open-task") {
          expect(deliveries).toContainEqual(
            expect.objectContaining({ status: "awaiting_decision" }),
          );
          expect(f.client.callsTo("chat.postMessage").length).toBeGreaterThan(0);
          expect(await f.createdTasks()).toHaveLength(1);
        } else {
          expect(deliveries).toEqual([
            expect.objectContaining({
              status: "settled",
              decision: "created",
              selectedLoopId: seed.id,
            }),
          ]);
          expect(await f.createdTasks()).toHaveLength(1);
        }
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each(["untouched", "disabled", "noop-disable", "head-changed", "published"] as const)(
    "SLK-T05 reconciles a version-1 DM seed without overriding %s state",
    async (variant) => {
      const f = await coreDm();
      try {
        const seed = await f.seedLoop("dm");
        // Model the persisted first-version seed, including its unmodified head clock.
        await f.db
          .update(projectLoops)
          .set({
            enabled: false,
            seedVersion: 1,
            seedEnabledOverride: null,
            updatedAt: seed.createdAt,
          })
          .where(eq(projectLoops.id, seed.id));
        await f.db
          .update(projectSubscriptions)
          .set({ enabled: false })
          .where(eq(projectSubscriptions.loopId, seed.id));
        if (variant === "disabled") {
          await f.loops.setEnabled({ loopId: seed.id, enabled: true });
          await f.loops.setEnabled({ loopId: seed.id, enabled: false });
        } else if (variant === "noop-disable") {
          await f.loops.setEnabled({ loopId: seed.id, enabled: false });
        } else if (variant === "head-changed") {
          await f.db
            .update(projectLoops)
            .set({ updatedAt: new Date(seed.createdAt.getTime() + 1000) })
            .where(eq(projectLoops.id, seed.id));
        } else if (variant === "published") {
          await f.publishSeed("dm", {});
          // A newer identical revision alone must prevent implicit enabling.
          await f.db
            .update(projectLoops)
            .set({ updatedAt: seed.createdAt })
            .where(eq(projectLoops.id, seed.id));
        }
        for (let pass = 0; pass < 2; pass++) {
          expect(await reconcileIntegrationLoopSeeds(f.db)).toMatchObject({ failed: 0 });
          const head = await f.seedLoop("dm");
          expect(head).toMatchObject({
            enabled: variant === "untouched",
            seedVersion: 2,
            seedEnabledOverride: ["disabled", "noop-disable"].includes(variant) ? false : null,
          });
          expect(required((await f.loops.get({ loopId: seed.id })).subscription).enabled).toBe(
            variant === "untouched",
          );
        }
        await f.receive(f.original, "EVDMUPGRADE");
        await f.inboxPass();
        expect(await f.db.select().from(integrationInboxDeliveries)).toEqual([
          expect.objectContaining(
            variant === "untouched"
              ? { status: "settled", decision: "created" }
              : { status: "settled", decision: "ignored", reason: "no_loop" },
          ),
        ]);
        expect(await f.createdTasks()).toHaveLength(variant === "untouched" ? 1 : 0);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([false, true])(
    "identity-only requests use a private display anchor without routing (seed enabled=%s)",
    async (enabled) => {
      const f = await coreDm(false);
      try {
        const seed = await f.seedLoop("dm");
        await f.loops.setEnabled({ loopId: seed.id, enabled });
        const { slackInstallationSecrets } = await import("@/server/db/schema");
        await f.db
          .update(slackInstallationSecrets)
          .set({ defaultProjectId: f.scaffold.projectId })
          .where(eq(slackInstallationSecrets.accountIntegrationId, f.installation.id));
        const { loadSlackAccountIntegration } =
          await import("@/server/integrations/slack/provider-storage");
        const installation = await loadSlackAccountIntegration(f.db, f.installation.id);
        if (!installation) throw new Error("missing installation");
        const { requestSlackIdentityLink } =
          await import("@/server/integrations/slack/identity-intake");
        for (const origin of ["home", "link", "result"] as const)
          await requestSlackIdentityLink(
            f.db,
            installation,
            { user: { id: SLACK_CORE.humanUserId }, trigger_id: origin },
            origin,
          );
        const deliveries = await f.db.select().from(integrationInboxDeliveries);
        expect(deliveries).toHaveLength(3);
        expect(
          deliveries.every(
            (row) =>
              row.status === "awaiting_identity" &&
              row.eventsLoopId === seed.id &&
              row.taskId === null &&
              row.candidates.length === 0,
          ),
        ).toBe(true);
        expect(await f.createdTasks()).toHaveLength(0);
        expect(await f.db.select().from(integrationOutbox)).toHaveLength(1);
        const dmEvents = (await f.loops.listEvents({ loopId: seed.id })).events;
        expect(dmEvents).toHaveLength(3);
        for (const event of dmEvents) expect(event).toMatchObject({ taskId: null });
        await f.outboxPass();
        expect(f.client.callsTo("conversations.open")).toHaveLength(1);
        expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
        const { seedExternalIdentity } = await import("../helpers/slack");
        await seedExternalIdentity(f.db, f.scaffold, {
          externalUserId: SLACK_CORE.humanUserId,
          workspaceId: SLACK_CORE.workspaceId,
        });
        const { resumeSlackIdentityHolds } =
          await import("@/server/integrations/slack/identity-holds");
        await resumeSlackIdentityHolds(f.db, {
          accountId: installation.accountId,
          provider: "slack",
          externalWorkspaceId: installation.externalWorkspaceId,
          externalUserId: SLACK_CORE.humanUserId,
        });
        await resumeSlackIdentityHolds(f.db, {
          accountId: installation.accountId,
          provider: "slack",
          externalWorkspaceId: installation.externalWorkspaceId,
          externalUserId: SLACK_CORE.humanUserId,
        });
        const settled = await f.db.select().from(integrationInboxDeliveries);
        expect(
          settled.every(
            (row) =>
              row.status === "settled" && row.reason === "identity_linked" && row.taskId === null,
          ),
        ).toBe(true);
        expect(await f.createdTasks()).toHaveLength(0);
        const own = (await f.loops.listEvents({ loopId: seed.id })).events;
        expect(own.every((row) => row.inbox.envelope !== null)).toBe(true);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    { enabled: false, mapped: true, decision: "ignored" },
    { enabled: false, mapped: false, decision: "ignored" },
    { enabled: true, mapped: true, decision: "created" },
    { enabled: true, mapped: false, decision: "awaiting_identity" },
  ])(
    "DM Events expose body and metadata to other project members ($decision, enabled=$enabled, mapped=$mapped)",
    async ({ enabled, mapped, decision }) => {
      const f = await coreDm(mapped);
      try {
        const seed = await f.seedLoop("dm");
        await f.loops.setEnabled({ loopId: seed.id, enabled });
        await f.receive({ ...f.original }, "EVDMEVENTS");
        await f.inboxPass();
        const id = randomUUID(),
          now = new Date();
        const user = {
          id,
          name: "Unrelated reader",
          email: `${id}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        };
        await f.db.insert(users).values(user);
        await f.db.insert(members).values({
          id: randomUUID(),
          organizationId: f.scaffold.accountId,
          userId: id,
          role: "member",
          createdAt: now,
        });
        const caller = loopRouter.createCaller({
          db: f.db,
          session: {
            user,
            session: {
              id: randomUUID(),
              userId: id,
              token: "test",
              expiresAt: new Date(Date.now() + 86400000),
              createdAt: now,
              updatedAt: now,
              activeOrganizationId: f.scaffold.accountId,
            },
          },
        });
        const response = await caller.listEvents({ loopId: seed.id });
        expect(response.events).toHaveLength(1);
        const [stored] = await f.db.select().from(integrationInboxDeliveries);
        expect(response.events[0]).toMatchObject({
          taskId: stored?.taskId ?? null,
          decision,
          inbox: {
            provider: "slack",
            type: "slack.dm_message",
            envelope: { text: "private work" },
          },
        });
        expect(response.events[0]?.inbox.receivedAt).toBeInstanceOf(Date);
        expect(response.events[0]?.admittedAt).toBeInstanceOf(Date);
        if (!enabled) expect(response.events[0]).toMatchObject({ reason: "no_loop" });
        const visible = JSON.stringify(response);
        for (const expected of ["private work", dmChannel, SLACK_CORE.humanUserId, "files"])
          expect(visible).toContain(expected);
        const own = await f.loops.listEvents({ loopId: seed.id });
        expect(response.events).toEqual(own.events);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    { channel: "GMPIM", channel_type: "mpim" },
    { channel: "CMPIM", channel_type: "mpim" },
    { channel: "GUNKNOWN" },
    { channel: "XUNKNOWN" },
    { channel: "CCONFLICT", channel_type: "im" },
    { channel: "DUNKNOWN", channel_type: "mystery" },
  ])("signed ingress ignores unsupported or ambiguous surfaces ($channel)", async (surface) => {
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db);
    try {
      const message = slackCoreMessage({
        channel: surface.channel,
        ...(surface.channel_type ? { channel_type: surface.channel_type } : {}),
        text: `<@${SLACK_CORE.botUserId}> private group task`,
      });
      expect((await f.receive(message, "EVUNSUPPORTEDSURFACE")).status).toBe(200);
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(0);
      expect(await db.select().from(taskChannels)).toHaveLength(0);
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([
        expect.objectContaining({
          decision: "ignored",
          status: "settled",
          reason: "unsupported_surface",
        }),
      ]);
      expect(f.client.calls).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["sent", "failed"] as const)(
    "records an unresolved-project signed DM's %s refusal delivery in each eligible loop's Events",
    async (status) => {
      const f = await coreDm(
        true,
        status === "failed" ? [{ kind: "error", code: "channel_not_found" }] : undefined,
      );
      try {
        const { scaffoldTask } = await import("../helpers/fixtures");
        const { projectLoops, integrationUserNotices } = await import("@/server/db/schema");
        const { loadSlackAccountIntegration } =
          await import("@/server/integrations/slack/provider-storage");
        const second = await scaffoldTask(f.db, {
          accountId: f.scaffold.accountId,
          userId: f.scaffold.userId,
          withWorker: false,
        });
        await f.directory.grantProjectAccess({
          accountIntegrationId: f.installation.id,
          projectId: second.projectId,
          accessRevision: f.installation.accessRevision,
          binding: { runtimeId: f.runtimeId, workflowId: second.workflowId },
        });
        const installation = await loadSlackAccountIntegration(f.db, f.installation.id);
        if (!installation) throw new Error("installation missing");
        await f.directory.setDefaultProject({
          accountIntegrationId: installation.id,
          accessRevision: installation.accessRevision,
          projectId: null,
        });
        const loops = await f.db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.systemKey, `slack:${installation.id}:dm`));
        expect(loops).toHaveLength(2);
        for (const loop of loops) await f.loops.setEnabled({ loopId: loop.id, enabled: true });
        const eventId = "EVPROJECTREFUSAL";
        expect((await f.receive(f.original, eventId)).status).toBe(200);
        await f.inboxPass();
        for (let pass = 0; pass < 3; pass++) await f.outboxPass();
        const [delivery] = await f.db.select().from(integrationInboxDeliveries);
        expect(delivery).toMatchObject({
          status: "settled",
          decision: "refused",
          reason: "project_required",
          createProjectId: null,
          selectedLoopId: null,
          taskId: null,
          decisionState: null,
        });
        expect(delivery?.routingTrace).toContainEqual({
          step: "project_selection",
          reason: "project_required",
        });
        expect(delivery?.candidates.map((candidate) => candidate.loopId).sort()).toEqual(
          loops.map((loop) => loop.id).sort(),
        );
        expect(await f.createdTasks()).toHaveLength(0);
        for (const loop of loops) {
          expect(
            (await f.loops.listEvents({ loopId: loop.id, decision: "refused" })).events,
          ).toEqual([
            expect.objectContaining({
              id: delivery?.id,
              decision: "refused",
              reason: "project_required",
              refusalNoticeDelivery: {
                id: expect.any(String) as string,
                status,
                lastErrorCode: status === "failed" ? "channel_not_found" : null,
              },
            }),
          ]);
        }
        const [notice] = await f.db.select().from(integrationUserNotices);
        expect(notice).toMatchObject({
          principalUserId: f.scaffold.userId,
          recipientProviderUserId: SLACK_CORE.humanUserId,
        });
        const [op] = await f.db.select().from(integrationOutbox);
        expect(op).toMatchObject({
          subjectKind: "connection_user",
          op: "user_notice",
          status,
          lastErrorCode: status === "failed" ? "channel_not_found" : null,
          userNoticeId: notice?.id,
        });
        for (const loop of loops) {
          const [event] = (await f.loops.listEvents({ loopId: loop.id })).events;
          expect(event?.refusalNoticeDelivery?.id).toBe(op?.id);
          expect(Object.keys(event?.refusalNoticeDelivery ?? {}).sort()).toEqual([
            "id",
            "lastErrorCode",
            "status",
          ]);
        }
        const sent = f.client.callsTo("chat.postMessage");
        expect(sent.map((call) => call.args)).toEqual([
          expect.objectContaining({
            text: expect.stringContaining("Set a default project") as string,
          }),
        ]);
        expect(JSON.stringify(sent)).toContain("project-bound channel");
        expect(f.client.callsTo("conversations.open").map((call) => call.args)).toContainEqual(
          expect.objectContaining({ users: SLACK_CORE.humanUserId }),
        );
        f.restartIngress();
        expect((await f.receive(f.original, eventId)).status).toBe(200);
        await f.inboxPass();
        await f.outboxPass();
        expect(await f.db.select().from(integrationOutbox)).toHaveLength(1);
        expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("DM-origin terminal and lifecycle posts stay in the DM and visibly skip public Result channels", async () => {
    const f = await coreDm();
    try {
      const seed = await f.seedLoop("dm");
      await f.publishSeed("dm", {
        channels: [
          { triggerOrigin: true, result: true },
          {
            provider: "slack",
            kind: "channel",
            destination: { installationId: f.installation.id, channel: "CREPORTS" },
            triggerOrigin: false,
            result: true,
          },
        ],
      });
      await f.loops.setEnabled({ loopId: seed.id, enabled: true });
      await f.receive(f.original, "EVDMORIGINROUTING");
      await f.inboxPass();
      const [task] = await f.createdTasks();
      if (!task) throw new Error("Missing private task");
      const channels = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, task.id));
      expect(channels).toHaveLength(2);
      const origin = channels.find((channel) => channel.kind === "dm");
      expect(task.integrationOriginChannelKey).toBe(origin?.logicalKey);
      expect(task.automaticResultChannelKey).toBe(origin?.logicalKey);
      await f.db.transaction(async (tx) => {
        await armChannelTerminalResult(tx, task, "private-terminal", {
          status: "completed",
          summary: "SENSITIVE PRIVATE RESULT",
        });
      });
      const outbox = await f.db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, task.id));
      expect(outbox.length).toBeGreaterThan(0);
      expect(outbox.every((op) => op.channelId === origin?.id)).toBe(true);
      for (let pass = 0; pass < 4; pass++) {
        await f.db
          .update(integrationOutbox)
          .set({ dueAt: new Date(0) })
          .where(eq(integrationOutbox.status, "pending"));
        await f.outboxPass();
      }
      expect(
        f.client
          .callsTo("chat.postMessage")
          .filter(
            (call) =>
              call.args !== null && isJsonObject(call.args) && call.args.channel === "CREPORTS",
          ),
      ).toHaveLength(0);
      expect(
        f.client
          .callsTo("chat.postMessage")
          .some(
            (call) =>
              call.args !== null &&
              isJsonObject(call.args) &&
              call.args.channel === dmChannel &&
              call.args.text === "SENSITIVE PRIVATE RESULT",
          ),
      ).toBe(true);
      expect(JSON.stringify(await f.loops.listEvents({ loopId: seed.id }))).toContain(
        "origin_channel_only",
      );
      const notices = await f.db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, task.id), eq(events.eventType, "TaskAutomaticDeliverySkipped")),
        );
      expect(notices).toHaveLength(1);
      const wire = notices[0] && uiEventWireFromRowOrNull(notices[0]);
      if (!wire) throw new Error("Missing visible skip notice");
      expect(isVisibleAtVerbosity(wire, "concise")).toBe(true);
      const [notice] = mapUiEventWiresToTranscriptEvents([wire]);
      if (notice?.kind !== "notice") throw new Error("Missing mapped skip notice");
      expect(notice.message).toBe(
        "Not posted to Slack channel because automatic delivery is routed to the origin channel.",
      );
      // Inbox retention preserves durable automatic delivery routing.
      await f.db
        .delete(integrationInbox)
        .where(eq(integrationInbox.id, (await f.db.select().from(integrationInbox))[0]?.id ?? ""));

      expect(
        (
          await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.taskId, task.id))
        ).every((op) => op.channelId === origin?.id),
      ).toBe(true);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("SLK-T05 DM seed creates an owner-private channel and its claim continues after the seed is disabled", async () => {
    const f = await coreDm();
    try {
      const seed = await f.seedLoop("dm");
      await f.loops.setEnabled({ loopId: seed.id, enabled: true });
      await f.receive(f.original, "EVDMENABLED");
      await f.inboxPass();
      const [task] = await f.createdTasks();
      if (!task) throw new Error("DM task missing");
      const [channel] = await f.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, task.id));
      expect(channel).toMatchObject({
        provider: "slack",
        kind: "dm",
        privacy: "private",
        ownerUserId: f.scaffold.userId,
        result: true,
        coordinates: {
          channel: dmChannel,
          thread_ts: SLACK_CORE.rootTs,
          ownerProviderUserId: SLACK_CORE.humanUserId,
        },
      });
      expect(
        await f.db.select().from(taskSubscriptions).where(eq(taskSubscriptions.taskId, task.id)),
      ).toHaveLength(2);
      await f.loops.setEnabled({ loopId: seed.id, enabled: false });
      await f.receive(f.followup, "EVDMFOLLOWUP");
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(1);
      const [followupInbox] = await f.db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.occurrenceId, "EVDMFOLLOWUP"));
      const [followupDelivery] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, followupInbox?.id ?? ""));
      expect(followupDelivery).toMatchObject({
        status: "settled",
        decision: "followup",
        taskId: task.id,
      });
      const inputs = await f.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.integrationDeliveryId, followupDelivery?.id ?? ""));
      const mailbox = await f.db
        .select()
        .from(taskInputMailbox)
        .where(eq(taskInputMailbox.deliveryId, followupDelivery?.id ?? ""));
      expect([...inputs, ...mailbox]).toHaveLength(1);
      expect([...inputs, ...mailbox][0]?.payload).toContain("private follow-up");
      const deliveries = await f.db.select().from(integrationInboxDeliveries);
      expect(deliveries.map((row) => row.decision)).toEqual(["created", "followup"]);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("SLK-T05 mapping resumes a held message with a fresh eligibility refusal and no stale prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db, {
        mapped: false,
        fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [message] } },
      });
      await f.receive(message, "EVRESUMEREFUSED");
      await f.inboxPass();
      const [held] = await db.select().from(integrationInboxDeliveries);
      expect(held?.status).toBe("awaiting_identity");
      f.client.setUser({
        id: SLACK_CORE.humanUserId,
        team_id: SLACK_CORE.workspaceId,
        deleted: true,
      });
      await mapIdentityByAdmin(db, {
        accountId: f.scaffold.accountId,
        provider: "slack",
        externalWorkspaceId: SLACK_CORE.workspaceId,
        externalUserId: SLACK_CORE.humanUserId,
        userId: f.scaffold.userId,
        actorUserId: f.scaffold.userId,
      });
      await f.inboxPass();
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([
        expect.objectContaining({
          id: held?.id,
          status: "settled",
          decision: "ignored",
          reason: "context_only",
          identityHoldActive: false,
        }),
      ]);
      await f.outboxPass();
      expect(await f.createdTasks()).toHaveLength(0);
      expect(f.client.callsTo("chat.postEphemeral")).toHaveLength(0);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("SLK-T05 held mention expiry is visible as refused/identity_expired in listEvents", async () => {
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db, {
        mapped: false,
        fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [message] } },
      });
      await f.receive(message);
      await f.inboxPass();
      const seed = await f.seedLoop("mention");
      expect((await f.loops.listEvents({ loopId: seed.id })).events).toEqual([
        expect.objectContaining({ status: "awaiting_identity" }),
      ]);
      await db
        .update(integrationInboxDeliveries)
        .set({ identityExpiresAt: new Date(0), dueAt: new Date(0) });
      await f.inboxPass();
      expect((await f.loops.listEvents({ loopId: seed.id, decision: "refused" })).events).toEqual([
        expect.objectContaining({ status: "settled", reason: "identity_expired" }),
      ]);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack signed DM scope regressions", () => {
  it.each([true, false])(
    "routes signed DMs with shipped scopes (loop enabled=%s)",
    async (enabled) => {
      const { SlackApiError } = await import("@/server/integrations/slack/client");
      const { db, pglite } = await createTestDatabase();
      const message = slackCoreMessage({
        type: "message",
        channel: "DSCOPES",
        channel_type: "im",
        text: "private task with manifest scopes",
      });
      let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
      try {
        f = await createSlackCoreHarness(db, {
          fake: { replies: { [`DSCOPES:${SLACK_CORE.rootTs}`]: [message] } },
        });
        const seed = await f.seedLoop("dm");
        await f.loops.setEnabled({ loopId: seed.id, enabled });
        let membershipCalls = 0;
        f.client.conversationsMembers = () => {
          membershipCalls++;
          return Promise.reject(new SlackApiError("conversations.members", "missing_scope"));
        };
        expect((await f.receive(message, "EVDMSCOPES")).status).toBe(200);
        await f.inboxPass();
        expect(membershipCalls).toBe(0);
        const [delivery] = await db.select().from(integrationInboxDeliveries);
        expect(delivery).toMatchObject(
          enabled
            ? { status: "settled", decision: "created" }
            : { status: "settled", decision: "ignored", reason: "no_loop" },
        );
        expect(await f.createdTasks()).toHaveLength(enabled ? 1 : 0);
        const channels = await db.select().from(taskChannels);
        expect(channels).toHaveLength(enabled ? 1 : 0);
        if (enabled)
          expect(channels[0]).toMatchObject({
            kind: "dm",
            privacy: "private",
            ownerUserId: f.scaffold.userId,
            coordinates: { channel: "DSCOPES", ownerProviderUserId: SLACK_CORE.humanUserId },
          });
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("Slack signed DM mutation counterpart evidence", () => {
  it.each([false, true])("admits the mapped owner's DM mutation (delete=%s)", async (deleted) => {
    const { integrationSubjects } = await import("@/server/db/schema");
    const { db, pglite } = await createTestDatabase();
    const original = slackCoreMessage({
      type: "message",
      channel: "DDMMUTATION",
      channel_type: "im",
      text: "private task",
    });
    const f = await createSlackCoreHarness(db, {
      fake: { replies: { [`DDMMUTATION:${SLACK_CORE.rootTs}`]: [original] } },
    });
    try {
      const seed = await f.seedLoop("dm");
      await f.loops.setEnabled({ loopId: seed.id, enabled: true });
      await f.receive(original, "EVDMORIGINAL");
      await f.inboxPass();
      expect(await f.createdTasks()).toHaveLength(1);
      const revision = "1800000002.000100";
      const mutation = {
        type: "message",
        subtype: deleted ? "message_deleted" : "message_changed",
        channel: "DDMMUTATION",
        channel_type: "im",
        event_ts: revision,
        ...(deleted
          ? { deleted_ts: SLACK_CORE.rootTs, previous_message: original }
          : { message: { ...original, text: "private correction", edited: { ts: revision } } }),
      };
      expect((await f.receive(mutation, "EVDMMUTATION")).status).toBe(200);
      await f.inboxPass();
      const [inbox] = await db
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.occurrenceId, "EVDMMUTATION"));
      expect(inbox).toMatchObject({ eventClass: "input_mutation", isDelete: deleted });
      if (deleted) expect(inbox?.payload).toMatchObject({ message: {} });
      const [delivery] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.inboxId, inbox?.id ?? ""));
      expect(delivery?.status).toBe("settled");
      expect(delivery?.decision).not.toBe("ignored");
      expect(delivery?.reason).not.toBe("context_only");
      const [subject] = await db
        .select()
        .from(integrationSubjects)
        .where(eq(integrationSubjects.subjectKey, `DDMMUTATION:${SLACK_CORE.rootTs}`));
      expect(subject).toMatchObject({ tombstone: deleted, winningRevision: revision });
      expect(await f.createdTasks()).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack authenticated DM witness boundary", () => {
  it("requires occurrence actor, signed channel and installation evidence even without content", async () => {
    const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
    const { createSlackPermissionWitness, slackPermissionWitnessSchema } =
      await import("@/server/integrations/slack/sender");
    const { asSlackAccountIntegration } = await import("@/server/integrations/slack/client");
    const { db, pglite } = await createTestDatabase();
    const f = await createSlackCoreHarness(db);
    try {
      const occurrence = normalizeSlackEvent({
        integration: asSlackAccountIntegration(f.installation),
        payload: {
          event_id: "EVDMWITNESS",
          event: {
            type: "message",
            subtype: "message_deleted",
            channel: "DWITNESS",
            channel_type: "im",
            deleted_ts: SLACK_CORE.rootTs,
            event_ts: "1800000002.000100",
            previous_message: { user: SLACK_CORE.humanUserId, ts: SLACK_CORE.rootTs },
          },
        },
      });
      if (!occurrence) throw new Error("DM deletion occurrence missing");
      expect(occurrence.payload).toMatchObject({
        authenticatedActorProviderUserId: SLACK_CORE.humanUserId,
        message: {},
      });
      const witness = createSlackPermissionWitness(() => f.client);
      expect(slackPermissionWitnessSchema.parse(await witness(db, occurrence)).member).toBe(true);
      const invalidOccurrences: NormalizedOccurrence[] = [
        {
          ...occurrence,
          payload: {
            channelId: "DWITNESS",
            channelType: "im",
            message: { user: SLACK_CORE.humanUserId },
          },
        },
        {
          ...occurrence,
          payload: {
            channelId: "DWITNESS",
            channelType: "im",
            authenticatedActorProviderUserId: "UOTHER",
          },
        },
        {
          ...occurrence,
          envelope: {
            ...occurrence.envelope,
            subject: { ...occurrence.envelope.subject, channelId: "DOTHER" },
          },
        },
      ];
      for (const invalid of invalidOccurrences) {
        expect(slackPermissionWitnessSchema.parse(await witness(db, invalid)).member).toBe(false);
      }
      for (const authTest of [
        { user_id: "UOTHERBOT", team_id: SLACK_CORE.workspaceId },
        { user_id: SLACK_CORE.botUserId, team_id: "TOTHER" },
      ]) {
        f.client.authTest = () => Promise.resolve(authTest);
        expect(slackPermissionWitnessSchema.parse(await witness(db, occurrence)).member).toBe(
          false,
        );
      }
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

async function unrelatedEventsCaller(f: Awaited<ReturnType<typeof createSlackCoreHarness>>) {
  const id = randomUUID(),
    now = new Date();
  const user = {
    id,
    name: "Unrelated reader",
    email: `${id}@example.test`,
    emailVerified: true,
    image: null,
    createdAt: now,
    updatedAt: now,
  };
  await f.db.insert(users).values(user);
  await f.db.insert(members).values({
    id: randomUUID(),
    organizationId: f.scaffold.accountId,
    userId: id,
    role: "member",
    createdAt: now,
  });
  return loopRouter.createCaller({
    db: f.db,
    session: {
      user,
      session: {
        id: randomUUID(),
        userId: id,
        token: "test",
        expiresAt: new Date(Date.now() + 86400000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: f.scaffold.accountId,
      },
    },
  });
}

describe("core DM chooser and burst adapter", () => {
  async function setup(
    texts: string[],
    threaded = false,
    postMessageError?: string,
    displayName = "Ana",
  ) {
    const database = await createTestDatabase();
    const channel = "DCHOOSER";
    const messages = texts.map((text, i) =>
      slackCoreMessage({
        type: "message",
        channel_type: "im",
        channel,
        ts: `18000000${String(i).padStart(2, "0")}.000100`,
        text,
        ...(threaded && i > 0 ? { thread_ts: "1800000000.000100" } : {}),
      }),
    );
    const replies = threaded
      ? { [`${channel}:1800000000.000100`]: messages }
      : Object.fromEntries(
          messages.map((message) => [
            `${channel}:${jsonStringField(message, "ts") ?? ""}`,
            [message],
          ]),
        );
    const f = await createSlackCoreHarness(database.db, {
      fake: {
        replies,
        postMessageError,
        members: { [channel]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId] },
        users: {
          [SLACK_CORE.humanUserId]: {
            id: SLACK_CORE.humanUserId,
            team_id: SLACK_CORE.workspaceId,
            profile: { display_name: displayName, email: "slack-core@test.local" },
          },
        },
      },
    });
    const seed = await f.seedLoop("dm");
    await f.loops.setEnabled({ loopId: seed.id, enabled: true });
    return { ...database, ...f, channel, messages };
  }
  async function groups(f: Awaited<ReturnType<typeof setup>>) {
    const { createDecisionGroupJob } =
      await import("@/server/integrations/routing/decision-groups");
    const { runSlackCoreJobPass } = await import("../helpers/slack-core");
    return runSlackCoreJobPass(f.db, createDecisionGroupJob(f.db));
  }
  async function send(f: Awaited<ReturnType<typeof setup>>, i: number) {
    const message = f.messages[i];
    if (!message) throw new Error("missing test message");
    await f.receive(message, `EVCHOOSER${i}`);
    await f.inboxPass();
  }
  async function chooseStagedDocumentTarget(
    f: Awaited<ReturnType<typeof setup>>,
    mode: "new" | "existing",
  ) {
    const { slackDmChooserChoices, slackDmChooserProjections } = await import("@/server/db/schema");
    const { parseSlackCapabilityValue } =
      await import("@/server/integrations/slack/press-normalize");
    const { handleSlackInteractivityRequest } = await import("@/server/integrations/slack/ingress");
    const { signedSlackInteractivityRequest, captureSlackAfter } =
      await import("../helpers/slack-core");
    await f.outboxPass();
    const chooser = (await f.db.select().from(slackDmChooserProjections)).find(
      (row) => row.createOpId,
    );
    if (!chooser) throw new Error("missing document chooser");
    const choices = await f.db
      .select()
      .from(slackDmChooserChoices)
      .where(eq(slackDmChooserChoices.projectionId, chooser.id));
    const choice = choices.find((row) => row.outcome.kind === mode);
    if (!choice) throw new Error("missing document choice");
    const value = (JSON.stringify(f.client.calls).match(/unc\.dm\.v1\.[^"\\]+/g) ?? []).find(
      (value) => parseSlackCapabilityValue(value)?.targetId === choice.id,
    );
    if (!value) throw new Error("missing signed document chooser control");
    const after = captureSlackAfter();
    expect(
      (
        await handleSlackInteractivityRequest(
          signedSlackInteractivityRequest({
            type: "block_actions",
            team: { id: SLACK_CORE.workspaceId },
            api_app_id: SLACK_CORE.appId,
            user: { id: SLACK_CORE.humanUserId },
            channel: { id: f.channel },
            trigger_id: "document-chooser",
            message: { ts: "1800000500.1" },
            actions: [{ action_id: "unc_capability:dm.choose", action_ts: "1800000501.1", value }],
          }),
          f.installation.id,
          {
            db: f.db,
            after: after.after,
            pressClientFactory: () => f.client,
            pressBudgetMs: 20000,
          },
        )
      ).status,
    ).toBe(200);
    await after.run();
    await f.outboxPass();
    await groups(f);
    const [root] = await f.db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, chooser.rootDeliveryId));
    const taskId = root?.decisionState?.outcome?.taskId;
    if (!taskId) throw new Error("missing selected document task");
    return taskId;
  }

  it.each([
    ["new", "added", false],
    ["existing", "added", false],
    ["existing", "added", true],
    ["new", "retained", false],
    ["existing", "retained", false],
    ["new", "removed", false],
    ["existing", "removed", false],
  ] as const)(
    "staged %s chooser uses original-and-effective document mentions (%s ref, bound=%s)",
    async (mode, mention, bound) => {
      const f = await setup(["Existing document conversation", "Original staged request"]);
      try {
        const { createDocumentAsHuman, saveDocumentAsHuman } =
          await import("@/server/engine/documents");
        const {
          canvasSyncRequests,
          canvasImportRequests,
          documentBindings,
          documentBindingWork,
          integrationActionReceipts,
          slackCanvasBindingState,
          taskDocumentAttachments,
        } = await import("@/server/db/schema");
        const { runCanvasMirrorLanes } = await import("../helpers/canvas-due-work");
        const actor = { projectId: f.scaffold.projectId, userId: f.scaffold.userId };
        const document = await createDocumentAsHuman(f.db, actor, {
          placement: "library",
          title: "General Library B",
          kind: "general",
          body: "Native Library document version one",
          rationale: "Document mention provenance fixture",
        });
        const original = f.messages[1];
        if (!original) throw new Error("missing staged document message");
        original.text = `Original staged request${mention === "added" ? "" : ` <${document.wire}|Library B>`}`;
        await send(f, 0);
        await f.db
          .update(taskSubscriptions)
          .set({ hardExpiresAt: new Date(0), expiresAt: new Date(0) })
          .where(eq(taskSubscriptions.keyScope, "decision-group"));
        await send(f, 1);
        expect(
          (await f.db.select().from(integrationInboxDeliveries)).some(
            (row) => row.status === "awaiting_decision",
          ),
        ).toBe(true);
        expect(await f.db.select().from(taskDocumentAttachments)).toHaveLength(0);
        const latest = await saveDocumentAsHuman(f.db, actor, {
          documentId: document.id,
          version: document.version,
          title: document.title,
          kind: document.kind,
          body: "Current native Library document version two",
          rationale: "Activation consumes the effective native revision",
        });
        if (bound) {
          const { seedProviderDocumentBinding } = await import("../helpers/provider");
          const seeded = await seedProviderDocumentBinding(f.db, {
            integration: f.installation,
            projectId: f.scaffold.projectId,
            projectIntegrationId: must(f.binding.bindingId, "granted project binding missing"),
            documentId: document.id,
            externalId: "FMENTIONB001",
            binding: {
              origin: "owned",
              state: "live",
              desiredDocumentRevisionId: latest.revision.id,
              appliedDocumentRevisionId: latest.revision.id,
              nextPullAt: null,
            },
          });
          await f.db.insert(slackCanvasBindingState).values({
            bindingId: seeded.binding.id,
            projectId: f.scaffold.projectId,
            mirrorStatus: "active",
            conversionPhase: "editable",
          });
        }
        const editedText = `Edited staged request${mention === "removed" ? "" : ` <${document.wire}|Library B>`}`;
        const mutation = {
          type: "message",
          subtype: "message_changed",
          channel: f.channel,
          channel_type: "im",
          event_ts: "1800000003.000100",
          message: { ...original, text: editedText, edited: { ts: "1800000003.000100" } },
          previous_message: original,
        };
        expect((await f.receive(mutation, "EVDOCUMENTCHOOSEREDIT")).status).toBe(200);
        await f.inboxPass();
        const taskId = await chooseStagedDocumentTarget(f, mode);
        const attachments = await f.db
          .select()
          .from(taskDocumentAttachments)
          .where(eq(taskDocumentAttachments.taskId, taskId));
        expect(attachments).toEqual(
          mention === "removed"
            ? []
            : [
                expect.objectContaining({
                  documentId: document.id,
                  consumedRevisionId: latest.revision.id,
                  firstConsumedRevisionId: latest.revision.id,
                  grantedByUserId: f.scaffold.userId,
                  revokedAt: null,
                }),
              ],
        );
        const mailbox = await routedFollowups(f.db);
        if (mode === "new") {
          const [materialized] = await f.db.select().from(tasks).where(eq(tasks.id, taskId));
          expect(materialized?.content).toContain("Edited staged request");
          expect(materialized?.content).not.toContain("Original staged request");
          expect(mailbox.filter((row) => row.taskId === taskId)).toHaveLength(0);
        } else {
          expect(
            mailbox.some(
              (row) => row.taskId === taskId && row.payload.includes("Edited staged request"),
            ),
          ).toBe(true);
        }
        expect(mailbox.some((row) => row.payload.includes("Original staged request"))).toBe(false);
        const requests = await f.db
          .select()
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.documentId, document.id));
        expect(requests).toEqual(
          mention === "retained"
            ? [
                expect.objectContaining({
                  documentId: document.id,
                  hostTaskId: taskId,
                  reason: "mention",
                  access: true,
                }),
              ]
            : [],
        );
        expect(await f.db.select().from(canvasImportRequests)).toHaveLength(0);
        if (mention !== "retained") {
          // Sweep twice and redeliver both envelopes after restart: edits cannot arm owned output.
          f.restartIngress();
          expect((await f.receive(original, "EVCHOOSER1")).status).toBe(200);
          expect((await f.receive(mutation, "EVDOCUMENTCHOOSEREDIT")).status).toBe(200);
          await f.inboxPass();
          await groups(f);
          await f.outboxPass();
          await runCanvasMirrorLanes(f.db, { clientFactory: () => f.client });
          await runCanvasMirrorLanes(f.db, { clientFactory: () => f.client });
          expect(await f.db.select().from(canvasSyncRequests)).toHaveLength(0);
          const bindings = await f.db.select().from(documentBindings);
          expect(bindings).toHaveLength(bound ? 1 : 0);
          // Native mention pull demand is allowed even when edited text cannot arm owned output.
          if (bound) expect(bindings[0]?.nextPullAt).toBeInstanceOf(Date);
          expect(await f.db.select().from(documentBindingWork)).toHaveLength(0);
          expect(await f.db.select().from(integrationActionReceipts)).toHaveLength(0);
          expect(f.client.calls.filter((call) => call.method.startsWith("canvases."))).toEqual([]);
          expect(JSON.stringify(f.client.callsTo("chat.postMessage"))).not.toContain(
            "slack.com/docs/",
          );
        } else {
          f.restartIngress();
          await f.receive(original, "EVCHOOSER1");
          await f.receive(mutation, "EVDOCUMENTCHOOSEREDIT");
          await f.inboxPass();
          await groups(f);
          expect(await f.db.select().from(canvasSyncRequests)).toHaveLength(1);
        }
        expect(await f.createdTasks()).toHaveLength(mode === "new" ? 2 : 1);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([false, true])(
    "burst owner disposition uses frozen replies (enabled=%s)",
    async (enabled) => {
      const f = await setup(["hi", "Burst must obey the frozen replies row"]);
      try {
        await f.publishSeed("dm", {
          followups: {
            replies: { enabled, message: "Frozen reply: {event.text}" },
            repeats: { enabled: false, message: "", max: 3 },
          },
        });
        await send(f, 0);
        const [task] = await f.createdTasks();
        await f.publishSeed("dm", {
          followups: {
            replies: { enabled: !enabled, message: "Changed reply: {event.text}" },
            repeats: { enabled: false, message: "", max: 3 },
          },
        });
        await send(f, 1);
        await f.outboxPass();
        await groups(f);
        const member = (await f.db.select().from(integrationInboxDeliveries)).find(
          (row) => row.decisionSequence === 2,
        );
        expect(member).toMatchObject({
          status: "settled",
          taskId: task?.id,
          decision: enabled ? "followup" : "deduped",
          reason: enabled ? null : "followup_disabled",
        });
        const mailbox = await routedFollowups(f.db);
        expect(mailbox).toHaveLength(enabled ? 1 : 0);
        if (enabled) expect(mailbox[0]?.payload).toContain("Frozen reply:");
        else expect((await f.createdTasks())[0]?.title).toBe("DM with Ana");
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("cancelled unstarted DM releases its absent assignment and task deletion cascades plaintext", async () => {
    const f = await setup(["Sensitive request before any runtime starts"]);
    try {
      await f.db
        .update(runtimes)
        .set({ status: "disconnected", connectionLeaseAt: null })
        .where(eq(runtimes.id, f.runtimeId));
      await send(f, 0);
      await f.outboxPass();
      const [task] = await f.createdTasks();
      if (!task?.inboxDeliveryId) throw new Error("missing task leader");
      const { taskStates } = await import("@/server/db/schema");
      const { runGuardedTerminalCommand } = await import("@/server/task-state/terminal-writers");
      expect(
        await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id)),
      ).toHaveLength(0);
      const [state] = await f.db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      if (state?.phase !== "setup") throw new Error("task already started");
      const closed = await runGuardedTerminalCommand(f.db, {
        taskId: task.id,
        commandId: randomUUID(),
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: state.phase,
          closure: { outcome: "abandoned", cause: "user" },
        },
      });
      expect(closed.applied).toBe(true);
      const [root] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, task.inboxDeliveryId));
      expect(root?.decisionRuntimeSettledAt).toBeInstanceOf(Date);
      expect(root?.decisionState?.runtimeThrough).toBe(1);
      expect(root?.routingTrace).toContainEqual({
        step: "runtime_sequence",
        reason: "task_cancelled_before_assignment",
      });
      await f.outboxPass();
      // The task-retention worker's final delete also removes all task-owned claims/queues.
      await f.db.delete(tasks).where(eq(tasks.id, task.id));
      expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
      expect(await f.db.select().from(taskSubscriptions)).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("deleted task releases orphaned runtime evidence without an assignment ACK", async () => {
    const f = await setup(["Orphaned inbox plaintext must expire"]);
    try {
      await send(f, 0);
      await f.outboxPass();
      const [task] = await f.createdTasks();
      if (!task?.inboxDeliveryId) throw new Error("missing task leader");
      const [leader] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, task.inboxDeliveryId));
      expect(leader?.decisionRuntimeSettledAt).toBeNull();
      await f.db.delete(tasks).where(eq(tasks.id, task.id));
      expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("successful quote activation ends its retry episode across worker restart and the retry deadline", async () => {
    const f = await setup(["Original ordinary opener", "Delayed quote followup"]);
    try {
      await send(f, 0);
      await send(f, 1);
      await groups(f); // Pending quote is a genuine failed attempt, not injected retry metadata.
      const root = (await f.db.select().from(integrationInboxDeliveries)).find(
        (row) => row.decisionState,
      );
      expect(root?.decisionRetryFirstFailedAt).toBeInstanceOf(Date);
      if (!root?.decisionRetryFirstFailedAt) throw new Error("missing retry episode");
      const { createDecisionGroupJob } =
        await import("@/server/integrations/routing/decision-groups");
      await f.outboxPass();
      f.restartIngress();
      const activation = createDecisionGroupJob(f.db);
      const claimed = await activation.claim(f.db, {
        limit: 32,
        now: new Date(Date.now() + 10000),
      });
      expect(claimed).toHaveLength(1);
      for (const item of claimed) await activation.run(item);
      // Simulate process loss after activation commits: do not call scheduler completion.
      const [done] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, root.id));
      expect(done).toMatchObject({
        status: "settled",
        decisionDueAt: null,
        decisionClaimToken: null,
        decisionClaimUntil: null,
        decisionRetryNotBefore: null,
        decisionRetryAttempts: 0,
        decisionRetryFirstFailedAt: null,
        decisionRetryGaveUpAt: null,
        decisionState: { phase: "active", drainedThrough: 2 },
      });
      const restarted = createDecisionGroupJob(f.db);
      expect(await restarted.claim(f.db, { limit: 32 })).toHaveLength(0);
      expect(
        await restarted.claim(f.db, {
          limit: 32,
          now: new Date(root.decisionRetryFirstFailedAt.getTime() + 86400001),
        }),
      ).toHaveLength(0);
      expect(
        (
          await f.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, root.id))
        )[0]?.decisionState?.phase,
      ).toBe("active");
      expect(await routedFollowups(f.db)).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    ["  «Ana»\n Member  ", "Ana Member"],
    ["", SLACK_CORE.humanUserId],
  ])("uses a sanitized sender placeholder for display name %j", async (name, expected) => {
    const f = await setup(["hi"], false, undefined, name);
    try {
      await send(f, 0);
      expect((await f.createdTasks())[0]?.title).toBe(`DM with ${expected}`);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("creates directly, quotes top-level burst input before activation, and promotes a short-opener title once", async () => {
    const f = await setup([
      "hi",
      "Investigate invoice synchronization",
      "A different substantive request",
    ]);
    try {
      await send(f, 0);
      const [task] = await f.createdTasks();
      if (!task) throw new Error("missing created DM task");
      await routedCoordinator(f, task.id);
      expect(task.title).toBe("DM with Ana");
      const [claim] = await f.db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.keyScope, "decision-group"));
      expect(claim?.hardExpiresAt?.getTime()).toBe(task.createdAt.getTime() + 90_000);
      const { slackDmChooserProjections } = await import("@/server/db/schema");
      expect((await f.db.select().from(slackDmChooserProjections))[0]?.createOpId).toBeNull();
      await send(f, 1);
      expect(await f.createdTasks()).toHaveLength(1);
      expect(await f.db.select().from(taskInputMailbox)).toHaveLength(0);
      await f.outboxPass();
      await groups(f);
      const [promoted] = await f.db.select().from(tasks).where(eq(tasks.id, task.id));
      if (!promoted) throw new Error("missing promoted task");
      expect(promoted.title).toBe("Investigate invoice synchronization");
      expect(promoted.integrationProvenance?.title).toEqual([
        { text: promoted.title, trusted: false },
      ]);
      expect(promoted.textSeq).toBeGreaterThan(task.textSeq);
      expect(promoted.cardChangeSeq).toBeGreaterThan(task.cardChangeSeq ?? 0);
      expect(publishedTextSeqs.get(task.id)).toContain(promoted.textSeq);
      expect(await routedFollowups(f.db)).toHaveLength(1);
      await send(f, 2);
      await f.outboxPass();
      await groups(f);
      expect((await f.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.title).toBe(
        promoted.title,
      );
      expect(await routedFollowups(f.db)).toHaveLength(2);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });
  it("releases a permanently failed moved-message quote with visible failure and one input", async () => {
    const f = await setup(
      ["Original conversation", "Burst survives a permanent quote failure"],
      false,
      "channel_not_found",
    );
    try {
      await send(f, 0);
      await send(f, 1);
      await f.outboxPass();
      await groups(f);
      const deliveries = await f.db.select().from(integrationInboxDeliveries);
      const root = deliveries.find((row) => row.decisionState);
      expect(root?.activationGate?.released).toBe("failed");
      expect(root?.routingTrace).toContainEqual({
        step: "activation_gate",
        reason: "quote_failed",
      });
      expect(await routedFollowups(f.db)).toHaveLength(1);
      await groups(f);
      expect(await routedFollowups(f.db)).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["count", "bytes"] as const)(
    "refuses only the member exceeding the staged %s bound with visible feedback",
    async (bound) => {
      const staged =
        bound === "count"
          ? Array.from({ length: 11 }, (_, i) => `Staged message ${String(i)}`)
          : ["é".repeat(20_000), "é"];
      const f = await setup(["Original open conversation", ...staged]);
      try {
        await send(f, 0);
        await f.db
          .update(taskSubscriptions)
          .set({ hardExpiresAt: new Date(0), expiresAt: new Date(0) })
          .where(eq(taskSubscriptions.keyScope, "decision-group"));
        for (let i = 1; i < f.messages.length; i++) await send(f, i);
        const deliveries = await f.db.select().from(integrationInboxDeliveries);
        expect(deliveries.filter((row) => row.status === "awaiting_decision")).toHaveLength(
          bound === "count" ? 10 : 1,
        );
        expect(
          deliveries.filter((row) => row.reason === "decision_capacity_exceeded"),
        ).toHaveLength(1);
        expect(await f.createdTasks()).toHaveLength(1);
        await f.outboxPass();
        expect(JSON.stringify(f.client.calls)).toContain("10-message / 40,000-byte limit");
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each([
    ["existing", "sent"],
    ["new", "sent"],
    ["new", "timeout"],
    ["new", "failed"],
  ] as const)(
    "posts a signed chooser and reserves one %s target before the ordered quote-gated drain (quote %s)",
    async (mode, quote) => {
      const f = await setup([
        "First substantive conversation",
        "Second separate conversation",
        "Additional held message",
      ]);
      try {
        await send(f, 0);
        const [task] = await f.createdTasks();
        if (!task) throw new Error("missing created DM task");
        await f.db
          .update(taskSubscriptions)
          .set({ hardExpiresAt: new Date(0), expiresAt: new Date(0) })
          .where(eq(taskSubscriptions.keyScope, "decision-group"));
        await send(f, 1);
        await send(f, 2);
        const { slackDmChooserChoices, slackDmChooserProjections } =
          await import("@/server/db/schema");
        const rows = await f.db.select().from(slackDmChooserProjections);
        const chooser = rows.find((row) => row.createOpId);
        if (!chooser) throw new Error("missing chooser");
        const choices = await f.db
          .select()
          .from(slackDmChooserChoices)
          .where(eq(slackDmChooserChoices.projectionId, chooser.id));
        const choice = choices.find((row) => row.outcome.kind === mode);
        if (!choice) throw new Error("missing choice");
        if (mode === "existing") expect(choice.outcome).toMatchObject({ taskId: task.id });
        // Install preserved historical choice bytes before the signed control is used.
        // The current root must compare semantically with this historical witness.
        let historicalOutcome: string | null = null;
        if (choice.outcome.kind === "new") {
          const { loopId, ...rest } = choice.outcome;
          historicalOutcome = JSON.stringify({ ...rest, templateId: loopId });
          await f.db
            .execute(sql`UPDATE slack_dm_chooser_choices SET outcome = ${historicalOutcome}::jsonb
            WHERE id = ${choice.id}`);
        }
        await f.outboxPass();
        const { parseSlackCapabilityValue } =
          await import("@/server/integrations/slack/press-normalize");
        const token = (JSON.stringify(f.client.calls).match(/unc\.dm\.v1\.[^"\\]+/g) ?? []).find(
          (value) => parseSlackCapabilityValue(value)?.targetId === choice.id,
        );
        if (!token) throw new Error("missing signed control");
        expect(token.length).toBeLessThanOrEqual(150);
        const { handleSlackInteractivityRequest } =
          await import("@/server/integrations/slack/ingress");
        const { signedSlackInteractivityRequest, captureSlackAfter } =
          await import("../helpers/slack-core");
        const after = captureSlackAfter();
        const press = {
          type: "block_actions",
          team: { id: SLACK_CORE.workspaceId },
          api_app_id: SLACK_CORE.appId,
          user: { id: SLACK_CORE.humanUserId },
          channel: { id: f.channel },
          trigger_id: "choose-once",
          message: { ts: "1800000500.1" },
          actions: [
            { action_id: "unc_capability:dm.choose", action_ts: "1800000501.1", value: token },
          ],
        };
        expect(
          (
            await handleSlackInteractivityRequest(
              signedSlackInteractivityRequest(press),
              f.installation.id,
              {
                db: f.db,
                after: after.after,
                pressClientFactory: () => f.client,
                pressBudgetMs: 20000,
              },
            )
          ).status,
        ).toBe(200);
        await after.run();
        const [selected] = await f.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, chooser.rootDeliveryId));
        expect(selected?.decisionState?.phase).toBe("activating");
        expect(selected?.decisionReserved).toBe(true);
        expect(await f.db.select().from(taskInputMailbox)).toHaveLength(0);
        f.restartIngress();
        if (quote === "timeout") {
          if (!selected?.activationGate) throw new Error("missing quote gate");
          await f.db
            .update(integrationInboxDeliveries)
            .set({
              activationGate: {
                ...selected.activationGate,
                deadline: new Date(0).toISOString(),
              },
            })
            .where(eq(integrationInboxDeliveries.id, selected.id));
        } else if (quote === "failed") {
          if (!selected?.activationGate) throw new Error("missing quote gate");
          const { integrationOutbox } = await import("@/server/db/schema");
          await f.db
            .update(integrationOutbox)
            .set({ status: "failed", lastErrorCode: "channel_not_found" })
            .where(eq(integrationOutbox.id, selected.activationGate.outboxId));
        } else await f.outboxPass();
        await groups(f);
        if (quote !== "sent") {
          const [activated] = await f.db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, chooser.rootDeliveryId));
          expect(activated?.activationGate?.released).toBe(quote);
          expect(activated?.routingTrace).toContainEqual({
            step: "activation_gate",
            reason: `quote_${quote}`,
          });
          expect(activated?.decision).toBe("created");
          await groups(f);
        }
        if (historicalOutcome !== null) {
          const stored = await f.db.execute<{ outcome: string }>(sql`SELECT outcome::text AS outcome
            FROM slack_dm_chooser_choices WHERE id = ${choice.id}`);
          expect(JSON.parse(must(stored.rows[0], "historical choice").outcome)).toEqual(
            JSON.parse(historicalOutcome),
          );
        }
        expect(await f.createdTasks()).toHaveLength(mode === "existing" ? 1 : 2);
        expect(
          (await f.createdTasks()).some(
            (task) => task.id === selected?.decisionState?.outcome?.taskId,
          ),
        ).toBe(true);
        const selectedTaskId = selected?.decisionState?.outcome?.taskId;
        if (!selectedTaskId) throw new Error("missing selected task");
        await routedCoordinator(f, selectedTaskId);
        if (mode === "new") {
          // This member precedes first start inside the group transaction. First
          // start arms its mailbox row; run that delivery lane, not task dispatch.
          const backlog = (await f.db.select().from(taskInputMailbox)).filter(
            (row) => row.taskId === selectedTaskId && row.drainedAt === null,
          );
          expect(backlog).toHaveLength(1);
          expect(backlog[0]?.dueAt).toBeInstanceOf(Date);
          const { createIntegrationMailboxJob } =
            await import("@/server/integrations/routing/mailbox");
          const { runSlackCoreJobPass } = await import("../helpers/slack-core");
          expect(await runSlackCoreJobPass(f.db, createIntegrationMailboxJob(f.db))).toHaveLength(
            1,
          );
        }
        const inputs = await routedFollowups(f.db);
        expect(inputs).toHaveLength(mode === "existing" ? 2 : 1);
        const accepted = await f.db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.decisionGroupId, chooser.rootDeliveryId));
        expect(accepted).toEqual([
          expect.objectContaining({ decision: "followup", decisionSequence: 2 }),
        ]);
        if (mode === "existing") {
          const seed = await f.seedLoop("dm");
          const caller = await unrelatedEventsCaller(f);
          const listed = await caller.listEvents({ loopId: seed.id });
          const dmRows = listed.events.filter(
            (row) => row.decision === "created" || row.decision === "followup",
          );
          expect(new Set(dmRows.map((row) => row.decision))).toEqual(
            new Set(["created", "followup"]),
          );
          for (const row of dmRows) {
            expect(row).toMatchObject({ taskId: task.id });
            // The list and detail share the same task-linked DTO.
            expect(row.taskId).toBe(task.id);
          }
          for (const decision of ["created", "followup"] as const)
            expect(
              (await caller.listEvents({ loopId: seed.id, decision })).events.every(
                (row) => row.taskId === task.id,
              ),
            ).toBe(true);
        }
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each(["thread", "custom", "manual"] as const)(
    "preserves %s title policy through signed threaded input",
    async (mode) => {
      const f = await setup(
        ["hi", "Investigate the billing service", "Another substantive request"],
        true,
      );
      try {
        if (mode === "custom") await f.publishSeed("dm", { title: "Explicit loop title" });
        await send(f, 0);
        const [task] = await f.createdTasks();
        if (!task) throw new Error("missing created DM task");
        if (mode === "manual")
          await f.db
            .update(tasks)
            .set({ title: "Owner's manual title" })
            .where(eq(tasks.id, task.id));
        await send(f, 1);
        const [renamed] = await f.db.select().from(tasks).where(eq(tasks.id, task.id));
        expect(renamed?.title).toBe(
          mode === "thread"
            ? "Investigate the billing service"
            : mode === "custom"
              ? "Explicit loop title"
              : "Owner's manual title",
        );
        await send(f, 2);
        expect((await f.db.select().from(tasks).where(eq(tasks.id, task.id)))[0]?.title).toBe(
          renamed?.title,
        );
        expect(await f.createdTasks()).toHaveLength(1);
      } finally {
        f.dispose();
        await destroyTestDatabase(f.pglite);
      }
    },
  );
  it("renews the same chooser controls when a join extends expiry and accepts a refreshed press after the first token expires", async () => {
    const f = await setup([
      "Existing substantive task",
      "A new held request",
      "The next held request",
    ]);
    try {
      await send(f, 0);
      await f.db
        .update(taskSubscriptions)
        .set({ hardExpiresAt: new Date(0), expiresAt: new Date(0) })
        .where(eq(taskSubscriptions.keyScope, "decision-group"));
      vi.mocked(dueWorkPoke.wakeDueWorkJobs).mockClear();
      await send(f, 1);
      expect(dueWorkPoke.wakeDueWorkJobs).toHaveBeenCalledWith(["integration-decision-group"]);
      const { slackDmChooserProjections, slackDmChooserChoices } =
        await import("@/server/db/schema");
      const [projection] = (await f.db.select().from(slackDmChooserProjections)).filter(
        (row) => row.createOpId,
      );
      if (!projection) throw new Error("missing chooser");
      await f.db
        .update(integrationInboxDeliveries)
        .set({ decisionExpiresAt: new Date(Date.now() + 3500) })
        .where(eq(integrationInboxDeliveries.id, projection.rootDeliveryId));
      await f.outboxPass();
      const { parseSlackCapabilityValue } =
        await import("@/server/integrations/slack/press-normalize");
      const [choice] = (
        await f.db
          .select()
          .from(slackDmChooserChoices)
          .where(eq(slackDmChooserChoices.projectionId, projection.id))
      ).filter((choice) => choice.outcome.kind === "existing");
      const tokens = () =>
        (JSON.stringify(f.client.calls).match(/unc\.dm\.v1\.[^"\\]+/g) ?? []).filter(
          (value) => parseSlackCapabilityValue(value)?.targetId === choice?.id,
        );
      const initial = tokens()[0];
      if (!initial) throw new Error("missing initial control");
      const first = parseSlackCapabilityValue(initial);
      if (!first) throw new Error("invalid initial control");
      await send(f, 2);
      await f.outboxPass();
      const refreshed = tokens().at(-1);
      if (!refreshed) throw new Error("missing renewed control");
      expect(parseSlackCapabilityValue(refreshed)?.exp).toBeGreaterThan(first.exp);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, first.exp * 1000 - Date.now() + 25)),
      );
      const { verifyCapabilityTarget } = await import("@/server/integrations/routing/capabilities");
      expect(verifyCapabilityTarget(first)).toBe(false);
      const renewed = parseSlackCapabilityValue(refreshed);
      if (!renewed) throw new Error("invalid renewed control");
      expect(verifyCapabilityTarget(renewed)).toBe(true);
      const { handleSlackInteractivityRequest } =
        await import("@/server/integrations/slack/ingress");
      const { signedSlackInteractivityRequest, captureSlackAfter } =
        await import("../helpers/slack-core");
      const after = captureSlackAfter();
      const payload = {
        type: "block_actions",
        team: { id: SLACK_CORE.workspaceId },
        api_app_id: SLACK_CORE.appId,
        user: { id: SLACK_CORE.humanUserId },
        channel: { id: f.channel },
        trigger_id: "refreshed-choice",
        message: { ts: "1800000600.1" },
        actions: [
          { action_id: "unc_capability:dm.choose", action_ts: "1800000601.1", value: refreshed },
        ],
      };
      await handleSlackInteractivityRequest(
        signedSlackInteractivityRequest(payload),
        f.installation.id,
        { db: f.db, after: after.after, pressClientFactory: () => f.client, pressBudgetMs: 20000 },
      );
      await after.run();
      const [root] = await f.db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, projection.rootDeliveryId));
      expect(root?.decisionState?.outcome?.kind).toBe("existing");
      expect(
        (await f.db.select().from(slackDmChooserProjections)).filter((row) => row.createOpId),
      ).toHaveLength(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(f.pglite);
    }
  });
});
