import { flushBackgroundWork } from "@/server/engine/background";
import { randomUUID } from "node:crypto";
import {
  createSlackPermissionWitness,
  revalidateSlackPermission,
} from "@/server/integrations/slack/sender";
import { normalizeSlackEvent } from "@/server/integrations/slack/normalize";
import { loadSlackAccountIntegration } from "@/server/integrations/slack/provider-storage";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import {
  events,
  externalIdentities,
  taskStates,
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
} from "@/server/db/schema";
import { and, eq } from "drizzle-orm";
import { members, taskChannels, tasks } from "@/server/db/schema";
import { scaffoldTask } from "../helpers/fixtures";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEnvGatedSlackClient,
  resetEnvGatedSlackFake,
  registerEnvGatedSlackFakeBinding,
} from "@/server/integrations/slack/client";
import { dispatchSlackEntityDetails } from "@/server/integrations/slack/entity-details-registry";
import { RESULT_CARD_EXTERNAL_REF_TYPE } from "@/server/integrations/slack/result-card-render";
import { readSlackReviewCapabilityView } from "@/server/integrations/slack/review-capability";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { must } from "../helpers/assert";
import { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";
import { slackDmChooserProjections, taskSubscriptions } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import type { ScaffoldResult } from "../helpers/fixtures";
import {
  REVIEWER_SLACK_USER,
  seedSlackReviewFixture,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";

function callerContext(db: TestDb, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: `session-${scaffold.userId}`,
        userId: scaffold.userId,
        token: "test-token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let fixture: SlackReviewFixture;

function mintInput(overrides: Partial<{ integrationId: string; taskId: string }> = {}) {
  return {
    projectId: fixture.task.projectId,
    integrationId: overrides.integrationId ?? fixture.slack.binding.id,
    taskId: overrides.taskId ?? fixture.task.taskId,
    slackUserId: REVIEWER_SLACK_USER,
  };
}

describe("Slack review capability E2E seams", () => {
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    fixture = await seedSlackReviewFixture(db);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    setSlackRoutingClientFactory();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  it("refuses both seams outside the capstone gate", async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "");
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    await expect(caller.mintSlackReviewCapability(mintInput())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.expireSlackReviewCapabilities({
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("mints the embed path for the task's card, then expires it", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const minted = await caller.mintSlackReviewCapability(mintInput());
    if (minted.kind !== "minted") throw new Error(`not minted: ${minted.kind}`);
    expect(minted.path).toMatch(/^\/embed\/slack\/result\/[A-Za-z0-9_-]{43}$/);
    const token = minted.path.split("/").pop() ?? "";
    expect((await readSlackReviewCapabilityView(db, token)).attempt.number).toBe(1);

    await expect(
      caller.expireSlackReviewCapabilities({
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
      }),
    ).resolves.toEqual({ expired: 1 });
    await expect(readSlackReviewCapabilityView(db, token)).rejects.toMatchObject({
      code: "capability_invalid",
    });
  });

  it("answers unlinked for an unmapped Slack user", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    await expect(
      caller.mintSlackReviewCapability({ ...mintInput(), slackUserId: "U_STRANGER" }),
    ).resolves.toEqual({ kind: "unlinked" });
  });

  it("finds no card for another binding or task of the project", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    await expect(
      caller.mintSlackReviewCapability(mintInput({ integrationId: "missing-binding" })),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.mintSlackReviewCapability(mintInput({ taskId: "missing-task" })),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("Bounded Slack DM fixture aging", () => {
  let dm: Awaited<ReturnType<typeof createSlackCoreHarness>>;
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    dm = await createSlackCoreHarness(db, {
      fake: {
        members: {
          DCORE: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
          [SLACK_CORE.channelId]: [SLACK_CORE.botUserId, SLACK_CORE.humanUserId],
        },
      },
    });
  });
  afterEach(async () => {
    dm.dispose();
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });
  async function createdBurst() {
    // This fixture tests the aging boundary, independently of the default-enabled seed journey.
    const seed = await dm.seedLoop("dm");
    await dm.loops.setEnabled({ loopId: seed.id, enabled: true });
    const event = slackCoreMessage({
      type: "message",
      channel: "DCORE",
      channel_type: "im",
      text: "A private request",
    });
    dm.seedRemoteMessage(event);
    expect((await dm.receive(event)).status).toBe(200);
    await dm.inboxPass();
    const [task] = await dm.createdTasks();
    if (!task) throw new Error("DM burst task missing");
    const [claim] = await db
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.taskId, task.id),
          eq(taskSubscriptions.keyScope, "decision-group"),
        ),
      );
    if (!claim?.orderingGroupId) throw new Error("DM burst claim missing");
    const [root] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, claim.orderingGroupId));
    if (!root) throw new Error("DM group missing");
    const input = {
      projectId: dm.scaffold.projectId,
      integrationId: must(dm.binding.bindingId, "Required DM fixture evidence"),
      rootDeliveryId: root.id,
      expectedGeneration: root.decisionGeneration,
      mode: "outside_burst" as const,
    };
    const caller = e2eRouter.createCaller(callerContext(db, dm.scaffold));
    return { task, claim, root, input, caller };
  }
  async function closedThread() {
    await dm.publishSeed("mention", {
      afterClose: { mode: "reopen", ttlDays: 7 },
      followups: {
        repeats: { enabled: false, message: "", max: 3 },
        replies: { enabled: true, message: "{event.text}" },
      },
    });
    const original = slackCoreMessage({
      channel_type: "channel",
      ts: "1800000001.000100",
      thread_ts: SLACK_CORE.rootTs,
    });
    dm.seedRemoteMessage(
      slackCoreMessage({ type: "message", text: "Earlier human thread context." }),
    );
    dm.seedRemoteMessage(original);
    await dm.receive(original, "EVF09TIMECREATION");
    await dm.inboxPass();
    expect(
      (await db.select().from(integrationInboxDeliveries)).map(
        ({ status, decision, reason, routingTrace }) => ({
          status,
          decision,
          reason,
          routingTrace,
        }),
      ),
    ).toContainEqual(expect.objectContaining({ decision: "created" }));
    const task = must((await dm.createdTasks())[0], "Required F09 fixture evidence");
    await flushBackgroundWork();
    const [started] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
    expect(started).toMatchObject({ phase: "plan", cycle: 1 });
    if (!started) throw new Error("Canonical F09 start state missing");
    const { runGuardedTerminalCommand } = await import("@/server/task-state/terminal-writers");
    const closed = await runGuardedTerminalCommand(db, {
      taskId: task.id,
      commandId: crypto.randomUUID(),
      expectedRevision: started.lifecycleVersion,
      expectedCycle: started.cycle,
      ingress: "browser",
      actionOwner: { ownerKind: "task", ownerId: null },
      proposal: {
        type: "close",
        fromPhase: "plan",
        closure: { outcome: "success", cause: "user" },
      },
    });
    expect(closed).toMatchObject({
      applied: true,
      state: { phase: "closed", outcome: "success", cycle: 1 },
    });
    const root = must(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.taskId, task.id))
      )[0],
      "Required F09 creation delivery",
    );
    const caller = e2eRouter.createCaller(callerContext(db, dm.scaffold));
    const input = {
      projectId: dm.scaffold.projectId,
      integrationId: must(dm.binding.bindingId, "Required F09 fixture evidence"),
      rootDeliveryId: root.id,
      expectedCycle: 1,
      mode: "inside_success_ttl" as const,
    };
    const anchors = async () => ({
      task: must(
        (await db.select().from(tasks).where(eq(tasks.id, task.id)).orderBy(tasks.id))[0],
        "Required F09 fixture evidence",
      ),
      state: must(
        (
          await db
            .select()
            .from(taskStates)
            .where(eq(taskStates.taskId, task.id))
            .orderBy(taskStates.taskId)
        )[0],
        "Required F09 fixture evidence",
      ),
      // Compare full rows by identity, not by the scan order of updated tuples.
      events: await db.select().from(events).where(eq(events.taskId, task.id)).orderBy(events.id),
      claims: await db
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.taskId, task.id))
        .orderBy(taskSubscriptions.id),
    });
    return { task, closed, root, caller, input, anchors };
  }
  it.each(["inside_success_ttl", "outside_success_ttl"] as const)(
    "ages only the F09 success TTL anchors for %s",
    async (mode) => {
      const f = await closedThread();
      const unrelated = await scaffoldTask(db);
      const peer = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, unrelated.taskId))
        .orderBy(taskStates.taskId);
      const before = await f.anchors();
      const aged = await f.caller.ageSlackDmFixtureTime({ ...f.input, mode });
      expect(aged.mode).toBe(mode);
      expect(aged.after.deadline.getTime() - aged.now.getTime()).toBe(
        mode === "inside_success_ttl" ? 60000 : -60000,
      );
      expect(aged.deltaMs).toBeGreaterThan(0);
      expect(aged.deltaMs).toBeLessThanOrEqual(7 * 86400000 + 60000);
      const after = await f.anchors();
      expect(after.task).toEqual({
        ...before.task,
        cardChangeSeq: must(before.task.cardChangeSeq, "Required task publication cursor") + 1,
      });
      expect(after.state).toEqual({
        ...before.state,
        phaseChangedAt: aged.after.closedAt,
        finishedAt: aged.after.closedAt,
        ...(before.state.projectionUpdatedAt?.getTime() === before.state.finishedAt?.getTime()
          ? { projectionUpdatedAt: aged.after.closedAt }
          : {}),
      });
      expect(after.events).toEqual(
        before.events.map((row) =>
          row.id === f.closed.eventId ? { ...row, createdAt: aged.after.closedAt } : row,
        ),
      );
      expect(after.claims).toEqual(
        before.claims.map((row) =>
          row.purpose === "continuation" &&
          row.followupRow === "replies" &&
          row.status === "reopenable"
            ? {
                ...row,
                closedAt: new Date(
                  must(row.closedAt, "Required F09 fixture evidence").getTime() - aged.deltaMs,
                ),
                expiresAt: new Date(
                  must(row.expiresAt, "Required F09 fixture evidence").getTime() - aged.deltaMs,
                ),
              }
            : row,
        ),
      );
      expect(
        await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, unrelated.taskId))
          .orderBy(taskStates.taskId),
      ).toEqual(peer);
      const { loadTaskLifecycleReplay } = await import("@/server/lifecycle/projector");
      expect((await loadTaskLifecycleReplay(db, f.task.id)).state).toMatchObject({
        phase: "closed",
        outcome: "success",
        cycle: 1,
        finishedAt: aged.after.closedAt,
      });
      await expect(f.caller.ageSlackDmFixtureTime({ ...f.input, mode })).rejects.toMatchObject({
        code: "CONFLICT",
      });
    },
  );
  it("keeps F09 aging gated, current-owner/cycle scoped and rejects malformed or leased anchors without writes", async () => {
    const f = await closedThread();
    const before = await f.anchors();
    for (const [key, value] of [
      ["E2E_DB", "vitest"],
      ["UNC_SLACK_FAKE", "0"],
    ] as const) {
      vi.stubEnv(key, value);
      await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
    }
    for (const patch of [
      { expectedCycle: 2 },
      { integrationId: "missing" },
      { projectId: "missing" },
    ])
      await expect(f.caller.ageSlackDmFixtureTime({ ...f.input, ...patch })).rejects.toThrow();
    const foreign = await scaffoldTask(db);
    await expect(
      e2eRouter.createCaller(callerContext(db, foreign)).ageSlackDmFixtureTime(f.input),
    ).rejects.toThrow();
    const identity = must(
      (
        await db
          .select()
          .from(externalIdentities)
          .where(
            and(
              eq(externalIdentities.accountId, dm.scaffold.accountId),
              eq(externalIdentities.externalUserId, SLACK_CORE.humanUserId),
            ),
          )
      )[0],
      "Required F09 source identity",
    );
    await db.insert(members).values({
      id: "f09-time-peer-member",
      organizationId: dm.scaffold.accountId,
      userId: foreign.userId,
      role: "member",
      createdAt: new Date(),
    });
    await db
      .update(externalIdentities)
      .set({ userId: foreign.userId })
      .where(eq(externalIdentities.id, identity.id));
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await f.anchors()).toEqual(before);
    await db
      .update(externalIdentities)
      .set({ userId: identity.userId })
      .where(eq(externalIdentities.id, identity.id));
    const channel = must(
      (
        await db
          .select()
          .from(taskChannels)
          .where(and(eq(taskChannels.taskId, f.task.id), eq(taskChannels.provider, "slack")))
      )[0],
      "Required F09 source channel",
    );
    await db
      .update(taskChannels)
      .set({ coordinates: { ...channel.coordinates, channel: "COTHER" } })
      .where(eq(taskChannels.id, channel.id));
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await f.anchors()).toEqual(before);
    await db
      .update(taskChannels)
      .set({ coordinates: channel.coordinates })
      .where(eq(taskChannels.id, channel.id));
    await db
      .update(integrationInboxDeliveries)
      .set({ claimToken: crypto.randomUUID(), claimUntil: new Date(Date.now() + 60000) })
      .where(eq(integrationInboxDeliveries.id, f.root.id));
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await f.anchors()).toEqual(before);
    await db
      .update(integrationInboxDeliveries)
      .set({ claimToken: null, claimUntil: null })
      .where(eq(integrationInboxDeliveries.id, f.root.id));
    const claim = must(
      before.claims.find((row) => row.status === "reopenable" && row.followupRow === "replies"),
      "Required F09 continuation claim",
    );
    await db
      .update(taskSubscriptions)
      .set({
        expiresAt: new Date(must(claim.expiresAt, "Required F09 fixture evidence").getTime() - 1),
      })
      .where(eq(taskSubscriptions.id, claim.id));
    const malformed = await f.anchors();
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await f.anchors()).toEqual(malformed);
  });
  it("reads owned DM mutation receipts without exposing another sender or channel", async () => {
    const f = await createdBurst();
    const scope = {
      projectId: dm.scaffold.projectId,
      taskId: f.task.id,
      integrationId: f.input.integrationId,
    };
    const original = slackCoreMessage({
      type: "message",
      channel: "DCORE",
      channel_type: "im",
      text: "A private request",
    });
    const edit = {
      type: "message",
      subtype: "message_changed",
      channel: "DCORE",
      channel_type: "im",
      event_ts: "1800000002.000100",
      message: { ...original, text: "Corrected private request" },
    };
    await dm.receive(edit, "EVOWNEDMUTATION");
    await dm.inboxPass();
    await dm.receive(edit, "EVOWNEDMUTATION");
    const evidence = await f.caller.getSlackDmSourceEvidence(scope);
    expect(evidence.subjects).toHaveLength(1);
    expect(evidence.subjects[0]).toMatchObject({
      winningRevision: edit.event_ts,
      tombstone: false,
    });
    expect(evidence.receipts).toHaveLength(1);
    expect(evidence.receipts[0]).toMatchObject({ status: "settled", decision: "followup" });
    expect(JSON.stringify(evidence)).not.toMatch(/Corrected private request|xoxb-|signingSecret/);
    for (const [suffix, mutation] of [
      [
        "ACTOR",
        { ...edit, event_ts: "1800000003.000100", message: { ...edit.message, user: "UOTHER" } },
      ],
      ["CHANNEL", { ...edit, event_ts: "1800000004.000100", channel: "DOTHER" }],
    ] as const) {
      expect((await dm.receive(mutation, `EVOTHER${suffix}`)).status).toBe(200);
    }
    expect((await f.caller.getSlackDmSourceEvidence(scope)).receipts).toEqual(evidence.receipts);
    await expect(
      f.caller.getSlackDmSourceEvidence({ ...scope, integrationId: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const foreign = await scaffoldTask(db);
    await expect(
      e2eRouter.createCaller(callerContext(db, foreign)).getSlackDmSourceEvidence(scope),
    ).rejects.toThrow();
    for (const [key, value] of [
      ["E2E_DB", "vitest"],
      ["UNC_SLACK_FAKE", "0"],
    ] as const) {
      vi.stubEnv(key, value);
      await expect(f.caller.getSlackDmSourceEvidence(scope)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
    }
  });
  it("exposes physical DM overflow feedback only for a confirmed owned decision root", async () => {
    const f = await createdBurst();
    await f.caller.ageSlackDmFixtureTime(f.input);
    for (let index = 0; index < 11; index++) {
      const event = slackCoreMessage({
        type: "message",
        channel: "DCORE",
        channel_type: "im",
        ts: `18000000${String(index + 10).padStart(2, "0")}.000100`,
        text: `Held member ${String(index)}`,
      });
      dm.seedRemoteMessage(event);
      await dm.receive(event);
      await dm.inboxPass();
    }
    registerEnvGatedSlackFakeBinding(f.input.integrationId, dm.installation.id);
    resetEnvGatedSlackFake(dm.installation.id);
    setSlackRoutingClientFactory();
    const installation = await loadSlackAccountIntegration(db, dm.installation.id);
    if (!installation) throw new Error("DM installation missing");
    const fake = createEnvGatedSlackClient(installation);
    await fake.chatPostMessage({ channel: "DCORE", text: "Unconfirmed unrelated private text" });
    await fake.chatPostMessage({ channel: "D_FOREIGN", text: "Foreign recipient private text" });
    const scope = {
      projectId: f.task.projectId,
      taskId: f.task.id,
      integrationId: f.input.integrationId,
    };
    expect((await f.caller.getSlackCoreRenderedControls(scope)).dmNotices).toEqual([]);
    for (let pass = 0; pass < 3; pass++) await dm.outboxPass();
    const evidence = await f.caller.getSlackCoreRenderedControls(scope);
    expect(evidence.dmNotices).toEqual([
      expect.objectContaining({
        channel: "DCORE",
        text: "I'm holding your earlier messages until you choose. This message exceeds the 10-message / 40,000-byte limit; answer the chooser and resend it.",
      }),
    ]);
    expect(JSON.stringify(evidence.dmNotices)).not.toMatch(
      /Unconfirmed|Foreign|xoxb-|signingSecret/,
    );
    expect(evidence.dmNotices[0]?.rootDeliveryId).not.toBe(f.root.id);
    vi.stubEnv("UNC_SLACK_FAKE", "0");
    await expect(f.caller.getSlackCoreRenderedControls(scope)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("holds only a genuine selected DM quote and keeps transport controls gated and owner-scoped", async () => {
    const f = await createdBurst();
    const [channel] = await db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.taskId, f.task.id));
    if (!channel || typeof channel.coordinates.thread_ts !== "string")
      throw new Error("DM channel missing");
    registerEnvGatedSlackFakeBinding(f.input.integrationId, dm.installation.id);
    resetEnvGatedSlackFake(dm.installation.id);
    const input = {
      projectId: dm.scaffold.projectId,
      taskId: f.task.id,
      integrationId: f.input.integrationId,
      channelId: channel.id,
    };
    await f.caller.slackDmQuotePostFault({ ...input, mode: "hold_response" });
    const event = slackCoreMessage({
      type: "message",
      channel: "DCORE",
      channel_type: "im",
      ts: "1800000001.000100",
      text: "A real in-burst quote",
    });
    dm.seedRemoteMessage(event);
    await dm.receive(event);
    await dm.inboxPass();
    const [op] = (await db.select().from(integrationOutbox)).filter((row) =>
      row.idempotencyKey.startsWith("dm-quote:"),
    );
    if (!op) throw new Error("Production quote missing");
    await db
      .update(integrationOutbox)
      .set({ status: "sending" })
      .where(eq(integrationOutbox.id, op.id));
    const installation = await loadSlackAccountIntegration(db, dm.installation.id);
    if (!installation) throw new Error("Installation missing");
    const fake = createEnvGatedSlackClient(installation);
    await fake.chatPostMessage({
      channel: "DCORE",
      text: "Unrelated",
      metadata: { event_type: "unc_outbox", event_payload: { marker: "dm-quote:unrelated" } },
    });
    expect((await f.caller.slackDmQuotePostFault(input)).marker).toBeNull();
    const held = fake.chatPostMessage({
      channel: "DCORE",
      thread_ts: channel.coordinates.thread_ts,
      text: "A real in-burst quote",
      metadata: { event_type: "unc_outbox", event_payload: { marker: op.idempotencyKey } },
    });
    try {
      await expect
        .poll(async () => (await f.caller.slackDmQuotePostFault(input)).fault?.waiting)
        .toBe(1);
      expect((await f.caller.slackDmQuotePostFault(input)).marker).toBe(op.idempotencyKey);
      const outsider = await scaffoldTask(db);
      const foreign = e2eRouter.createCaller(callerContext(db, outsider));
      await expect(foreign.slackDmQuotePostFault({ ...input, mode: null })).rejects.toThrow();
      await expect(
        f.caller.slackDmQuotePostFault({ ...input, channelId: crypto.randomUUID(), mode: null }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (const [key, value] of [
        ["E2E_DB", "vitest"],
        ["UNC_SLACK_FAKE", "0"],
      ] as const) {
        vi.stubEnv(key, value);
        await expect(
          f.caller.slackDmQuotePostFault({ ...input, mode: null }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
      }
    } finally {
      await f.caller.slackDmQuotePostFault({ ...input, mode: null });
      await held;
    }
    expect(
      (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, op.id)))[0]?.status,
    ).toBe("sending");
  });
  it("ages only the owned creation/burst anchors and preserves the fixed 90-second relationship", async () => {
    const f = await createdBurst();
    const beforeTasks = await db.select().from(tasks).orderBy(tasks.id);
    const beforeClaims = await db.select().from(taskSubscriptions).orderBy(taskSubscriptions.id);
    const beforeRoot = (
      await db
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, f.root.id))
        .orderBy(integrationInboxDeliveries.id)
    )[0];
    const evidence = await f.caller.ageSlackDmFixtureTime(f.input);
    expect(evidence.deltaMs).toBe(91_000);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, f.task.id));
    const [claim] = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.id, f.claim.id));
    expect(task).toEqual({
      ...f.task,
      createdAt: new Date(f.task.createdAt.getTime() - 91_000),
      cardChangeSeq: (f.task.cardChangeSeq ?? 0) + 1,
    });
    expect(claim).toEqual({
      ...f.claim,
      hardExpiresAt: new Date(
        must(f.claim.hardExpiresAt, "Required DM fixture evidence").getTime() - 91_000,
      ),
      expiresAt: new Date(
        must(f.claim.expiresAt, "Required DM fixture evidence").getTime() - 91_000,
      ),
    });
    expect(
      must(
        must(claim, "Required DM fixture evidence").hardExpiresAt,
        "Burst hard deadline",
      ).getTime() - must(task, "Required DM fixture evidence").createdAt.getTime(),
    ).toBe(90_000);
    expect(
      must(
        must(claim, "Required DM fixture evidence").hardExpiresAt,
        "Burst hard deadline",
      ).getTime(),
    ).toBeLessThan(evidence.now.getTime());
    expect(
      (await db.select().from(tasks).orderBy(tasks.id)).filter((row) => row.id !== f.task.id),
    ).toEqual(beforeTasks.filter((row) => row.id !== f.task.id));
    expect(
      (await db.select().from(taskSubscriptions).orderBy(taskSubscriptions.id)).filter(
        (row) => row.id !== f.claim.id,
      ),
    ).toEqual(beforeClaims.filter((row) => row.id !== f.claim.id));
    expect(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.root.id))
          .orderBy(integrationInboxDeliveries.id)
      )[0],
    ).toEqual(beforeRoot);
  });
  it("requires both environment gates before any aging", async () => {
    const f = await createdBurst();
    for (const [name, value] of [
      ["E2E_DB", "vitest"],
      ["UNC_SLACK_FAKE", "0"],
    ] as const) {
      vi.stubEnv(name, value);
      await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      vi.stubEnv(name, name === "E2E_DB" ? "postgres" : "1");
    }
    expect((await db.select().from(tasks).where(eq(tasks.id, f.task.id)))[0]).toEqual(f.task);
  });
  it("moves only the paired quote deadlines, retaining the real outbox state and unreleased gate", async () => {
    const f = await createdBurst();
    const op = must(
      (await db.select().from(integrationOutbox)).find((row) => row.taskId === f.task.id),
      "DM outbox checkpoint",
    );
    const deadline = new Date(Date.now() + 60_000);
    const gate = { outboxId: op.id, deadline: deadline.toISOString(), released: null };
    await db
      .update(integrationInboxDeliveries)
      .set({ activationGate: gate })
      .where(eq(integrationInboxDeliveries.id, f.root.id));
    const [existing] = await db
      .select()
      .from(slackDmChooserProjections)
      .where(eq(slackDmChooserProjections.rootDeliveryId, f.root.id));
    const checkpoint = {
      quoteLastOpId: op.id,
      quoteDeadline: deadline,
      quoteRevision: must(f.root.decisionState, "Group state").renderRevision,
    };
    if (existing)
      await db
        .update(slackDmChooserProjections)
        .set(checkpoint)
        .where(eq(slackDmChooserProjections.id, existing.id));
    else
      await db.insert(slackDmChooserProjections).values({
        ...checkpoint,
        rootDeliveryId: f.root.id,
        accountId: dm.scaffold.accountId,
        projectId: dm.scaffold.projectId,
        installationId: dm.installation.id,
        channelId: "DCORE",
        providerUserId: SLACK_CORE.humanUserId,
        generation: f.root.decisionGeneration,
      });
    const before = await db.select().from(integrationOutbox).orderBy(integrationOutbox.id);
    const evidence = await f.caller.ageSlackDmFixtureTime({
      ...f.input,
      mode: "expire_quote_gate",
    });
    const aged = must(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.root.id))
      )[0],
      "Aged root",
    );
    expect(aged.activationGate).toEqual({
      ...gate,
      deadline: new Date(evidence.now.getTime() - 1_000).toISOString(),
    });
    expect(await db.select().from(integrationOutbox).orderBy(integrationOutbox.id)).toEqual(before);
    const [projection] = await db
      .select()
      .from(slackDmChooserProjections)
      .where(eq(slackDmChooserProjections.rootDeliveryId, f.root.id));
    expect(projection?.quoteDeadline).toEqual(evidence.after.deadline);
    expect((await db.select().from(tasks).where(eq(tasks.id, f.task.id)))[0]).toEqual(f.task);
  });
  it("rejects a foreign project, binding, sender and non-admin without moving anchors", async () => {
    const f = await createdBurst();
    const other = await scaffoldTask(db);
    const stranger = e2eRouter.createCaller(callerContext(db, other));
    await expect(stranger.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      f.caller.ageSlackDmFixtureTime({ ...f.input, projectId: other.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      f.caller.ageSlackDmFixtureTime({ ...f.input, integrationId: "another-binding" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await db.insert(members).values({
      id: "dm-time-member",
      organizationId: dm.scaffold.accountId,
      userId: other.userId,
      role: "member",
      createdAt: new Date(),
    });
    await expect(stranger.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const [inbox] = await db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.id, f.root.inboxId));
    await db
      .update(integrationInbox)
      .set({
        actor: { ...must(inbox, "Required DM fixture evidence").actor, providerUserId: "UANOTHER" },
      })
      .where(eq(integrationInbox.id, f.root.inboxId));
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect((await db.select().from(tasks).where(eq(tasks.id, f.task.id)))[0]).toEqual(f.task);
  });
  it("rejects stale generations and live leases without modifying or stealing them", async () => {
    const f = await createdBurst();
    await expect(
      f.caller.ageSlackDmFixtureTime({
        ...f.input,
        expectedGeneration: f.input.expectedGeneration + 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const lease = {
      decisionClaimToken: "live-dm-worker",
      decisionClaimUntil: new Date(Date.now() + 60_000),
    };
    await db
      .update(integrationInboxDeliveries)
      .set(lease)
      .where(eq(integrationInboxDeliveries.id, f.root.id));
    await expect(f.caller.ageSlackDmFixtureTime(f.input)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.root.id))
      )[0],
    ).toMatchObject(lease);
    expect((await db.select().from(tasks).where(eq(tasks.id, f.task.id)))[0]).toEqual(f.task);
  });
  async function awaitingChooser() {
    const f = await createdBurst();
    await f.caller.ageSlackDmFixtureTime(f.input);
    const event = slackCoreMessage({
      type: "message",
      channel: "DCORE",
      channel_type: "im",
      ts: "1800000002.000100",
      text: "A separate request",
    });
    dm.seedRemoteMessage(event);
    expect((await dm.receive(event)).status).toBe(200);
    await dm.inboxPass();
    const [root] = (await db.select().from(integrationInboxDeliveries)).filter(
      (row) => row.decisionState?.phase === "awaiting",
    );
    if (!root) throw new Error("Awaiting chooser missing");
    return {
      ...f,
      root,
      input: { ...f.input, rootDeliveryId: root.id, expectedGeneration: root.decisionGeneration },
    };
  }
  it("ages awaiting expiry and its due demand together without fabricating selection or settlement", async () => {
    const f = await awaitingChooser();
    const evidence = await f.caller.ageSlackDmFixtureTime({
      ...f.input,
      mode: "age_awaiting_hour",
    });
    expect(evidence.deltaMs).toBe(3_600_000);
    const [aged] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, f.root.id));
    expect(aged).toEqual({
      ...f.root,
      decisionExpiresAt: new Date(
        must(f.root.decisionExpiresAt, "Required DM fixture evidence").getTime() - 3_600_000,
      ),
      decisionDueAt: new Date(
        must(f.root.decisionDueAt, "Required DM fixture evidence").getTime() - 3_600_000,
      ),
    });
    const expired = await f.caller.ageSlackDmFixtureTime({ ...f.input, mode: "expire_awaiting" });
    expect(must(expired.after.deadline, "Required DM fixture evidence").getTime()).toBe(
      expired.now.getTime() - 1_000,
    );
    expect(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, f.root.id))
      )[0]?.decisionState,
    ).toEqual(f.root.decisionState);
  });
  it("rolls back earlier member aging if a later snapshot is malformed", async () => {
    const f = await awaitingChooser();
    const event = slackCoreMessage({
      type: "message",
      channel: "DCORE",
      channel_type: "im",
      ts: "1800000003.000100",
      text: "Another staged request",
    });
    dm.seedRemoteMessage(event);
    expect((await dm.receive(event)).status).toBe(200);
    await dm.inboxPass();
    const member = (await db.select().from(integrationInboxDeliveries)).find(
      (row) => row.decisionGroupId === f.root.id,
    );
    if (!member) throw new Error("Staged chooser member missing");
    await db
      .update(integrationInboxDeliveries)
      .set({ decisionExpiresAt: null })
      .where(eq(integrationInboxDeliveries.id, member.id));
    const before = await db
      .select()
      .from(integrationInboxDeliveries)
      .orderBy(integrationInboxDeliveries.id);
    await expect(
      f.caller.ageSlackDmFixtureTime({ ...f.input, mode: "age_awaiting_hour" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.select().from(integrationInboxDeliveries).orderBy(integrationInboxDeliveries.id),
    ).toEqual(before);
  });
});

describe("Slack Result card E2E projection and Canvas failure seam", () => {
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    fixture = await seedSlackReviewFixture(db);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    setSlackRoutingClientFactory();
    resetEnvGatedSlackFake(fixture.slack.binding.id);
    resetEnvGatedSlackFake(fixture.slack.integration.id);
    registerEnvGatedSlackFakeBinding(fixture.slack.binding.id, fixture.slack.integration.id);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  function stateInput() {
    return {
      projectId: fixture.task.projectId,
      taskId: fixture.task.taskId,
      integrationId: fixture.slack.binding.id,
    };
  }

  function detailsEvent(user: string, triggerId: string) {
    return {
      type: "event_callback",
      event_id: `Ev-${triggerId}`,
      event: {
        type: "entity_details_requested",
        user,
        trigger_id: triggerId,
        external_ref: { id: fixture.card.id, type: RESULT_CARD_EXTERNAL_REF_TYPE },
        channel: "C_REVIEW",

        thread_ts: "1700000000.000001",
      },
    };
  }

  it("returns the card description and this task's details answers from the installation", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    await caller.runSlackResultCardPass({ projectId: fixture.task.projectId, limit: 4 });

    const integration = fixture.slack.integration;
    await dispatchSlackEntityDetails(
      db,
      integration,
      detailsEvent(REVIEWER_SLACK_USER, `${fixture.task.taskId}:1`).event,
    );
    await dispatchSlackEntityDetails(
      db,
      integration,
      detailsEvent("USTRANGER", `${fixture.task.taskId}:2`).event,
    );
    // An error answer for another task's trigger is not this task's.
    await dispatchSlackEntityDetails(
      db,
      integration,
      detailsEvent("USTRANGER", "another-task:1").event,
    );

    const state = await caller.getSlackResultCardState(stateInput());
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.entity?.description).toContain("Launch notes");
    expect(state.fakeSlack).toMatchObject({ viewsOpened: 0, canvasCreates: 0 });
    expect(state.presentedDetails).toHaveLength(2);
    const [minted, unlinked] = state.presentedDetails;
    expect(minted).toMatchObject({
      triggerId: `${fixture.task.taskId}:1`,
      externalRefId: fixture.card.id,
      errorStatus: null,
    });
    expect(minted?.previewPath).toMatch(/^\/embed\/slack\/result\/[A-Za-z0-9_-]{43}$/);
    expect(unlinked).toEqual({
      triggerId: `${fixture.task.taskId}:2`,
      externalRefId: null,
      previewPath: null,
      errorStatus: "custom",
      errorTitle: "Link your Slack account",
      errorActionIds: ["result_card_link"],
    });
    expect(JSON.stringify(state)).not.toContain("slack-result-card:");
    const core = await caller.getSlackCoreRenderedControls(stateInput());
    expect(core.identityLinkControls).toHaveLength(1);
    expect(core.identityLinkControls[0]).toMatchObject({
      triggerId: `${fixture.task.taskId}:2`,
      actionId: "result_card_link",
    });
    const { verifyResultCardAction } =
      await import("@/server/integrations/slack/result-card-token");
    expect(
      verifyResultCardAction(must(core.identityLinkControls[0], "Rendered link control").value),
    ).toMatchObject({
      cardId: fixture.card.id,
      attemptId: fixture.card.attemptId,
      refId: fixture.card.channelId,
      action: "link",
    });
  });

  it("fails fake Canvas creates for one binding until cleared, behind the capstone gate", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const input = {
      projectId: fixture.task.projectId,
      integrationId: fixture.slack.binding.id,
    };
    vi.stubEnv("UNC_SLACK_FAKE", "");
    await expect(
      caller.setSlackFakeCanvasCreateFailure({ ...input, code: "canvas_too_large" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    setSlackRoutingClientFactory();
    await expect(
      caller.setSlackFakeCanvasCreateFailure({
        ...input,
        integrationId: "missing-binding",
        code: "canvas_too_large",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const client = createEnvGatedSlackClient(fixture.slack.integration, fixture.slack.binding.id);
    const create = () =>
      client.canvasesCreate({
        title: "Fixture",
        document_content: { type: "markdown", markdown: "Body" },
      });
    await expect(
      caller.setSlackFakeCanvasCreateFailure({ ...input, code: "canvas_too_large" }),
    ).resolves.toEqual({ ok: true });
    await expect(create()).rejects.toMatchObject({ code: "canvas_too_large" });
    await caller.setSlackFakeCanvasCreateFailure({ ...input, code: null });
    const created = await create();
    expect(created.canvasId).not.toBe("");
  });
});

describe("Core channel E2E fixture authority", () => {
  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    fixture = await seedSlackReviewFixture(db);
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    setSlackRoutingClientFactory();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });
  const input = () => ({
    projectId: fixture.task.projectId,
    taskId: fixture.task.taskId,
    integrationId: fixture.slack.binding.id,
  });

  it("requires both environment sentinels before core reads, transport faults or loop seeds", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    for (const [key, value] of [
      ["UNC_SLACK_FAKE", ""],
      ["E2E_DB", "vitest"],
    ] as const) {
      vi.stubEnv(key, value);
      await expect(
        caller.setSlackFakeChannelMembers({
          projectId: fixture.task.projectId,
          integrationId: fixture.slack.binding.id,
          channel: "C_REVIEW",
          members: [REVIEWER_SLACK_USER],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.getSlackPublicIngressFixtureState({
          projectId: fixture.task.projectId,
          integrationId: fixture.slack.binding.id,
          channel: "C_REVIEW",
          threadTs: "1700000000.000001",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(caller.getSlackCoreRenderedControls(input())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        caller.seedIntegrationRoutingLoops({
          projectId: fixture.task.projectId,
          integrationId: fixture.slack.binding.id,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.loseSlackResultCreateResponse({
          ...input(),
          channelId: "00000000-0000-4000-8000-000000000001",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
    }
  });

  it.each(["recorded_generation", "exact_thread_snapshot"] as const)(
    "fences future agent-post response loss to the live task, generation, actor and marker (%s)",
    async (identity) => {
      const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
      const scope = { ...input(), channelId: fixture.card.channelId, kind: "agent_post" as const };
      for (const [key, value] of [
        ["UNC_SLACK_FAKE", ""],
        ["E2E_DB", "vitest"],
      ] as const) {
        vi.stubEnv(key, value);
        await expect(
          caller.slackRootPostFault({ ...scope, mode: "lose_response" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
      }
      await expect(
        caller.slackRootPostFault({ ...scope, integrationId: "foreign", mode: "lose_response" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.slackRootPostFault({ ...scope, mode: "hold_response", kind: "root" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      const [channel] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, scope.channelId));
      const [base] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, fixture.card.createOpId ?? ""));
      if (!channel || !base) throw new Error("Fixture operation missing");
      const marker = `unc-test:${randomUUID()}`;
      const id = randomUUID();
      await db.insert(integrationOutbox).values({
        ...base,
        id,
        op: "post",
        marker,
        status: "sending",
        idempotencyKey: marker,
        providerMessageId: null,
        actor: { kind: "system" },
        payload: {
          op: "post",
          text: "Actual provider fault probe",
          addressedMessageIds: ["1700000000.000001", "foreign-message"],
        },
      });
      await db
        .update(taskChannels)
        .set({
          statusSnapshot: {
            phase: "execute",
            outcome: null,
            activity: "working",
            messageText: null,
            composer: null,
            targets: [
              { messageId: "1700000000.000001", role: "origin", answered: false, state: "working" },
            ],
          },
        })
        .where(eq(taskChannels.id, channel.id));
      await caller.slackRootPostFault({ ...scope, mode: "lose_response" });
      const fake = createEnvGatedSlackClient(fixture.slack.integration);
      const post = () =>
        fake.chatPostMessage({
          channel: "C_REVIEW",
          thread_ts: "1700000000.000001",
          text: "Physical provider fault probe",
          metadata: { event_type: "unc_outbox", event_payload: { marker } },
        });
      await post();
      expect((await caller.slackRootPostFault(scope)).marker).toBeNull();
      await db
        .update(integrationOutbox)
        .set({
          actor: { kind: "agent", agentId: fixture.task.coordinator.id },
          rootGeneration: channel.rootGeneration + 1,
        })
        .where(eq(integrationOutbox.id, id));
      await post();
      expect((await caller.slackRootPostFault(scope)).marker).toBeNull();
      await db
        .update(integrationOutbox)
        .set({ rootGeneration: identity === "recorded_generation" ? channel.rootGeneration : null })
        .where(eq(integrationOutbox.id, id));
      await db
        .update(taskChannels)
        .set({ rootGeneration: channel.rootGeneration + 1 })
        .where(eq(taskChannels.id, channel.id));
      await post();
      expect((await caller.slackRootPostFault(scope)).marker).toBeNull();
      await db
        .update(taskChannels)
        .set({ rootGeneration: channel.rootGeneration })
        .where(eq(taskChannels.id, channel.id));
      if (identity === "exact_thread_snapshot") {
        await db
          .update(integrationOutbox)
          .set({
            destination: {
              ...base.destination,
              coordinates: { channel: "C_REVIEW", thread_ts: "foreign-thread" },
            },
          })
          .where(eq(integrationOutbox.id, id));
        await post();
        expect((await caller.slackRootPostFault(scope)).marker).toBeNull();
        await db
          .update(integrationOutbox)
          .set({ destination: base.destination })
          .where(eq(integrationOutbox.id, id));
      }
      await expect(post()).rejects.toMatchObject({ code: "timeout" });
      expect((await caller.slackRootPostFault(scope)).fault).toMatchObject({ lost: 1 });
      const state = await caller.getSlackCoreRenderedControls(input());
      expect(state.outbox.find((row) => row.id === id)?.addressedMessageIds).toEqual([
        "1700000000.000001",
      ]);
      expect(state.channels.find((row) => row.id === channel.id)?.receiptTargets).toEqual([
        { messageId: "1700000000.000001", role: "origin", answered: false, state: "working" },
      ]);
      expect(JSON.stringify(state.outbox)).not.toContain("foreign-message");
      await expect(
        fake.conversationsReplies({ channel: "C_REVIEW", ts: "1700000000.000001" }),
      ).resolves.toHaveProperty("messages");
      let reconciled = false;
      const read = fake
        .conversationsReplies({
          channel: "C_REVIEW",
          ts: "1700000000.000001",
          include_all_metadata: true,
          maxRetries: 0,
        })
        .then((result) => {
          reconciled = true;
          return result;
        });
      await vi.waitFor(async () => {
        expect((await caller.slackRootPostFault(scope)).fault?.readWaiting).toBe(1);
      });
      expect(reconciled).toBe(false);
      await caller.slackRootPostFault({ ...scope, mode: null });
      await expect(read).resolves.toHaveProperty("messages");
      await db
        .update(taskChannels)
        .set({ status: "closed" })
        .where(eq(taskChannels.id, channel.id));
      await expect(
        caller.slackRootPostFault({ ...scope, mode: "lose_response" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    },
  );

  it("reads core ownership without a legacy task binding and fences unrelated tasks, bindings and thread coordinates", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const state = await caller.getSlackCoreRenderedControls(input());
    expect(state.projections.map((row) => row.id)).toContain(fixture.card.id);
    const result = await caller.getSlackResultCardState(input());
    expect(result.cards.map((row) => row.id)).toContain(fixture.card.id);
    await expect(
      caller.getSlackCoreRenderedControls({ ...input(), taskId: "unrelated-task" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.getSlackCoreRenderedControls({ ...input(), integrationId: "unrelated-binding" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.getSlackConversationState({
        ...input(),
        thread: { channel: "D_OTHER_OWNER", ts: "1700000000.000999" },
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      caller.loseSlackResultCreateResponse({
        ...input(),
        channelId: "00000000-0000-4000-8000-000000000001",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(JSON.stringify(state)).not.toMatch(/xoxb-|signingSecret|response_url|trigger_id/);
  });

  it("exposes checked Result and exact owned status reactions without another thread's evidence", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const [channel] = await db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, fixture.card.channelId));
    if (
      !channel ||
      typeof channel.coordinates.channel !== "string" ||
      typeof channel.coordinates.thread_ts !== "string"
    )
      throw new Error("Fixture thread missing");
    const fake = createEnvGatedSlackClient(fixture.slack.integration);
    await fake.reactionsAdd({
      channel: channel.coordinates.channel,
      timestamp: channel.coordinates.thread_ts,
      name: "eyes",
    });
    await fake.reactionsRemove({
      channel: channel.coordinates.channel,
      timestamp: channel.coordinates.thread_ts,
      name: "hourglass_flowing_sand",
    });
    await fake.reactionsAdd({
      channel: "C_OTHER",
      timestamp: channel.coordinates.thread_ts,
      name: "x",
    });
    await fake.reactionsAdd({
      channel: channel.coordinates.channel,
      timestamp: "1700000000.999999",
      name: "x",
    });
    const state = await caller.getSlackCoreRenderedControls(input());
    expect(state.channels.find((row) => row.id === channel.id)?.result).toBe(channel.result);
    expect(state.reactions).toEqual([
      {
        action: "add",
        channel: channel.coordinates.channel,
        timestamp: channel.coordinates.thread_ts,
        name: "eyes",
      },
      {
        action: "remove",
        channel: channel.coordinates.channel,
        timestamp: channel.coordinates.thread_ts,
        name: "hourglass_flowing_sand",
      },
    ]);
    expect((await caller.getSlackCoreRenderedControls(input())).reactions).toEqual(state.reactions);
    await expect(
      caller.getSlackCoreRenderedControls({ ...input(), integrationId: "unrelated-binding" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("inspects an attached channel without a thread coordinate", async () => {
    await db
      .update(taskChannels)
      .set({
        kind: "channel",
        privacy: "public",
        ownerUserId: null,
        coordinates: { installationId: fixture.slack.integration.id, channel: "C_ROOT" },
      })
      .where(eq(taskChannels.id, fixture.card.channelId));
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const fake = createEnvGatedSlackClient(fixture.slack.integration);
    const ownedPost = await fake.chatPostMessage({ channel: "C_ROOT", text: "This task's notice" });
    await fake.chatPostMessage({ channel: "C_ROOT", text: "Unrelated task's notice" });
    if (!fixture.card.createOpId) throw new Error("Fixture Result create outbox missing");
    await db
      .update(integrationOutbox)
      .set({ status: "sent", providerMessageId: ownedPost.ts })
      .where(eq(integrationOutbox.id, fixture.card.createOpId));
    const state = await caller.getSlackCoreRenderedControls(input());
    expect(state.messages).toEqual([
      { channel: "C_ROOT", ts: ownedPost.ts, threadTs: null, text: "This task's notice" },
    ]);
    expect(state.channels).toContainEqual(
      expect.objectContaining({
        id: fixture.card.channelId,
        coordinates: { installationId: fixture.slack.integration.id, channel: "C_ROOT" },
      }),
    );
    await db
      .update(taskChannels)
      .set({
        coordinates: {
          installationId: fixture.slack.integration.id,
          channel: "C_ROOT",
          thread_ts: ownedPost.ts,
        },
      })
      .where(eq(taskChannels.id, fixture.card.channelId));
    expect((await caller.getSlackCoreRenderedControls(input())).messages).toEqual(state.messages);
  });

  it("returns persisted control bytes and only this actor's modal capability without transient response data", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const state = await caller.getSlackCoreRenderedControls(input());
    const control = state.projections
      .find((row) => row.id === fixture.card.id)
      ?.controls.find((row) => row.actionId === "unc_capability:result.request_changes_open");
    if (!control) throw new Error("Fixture render missing");
    expect(control.value).toMatch(/^unc\.press\.v1\./);
    const fake = createEnvGatedSlackClient(fixture.slack.integration);
    const view = {
      type: "modal",
      callback_id: "result.request_changes",
      private_metadata: JSON.stringify({
        capability: control.value,
        threadTs: "1700000000.000001",
        c: "C_REVIEW",
        r: "https://hooks.slack.com/actions/private-response",
      }),
    };
    await fake.viewsOpen({ trigger_id: "e2e:other-owner:1", view });
    expect((await caller.getSlackCoreRenderedControls(input())).modals).toEqual([]);
    await fake.viewsOpen({ trigger_id: `e2e:${fixture.task.userId}:1`, view });
    const shown = await caller.getSlackCoreRenderedControls(input());
    expect(shown.modals).toEqual([
      {
        callbackId: "result.request_changes",
        publicationOptions: [],
        publicationConfirmationText: null,
        privateMetadata: JSON.stringify({
          capability: control.value,
          threadTs: "1700000000.000001",
          c: "C_REVIEW",
        }),
      },
    ]);
    expect(JSON.stringify(shown)).not.toContain("private-response");
    expect(JSON.stringify(shown)).not.toContain("other-owner");
    expect(shown.projections.find((row) => row.id === fixture.card.id)?.controls).toEqual(
      state.projections.find((row) => row.id === fixture.card.id)?.controls,
    );
  });

  it("retains context-only refusal without remote human membership, with exact binding/channel isolation", async () => {
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    const installation = await loadSlackAccountIntegration(db, fixture.slack.integration.id);
    if (!installation) throw new Error("Fixture installation missing");
    const occurrence = normalizeSlackEvent({
      integration: installation,
      payload: {
        type: "event_callback",
        event_id: "Ev-membership-fixture",
        team_id: installation.externalWorkspaceId,
        event: {
          type: "app_mention",
          channel: "C_REVIEW",
          channel_type: "channel",
          user: REVIEWER_SLACK_USER,
          ts: "1700000000.000001",
          text: `<@${installation.botUserId}> Review this.`,
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [
                    { type: "user", user_id: installation.botUserId },
                    { type: "text", text: " Review this." },
                  ],
                },
              ],
            },
          ],
        },
      },
    });
    if (!occurrence) throw new Error("Fixture occurrence missing");
    const witness = createSlackPermissionWitness();
    const absent = await witness(db, occurrence);
    expect(absent).toMatchObject({ member: false });
    const admission = await db.transaction(async (tx) => {
      await prepareInboxAdmissionAccount(tx, occurrence.accountId);
      return admitInboxOccurrence(tx, occurrence);
    });
    if (!admission.inboxId) throw new Error("Fixture admission missing");
    const [inbox] = await db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.id, admission.inboxId));
    if (!inbox) throw new Error("Fixture inbox missing");
    await expect(
      db.transaction((tx) =>
        revalidateSlackPermission(tx, {
          inbox,
          projectId: fixture.task.projectId,
          userId: fixture.task.userId,
          witness: absent,
        }),
      ),
    ).resolves.toEqual({ refused: "context_only" });
    const membersInput = {
      projectId: fixture.task.projectId,
      integrationId: fixture.slack.binding.id,
      channel: "C_REVIEW",
      members: [REVIEWER_SLACK_USER],
    };
    await expect(
      caller.setSlackFakeChannelMembers({ ...membersInput, integrationId: "unrelated-binding" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await caller.setSlackFakeChannelMembers({ ...membersInput, channel: "C_OTHER" });
    expect(await witness(db, occurrence)).toMatchObject({ member: false });
    await caller.setSlackFakeChannelMembers(membersInput);
    const present = await witness(db, occurrence);
    expect(present).toMatchObject({ member: true });
    await expect(
      db.transaction((tx) =>
        revalidateSlackPermission(tx, {
          inbox,
          projectId: fixture.task.projectId,
          userId: fixture.task.userId,
          witness: present,
        }),
      ),
    ).resolves.toEqual({ ok: true });
    if (!admission.deliveryId) throw new Error("Fixture delivery missing");
    await db
      .update(integrationInboxDeliveries)
      .set({ createProjectId: fixture.task.projectId })
      .where(eq(integrationInboxDeliveries.id, admission.deliveryId));
    const diagnosticInput = {
      projectId: fixture.task.projectId,
      integrationId: fixture.slack.binding.id,
      channel: "C_REVIEW",
      threadTs: "1700000000.000001",
    };
    expect(await caller.getSlackPublicIngressFixtureState(diagnosticInput)).toHaveLength(1);
    expect(
      await caller.getSlackPublicIngressFixtureState({
        ...diagnosticInput,
        messageTs: "1700000000.000001",
      }),
    ).toHaveLength(1);
    expect(
      await caller.getSlackPublicIngressFixtureState({
        ...diagnosticInput,
        messageTs: "1700000000.000002",
      }),
    ).toEqual([]);
    const coreIngress = (await caller.getSlackCoreRenderedControls(input())).ingress;
    expect(coreIngress.deliveries).toEqual([
      expect.objectContaining({ id: admission.deliveryId, status: "pending" }),
    ]);
    expect(coreIngress.pending).toEqual([]);
    expect(coreIngress.mailbox).toEqual([]);
    expect(JSON.stringify(coreIngress)).not.toMatch(/payload|text|Review this|xoxb-|signingSecret/);
    await db
      .update(integrationInboxDeliveries)
      .set({ reason: "credential-bearing text" })
      .where(eq(integrationInboxDeliveries.id, admission.deliveryId));
    expect(
      (await caller.getSlackCoreRenderedControls(input())).ingress.deliveries[0]?.reason,
    ).toBeNull();
    await db
      .update(integrationInbox)
      .set({ payload: { channelId: "C_OTHER", threadTs: diagnosticInput.threadTs } })
      .where(eq(integrationInbox.id, inbox.id));
    expect((await caller.getSlackCoreRenderedControls(input())).ingress.deliveries).toEqual([]);
    await db
      .update(integrationInbox)
      .set({ payload: inbox.payload })
      .where(eq(integrationInbox.id, inbox.id));
    expect(
      await caller.getSlackPublicIngressFixtureState({ ...diagnosticInput, channel: "C_OTHER" }),
    ).toEqual([]);
    await db
      .update(integrationInbox)
      .set({ connectionKey: "another-installation" })
      .where(eq(integrationInbox.id, inbox.id));
    expect(await caller.getSlackPublicIngressFixtureState(diagnosticInput)).toEqual([]);
  });

  it("does not expose another owner's private channel or projection even to an account administrator", async () => {
    const other = await scaffoldTask(db);
    await db
      .update(taskChannels)
      .set({ privacy: "private", ownerUserId: other.userId })
      .where(eq(taskChannels.taskId, fixture.task.taskId));
    const caller = e2eRouter.createCaller(callerContext(db, fixture.task));
    await expect(caller.getSlackCoreRenderedControls(input())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(caller.getSlackResultCardState(input())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(caller.getSlackConversationState(input())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses an outsider and a non-admin account member", async () => {
    const other = await scaffoldTask(db);
    const outsider = e2eRouter.createCaller(callerContext(db, other));
    await expect(outsider.getSlackCoreRenderedControls(input())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await db.insert(members).values({
      id: "core-fixture-member",
      organizationId: fixture.task.accountId,
      userId: other.userId,
      role: "member",
      createdAt: new Date(),
    });
    await expect(outsider.getSlackCoreRenderedControls(input())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      outsider.setSlackFakeChannelMembers({
        projectId: fixture.task.projectId,
        integrationId: fixture.slack.binding.id,
        channel: "C_REVIEW",
        members: [],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      outsider.seedIntegrationRoutingLoops({
        projectId: fixture.task.projectId,
        integrationId: fixture.slack.binding.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
