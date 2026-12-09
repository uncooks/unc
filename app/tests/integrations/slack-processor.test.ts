import { prepareInboxAdmissionAccount } from "@/server/integrations/routing/admission";
import { integrationInbox } from "@/server/db/schema";
import { readEntityName } from "@/server/integrations/entity-names";
import { ulid } from "ulid";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  externalIdentities,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  tasks,
  users,
} from "@/server/db/schema";
import { dispatchSlackEntityDetails } from "@/server/integrations/slack/entity-details-registry";
import { isJsonObject } from "@/lib/json-value";
import type { JsonObject } from "@/lib/json-value";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { slackRouteDeps } from "@/server/integrations/slack/route-deps";
import {
  handleSlackEventsRequest,
  SlackDedupeStore,
  type SlackAfter,
} from "@/server/integrations/slack/ingress";
import {
  SlackApiError,
  asSlackAccountIntegration,
  type SlackAccountIntegrationRow,
} from "@/server/integrations/slack/client";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { seedSlackAccountIntegration, seedSlackIntegration } from "../helpers/slack";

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

const NOW = 1_800_000_000;
const TEAM = "T1";
const CHANNEL = "C_ROOM";
const BOT_USER = "U08BOT001";
const HUMAN = "U08HUMAN01";

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("route wiring", () => {
  it("slackRouteDeps supplies the database and provider client factory", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const deps = slackRouteDeps(() => undefined);
      expect(deps.db).toBeDefined();
      expect(deps.pressClientFactory).toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([["events"], ["interactivity"]])(
    "the %s route goes through slackRouteDeps",
    async (route) => {
      const source = await readFile(
        new URL(
          `../../src/app/api/integrations/slack/[accountIntegrationId]/${route}/route.ts`,
          import.meta.url,
        ),
        "utf8",
      );
      expect(source).toContain("slackRouteDeps");
    },
  );
});

describe("dispatch", () => {
  it("admits both message twins without calling the legacy router or Slack", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const seeded = await seedSlackIntegration(db, scaffold, {
        integration: { botUserId: BOT_USER, appId: null },
      });
      const client = createFakeSlackClient();
      for (const type of ["app_mention", "message"]) {
        await receive({
          db,
          integration: asSlackAccountIntegration(seeded.integration),
          payload: { type: "event_callback", event_id: `Ev-${type}`, event: mentionEvent(type) },
        });
      }
      const rows = await db.select().from(integrationInbox);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.eventType)).toEqual(["slack.mention", "slack.mention"]);
      expect(new Set(rows.map((row) => row.subjectKey)).size).toBe(1);
      expect(client.calls).toEqual([]);
      expect(await db.select().from(tasks).where(eq(tasks.kind, "collab"))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("directory dispatch", () => {
  it("admits directory state without running identity matching or Slack I/O inline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const seeded = await seedSlackIntegration(db, scaffold, {
        binding: { rosterScanState: "done" },
      });
      const integration = asSlackAccountIntegration(seeded.integration);
      const client = createFakeSlackClient();
      const directoryEvents: JsonObject[] = [
        { type: "team_join", user: { id: "U08NEWHIRE" } },
        { type: "subteam_created", subteam: { id: "S1" } },
      ];
      for (const event of directoryEvents) {
        await receive({
          db,
          integration,
          payload: {
            type: "event_callback",
            event_id: `Ev-${typeof event.type === "string" ? event.type : "unknown"}`,
            event,
          },
        });
      }
      const rows = await db.select().from(integrationInbox);
      expect(rows.map((row) => row.eventSubtype)).toEqual(["team_join", "subteam_created"]);
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
      const [binding] = await db
        .select()
        .from(slackProjectBindingSettings)
        .where(eq(slackProjectBindingSettings.projectIntegrationId, seeded.binding.id));
      expect(binding?.rosterScanState).toBe("done");
      expect(client.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("disabled account integration", () => {
  /** Authenticated directory facts remain durable after installation disablement. */
  it("admits a team_join fact for a disabled installation without matching identities", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const seeded = await seedSlackIntegration(db, scaffold, {
        integration: {
          botUserId: BOT_USER,
          appId: null,
          disabledAt: new Date(),
          disabledReason: "uninstalled",
        },
      });
      const integration = asSlackAccountIntegration(seeded.integration);
      const [account] = await db.select().from(users).where(eq(users.id, scaffold.userId));

      await expect(
        receive({
          db,
          integration,
          payload: {
            type: "event_callback",
            event_id: "Ev-join-disabled",
            event: {
              type: "team_join",
              user: {
                id: "U08NEWHIRE",
                team_id: TEAM,
                name: "newhire",
                // An email that WOULD match, so the refusal is the binding's
                // state and not a failure to find anybody.
                profile: { email: account?.email ?? "" },
              },
            },
          },
        }),
      ).resolves.toBeUndefined();

      expect((await db.select().from(integrationInbox)).map((row) => row.eventSubtype)).toEqual([
        "team_join",
      ]);
      expect(await db.select().from(externalIdentities)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("entity_details_requested", () => {
  function detailsEvent(overrides: JsonObject = {}): JsonObject {
    return {
      type: "event_callback",
      event_id: "Ev-details",
      event: {
        type: "entity_details_requested",
        user: HUMAN,
        trigger_id: "1234.5678.abcdef",
        external_ref: { id: "attempt-1", type: "result_card" },
        entity_url: "https://unc.sh/p/demo/tasks/7",
        link: { url: "https://unc.sh/p/demo/tasks/7", domain: "unc.sh" },
        event_ts: "1755035323.000001",
        user_locale: "en-US",
        channel: CHANNEL,
        message_ts: "1755035323.759739",
        thread_ts: "1755035300.000100",
        ...overrides,
      },
    };
  }

  it("core details shell ignores unregistered kinds, malformed requests and disabled installations", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const seeded = await seedSlackIntegration(db, scaffold, {
        integration: { botUserId: BOT_USER, appId: null },
      });
      const integration = asSlackAccountIntegration(seeded.integration);
      let constructed = 0;
      const clientFactory = () => {
        constructed += 1;
        throw new SlackApiError("binding", "app_uninstalled");
      };
      for (const payload of [
        detailsEvent({ external_ref: { id: "x", type: "unc_result" } }),
        detailsEvent({ external_ref: { id: "x", type: "someone_else" } }),
        detailsEvent({ external_ref: { id: "x" } }),
        detailsEvent({ external_ref: { id: "x", type: "__proto__" } }),
        detailsEvent({ trigger_id: "" }),
        detailsEvent({ user: "U_NOT_A_USER" }),
        detailsEvent({ external_ref: "attempt-1" }),
      ]) {
        const event = payload.event ?? null;
        if (!isJsonObject(event)) throw new Error("fixture event missing");
        await expect(
          dispatchSlackEntityDetails(db, integration, event, clientFactory),
        ).resolves.toBeUndefined();
      }
      const event = detailsEvent().event ?? null;
      if (!isJsonObject(event)) throw new Error("fixture event missing");
      await expect(
        dispatchSlackEntityDetails(
          db,
          { ...integration, disabledAt: new Date(), disabledReason: "uninstalled" },
          event,
          clientFactory,
        ),
      ).resolves.toBeUndefined();
      expect(constructed).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("a conversation with no project", () => {
  it("records addressed input without posting a legacy refusal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackAccountIntegration(db, scaffold, {
        botUserId: BOT_USER,
        defaultProjectId: null,
      });
      const client = createFakeSlackClient();
      await receive({
        db,
        integration,
        payload: {
          type: "event_callback",
          event_id: "Ev-no-project",
          event: mentionEvent("app_mention"),
        },
      });
      expect(await db.select().from(integrationInbox)).toHaveLength(1);
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
      expect(client.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("rate-limit diagnostics", () => {
  it("admits the top-level app_rate_limited minute without applying state inline", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const seeded = await seedSlackIntegration(db, scaffold);
      const integration = asSlackAccountIntegration(seeded.integration);
      const other = await seedSlackAccountIntegration(db, scaffold, {
        externalWorkspaceId: "T2",
      });
      await receive({
        db,
        integration,
        payload: {
          type: "app_rate_limited",
          minute_rate_limited: 1_800_000_123,
          event: { minute_rate_limited: 111 },
        },
      });
      const [row] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, integration.id));
      const [otherRow] = await db
        .select()
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, other.id));
      expect(row?.rateLimitedAt).toBeNull();
      expect(row?.rateLimitedMinute).toBeNull();
      const [inbox] = await db.select().from(integrationInbox);
      expect(inbox?.connectionKey).toBe(integration.id);
      expect(inbox?.payload).toEqual({
        type: "app_rate_limited",
        minute: 1_800_000_123,
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      });
      expect(otherRow?.rateLimitedAt).toBeNull();
      expect(otherRow?.rateLimitedMinute).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("end to end", () => {
  it("commits signed input before acknowledging, without invoking the legacy processor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false });
      const seeded = await seedSlackIntegration(db, scaffold, {
        integration: {
          botUserId: BOT_USER,
          appId: "A08APP001",
          signingSecret: "signing-secret",
          healthCheckedAt: new Date(),
        },
      });
      const integration = asSlackAccountIntegration(seeded.integration);
      const client = createFakeSlackClient();
      const body = JSON.stringify({
        type: "event_callback",
        team_id: TEAM,
        api_app_id: "A08APP001",
        event_id: "Ev-http",
        event: mentionEvent("message"),
      });
      const callbacks: (() => void | Promise<void>)[] = [];
      const after: SlackAfter = (cb) => {
        callbacks.push(cb);
      };
      const response = await handleSlackEventsRequest(signed(body, integration), integration.id, {
        db,
        after,
        dedupe: new SlackDedupeStore(),
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      expect(await db.select().from(integrationInbox)).toHaveLength(1);
      expect(await db.select().from(tasks).where(eq(tasks.kind, "collab"))).toHaveLength(0);
      for (const callback of callbacks) await callback();
      expect(await db.select().from(integrationInbox)).toHaveLength(1);
      expect(client.calls).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

function mentionEvent(type: string) {
  return {
    type,
    // Slack sends `channel_type` on `message.*` only — an `app_mention` goes
    // through the fail-closed fallback that classifies by channel id.
    ...(type === "message" ? { channel_type: "channel" } : {}),
    channel: CHANNEL,
    user: HUMAN,
    ts: "1700000000.000100",
    text: `<@${BOT_USER}> draft the spec`,
    blocks: [
      {
        type: "rich_text",
        elements: [{ type: "rich_text_section", elements: [{ type: "user", user_id: BOT_USER }] }],
      },
    ],
  };
}

function signed(body: string, integration: SlackAccountIntegrationRow): Request {
  const timestamp = String(NOW);
  const signature = `v0=${createHmac("sha256", integration.signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return new Request("https://unc.test/slack", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
    body,
  });
}

// S4b: transactional adapter facts; routing owns occurrence deduplication and settlement.
describe("core path state facts", () => {
  async function setupFact(
    payload: import("@/server/integrations/slack/state-payload").SlackStatePayload,
  ) {
    const { db, pglite } = await createTestDatabase();
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
    const fixture = await seedSlackIntegration(db, s);
    const { integrationInbox, integrationInboxDeliveries, integrationReceipts } =
      await import("@/server/db/schema");
    const occurrenceId = ulid();
    const scope = {
      accountId: s.accountId,
      provider: "slack",
      connectionKey: fixture.integration.id,
      occurrenceId,
      payloadHash: "0".repeat(64),
    };
    const [receipt] = await db.insert(integrationReceipts).values(scope).returning();
    if (!receipt) throw new Error("fixture receipt missing");
    const actor = { providerUserId: "U1", isBot: false, machine: false };
    const [inbox] = await db
      .insert(integrationInbox)
      .values({
        ...scope,
        eventClass: "provider_state_fact",
        eventType: "slack.state",
        actor,
        envelope: {
          provider: "slack",
          type: "slack.state",
          actor,
          subject: {},
          receivedAt: new Date().toISOString(),
        },
        payload,
        receivedAt: new Date(),
        accessTarget: { kind: "slack_state", frozen: {} },
      })
      .returning();
    if (!inbox) throw new Error("fixture inbox missing");
    const [delivery] = await db
      .insert(integrationInboxDeliveries)
      .values({ inboxId: inbox.id, accountId: s.accountId, receiptId: receipt.id })
      .returning();
    if (!delivery) throw new Error("fixture delivery missing");
    const { applyStateFact } = await import("@/server/integrations/slack/state-facts");
    return {
      db,
      pglite,
      s,
      ...fixture,
      inbox,
      delivery,
      apply: () => db.transaction((tx) => applyStateFact(tx, { inbox, delivery })),
    };
  }
  const fence = { lifecycleRevision: 0, accessRevision: 0 };

  it("normalization through inbox settlement applies one fact with no Slack I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    const { registerSlackRoutingProvider, setSlackRoutingClientFactory } =
      await import("@/server/integrations/slack/routing-provider");
    registerSlackRoutingProvider(() => {
      throw new Error("state facts must not construct a Slack client");
    });
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const { integration } = await seedSlackIntegration(db, s);
      const { taskChannels, integrationInboxDeliveries, integrationReceipts, events } =
        await import("@/server/db/schema");
      await db.insert(taskChannels).values({
        taskId: s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "state",
        coordinates: { installationId: integration.id, channel: "C1" },
      });
      const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
      const occurrence = normalizeSlackEvent({
        integration: asSlackAccountIntegration(integration),
        payload: {
          type: "event_callback",
          event_id: "E_CORE_ARCHIVE",
          team_id: "T1",
          event: { type: "channel_archive", channel: "C1" },
        },
      });
      if (!occurrence) throw new Error("state occurrence missing");
      const { admitInboxOccurrence } = await import("@/server/integrations/routing/admission");
      const admit = () =>
        db.transaction(async (tx) => {
          await prepareInboxAdmissionAccount(tx, occurrence.accountId);
          return admitInboxOccurrence(tx, occurrence);
        });
      const admitted = await admit();
      const duplicate = await admit();
      expect(duplicate.deliveryId).toBe(admitted.deliveryId);
      if (!admitted.deliveryId || !admitted.inboxId) throw new Error("state fact evidence missing");
      const { processIntegrationDelivery } =
        await import("@/server/integrations/routing/processor");
      await processIntegrationDelivery(db, admitted.deliveryId);
      await processIntegrationDelivery(db, admitted.deliveryId);
      expect(
        await db
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, admitted.receiptId)),
      ).toMatchObject([{ decision: "action", reason: null, eventClass: "provider_state_fact" }]);
      expect(
        await db.select().from(integrationInbox).where(eq(integrationInbox.id, admitted.inboxId)),
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, admitted.deliveryId)),
      ).toEqual([]);
      expect(await admit()).toMatchObject({
        duplicate: true,
        conflict: false,
        receiptId: admitted.receiptId,
        inboxId: null,
        deliveryId: null,
        decision: "action",
      });
      expect((await db.select().from(taskChannels))[0]?.status).toBe("closed");
      expect(
        await db.select().from(events).where(eq(events.eventType, "TaskResultChannelLost")),
      ).toHaveLength(1);
      expect(await readTaskStatus(db, s.taskId)).toBe("running");
    } finally {
      setSlackRoutingClientFactory();
      await destroyTestDatabase(pglite);
    }
  });

  it("archive closes only its channel, leaves the task running, and unarchive cannot reopen", async () => {
    const f = await setupFact({ type: "channel_archive", channelId: "C1", ...fence });
    try {
      const { taskChannels } = await import("@/server/db/schema");
      const rows = await f.db
        .insert(taskChannels)
        .values(
          ["C1", "C2"].map((channel) => ({
            taskId: f.s.taskId,
            provider: "slack",
            kind: "thread",
            logicalKey: channel,
            coordinates: { installationId: f.integration.id, channel, thread_ts: "1" },
          })),
        )
        .returning();
      expect(await f.apply()).toEqual({ decision: "action", reason: null });
      expect(
        (await f.db.select().from(taskChannels).orderBy(taskChannels.logicalKey)).map(
          (c) => c.status,
        ),
      ).toEqual(["closed", "active"]);
      expect(await readTaskStatus(f.db, f.s.taskId)).toBe("running");
      const { applyStateFact } = await import("@/server/integrations/slack/state-facts");
      expect(
        await f.db.transaction((tx) =>
          applyStateFact(tx, {
            inbox: {
              ...f.inbox,
              payload: { type: "channel_unarchive", channelId: "C1", ...fence },
            },
            delivery: f.delivery,
          }),
        ),
      ).toEqual({ decision: "ignored", reason: "unarchive_noop" });
      expect(
        (
          await f.db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.id, rows[0]?.id ?? ""))
        )[0]?.status,
      ).toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    "channel_deleted",
    "group_archive",
    "group_deleted",
    "channel_left",
    "group_left",
  ] as const)("%s closes the matching channel only", async (type) => {
    const f = await setupFact({ type, channelId: "C1", ...fence });
    try {
      const { taskChannels } = await import("@/server/db/schema");
      await f.db.insert(taskChannels).values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "C1",
        coordinates: { installationId: f.integration.id, channel: "C1" },
      });
      expect((await f.apply()).decision).toBe("action");
      expect((await f.db.select().from(taskChannels))[0]?.status).toBe("closed");
      expect(await readTaskStatus(f.db, f.s.taskId)).toBe("running");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("member-left ignores a human and closes only for the installation bot", async () => {
    const f = await setupFact({
      type: "member_left_channel",
      channelId: "C1",
      userId: "U_OTHER",
      ...fence,
    });
    try {
      const { taskChannels } = await import("@/server/db/schema");
      await f.db.insert(taskChannels).values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "C1",
        coordinates: { installationId: f.integration.id, channel: "C1" },
      });
      expect((await f.apply()).reason).toBe("other_member_left");
      const { applyStateFact } = await import("@/server/integrations/slack/state-facts");
      await f.db.transaction((tx) =>
        applyStateFact(tx, {
          inbox: {
            ...f.inbox,
            payload: {
              type: "member_left_channel",
              channelId: "C1",
              userId: f.integration.botUserId,
              ...fence,
            },
          },
          delivery: f.delivery,
        }),
      );
      expect((await f.db.select().from(taskChannels))[0]?.status).toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["channel_rename", "group_rename"] as const)(
    "%s writes authoritative names transactionally",
    async (type) => {
      const f = await setupFact({ type, channelId: "C1", name: "renamed", ...fence });
      try {
        expect((await f.apply()).decision).toBe("action");
        expect(
          await readEntityName(f.db, {
            accountIntegrationId: f.integration.id,
            kind: "channel",
            externalId: "C1",
          }),
        ).toBe("renamed");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it.each(["subteam_created", "subteam_updated", "subteam_members_changed"] as const)(
    "%s rearms the durable roster scan",
    async (type) => {
      const f = await setupFact({ type, ...fence });
      try {
        await f.db
          .update(slackProjectBindingSettings)
          .set({ rosterScanState: "done" })
          .where(eq(slackProjectBindingSettings.projectIntegrationId, f.binding.id));
        expect((await f.apply()).decision).toBe("action");
        const { accountIntegrations } = await import("@/server/db/schema");
        expect(
          (
            await f.db
              .select()
              .from(accountIntegrations)
              .where(eq(accountIntegrations.id, f.integration.id))
          )[0]?.rosterScanDueAt,
        ).toBeInstanceOf(Date);
        expect(
          (
            await f.db
              .select()
              .from(slackProjectBindingSettings)
              .where(eq(slackProjectBindingSettings.projectIntegrationId, f.binding.id))
          )[0]?.rosterScanState,
        ).toBe("pending");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("rate limit marker is revision fenced", async () => {
    const f = await setupFact({ type: "app_rate_limited", minute: 123, ...fence });
    try {
      expect((await f.apply()).decision).toBe("action");
      expect(
        (
          await f.db
            .select()
            .from(slackInstallationSecrets)
            .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        )[0]?.rateLimitedMinute,
      ).toBe(123);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("user change expires its cached name", async () => {
    const f = await setupFact({ type: "user_change", userId: "U1", ...fence });
    try {
      const { writeEntityName } = await import("@/server/integrations/entity-names");
      const { accountIntegrationEntities } = await import("@/server/db/schema");
      await writeEntityName(
        f.db,
        { accountIntegrationId: f.integration.id, kind: "user", externalId: "U1" },
        "Alice",
      );
      await f.apply();
      expect((await f.db.select().from(accountIntegrationEntities))[0]?.fetchedAt.getTime()).toBe(
        0,
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["app_uninstalled", "tokens_revoked"] as const)(
    "%s disables installation/bindings and arms teardown without concluding tasks",
    async (type) => {
      const f = await setupFact(
        type === "tokens_revoked" ? { type, botUserIds: ["U_BOT"], ...fence } : { type, ...fence },
      );
      try {
        const { accountIntegrations, projectIntegrations } = await import("@/server/db/schema");
        expect((await f.apply()).decision).toBe("action");
        const [installation] = await f.db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, f.integration.id));
        const [binding] = await f.db
          .select()
          .from(projectIntegrations)
          .where(eq(projectIntegrations.id, f.binding.id));
        expect(installation?.disabledAt).toBeInstanceOf(Date);
        expect(installation?.teardownPendingAt).toBeInstanceOf(Date);
        expect(installation?.lifecycleRevision).toBe(1);
        expect(binding?.disabledAt).toBeInstanceOf(Date);
        expect(binding?.bindingRevision).toBe(1);
        expect(await readTaskStatus(f.db, f.s.taskId)).toBe("running");
        expect((await f.apply()).reason).toBe("stale_state_fact");
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("stale uninstall after reinstall is a write-free no-op", async () => {
    const f = await setupFact({ type: "app_uninstalled", ...fence });
    try {
      const { accountIntegrations } = await import("@/server/db/schema");
      await f.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: 2, accessRevision: 2 })
        .where(eq(accountIntegrations.id, f.integration.id));
      expect((await f.apply()).reason).toBe("stale_state_fact");
      expect(
        (
          await f.db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, f.integration.id))
        )[0]?.disabledAt,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("only loss of the last Result channel records one attention notice", async () => {
    const f = await setupFact({ type: "channel_archive", channelId: "C1", ...fence });
    try {
      const { taskChannels, events } = await import("@/server/db/schema");
      await f.db.insert(taskChannels).values(
        ["C1", "C2"].map((channel) => ({
          taskId: f.s.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: channel,
          result: true,
          coordinates: { installationId: f.integration.id, channel },
        })),
      );
      await f.apply();
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "TaskResultChannelLost")),
      ).toHaveLength(0);
      const { applyStateFact } = await import("@/server/integrations/slack/state-facts");
      const closeLast = () =>
        f.db.transaction((tx) =>
          applyStateFact(tx, {
            inbox: { ...f.inbox, payload: { type: "channel_archive", channelId: "C2", ...fence } },
            delivery: f.delivery,
          }),
        );
      await closeLast();
      await closeLast();
      expect(
        await f.db.select().from(events).where(eq(events.eventType, "TaskResultChannelLost")),
      ).toHaveLength(1);
      expect(await readTaskStatus(f.db, f.s.taskId)).toBe("running");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("team join arms the worker which auto-matches eligible members without issuing claims", async () => {
    const f = await setupFact({ type: "team_join", userId: "U_JOIN", ...fence });
    try {
      const [user] = await f.db.select().from(users).where(eq(users.id, f.s.userId));
      if (!user) throw new Error("fixture user missing");
      const client = createFakeSlackClient({
        listPages: [
          [{ id: "U_JOIN", team_id: "T1", name: "joiner", profile: { email: user.email } }],
        ],
      });
      expect((await f.apply()).decision).toBe("action");
      const { slackRosterScanJob } =
        await import("@/server/integrations/slack/due-work/housekeeping");
      const { runHousekeepingJob } = await import("../helpers/slack-housekeeping");
      await runHousekeepingJob(
        f.db,
        slackRosterScanJob(f.db, { clientFactory: () => client, sleep: () => Promise.resolve() }),
      );
      const [identity] = await f.db
        .select()
        .from(externalIdentities)
        .where(eq(externalIdentities.externalUserId, "U_JOIN"));
      expect(identity?.userId).toBe(f.s.userId);
      expect(identity?.provenance).toBe("email_auto_match");
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("team join auto-matches with zero project bindings using the account client", async () => {
    const f = await setupFact({ type: "team_join", userId: "U_JOIN", ...fence });
    try {
      const { projectIntegrations } = await import("@/server/db/schema");
      await f.db.delete(projectIntegrations).where(eq(projectIntegrations.id, f.binding.id));
      const [user] = await f.db.select().from(users).where(eq(users.id, f.s.userId));
      if (!user) throw new Error("fixture user missing");
      const client = createFakeSlackClient({
        listPages: [
          [{ id: "U_JOIN", team_id: "T1", name: "joiner", profile: { email: user.email } }],
        ],
      });
      expect((await f.apply()).decision).toBe("action");
      const { slackRosterScanJob } =
        await import("@/server/integrations/slack/due-work/housekeeping");
      const { runHousekeepingJob } = await import("../helpers/slack-housekeeping");
      await runHousekeepingJob(
        f.db,
        slackRosterScanJob(f.db, {
          accountClientFactory: () => client,
          sleep: () => Promise.resolve(),
        }),
      );
      expect(
        (
          await f.db
            .select()
            .from(externalIdentities)
            .where(eq(externalIdentities.externalUserId, "U_JOIN"))
        )[0]?.userId,
      ).toBe(f.s.userId);
      expect(client.callsTo("usergroups.list")).toHaveLength(0);
      expect(client.callsTo("chat.postMessage")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("installation teardown drains matching channels only and never concludes tasks", async () => {
    const f = await setupFact({ type: "app_uninstalled", ...fence });
    try {
      const { taskChannels, accountIntegrations, projectIntegrations } =
        await import("@/server/db/schema");
      const other = await seedSlackAccountIntegration(f.db, f.s, {
        externalWorkspaceId: "T_OTHER",
        botToken: "xoxb-other",
      });
      await f.db.insert(taskChannels).values([
        {
          taskId: f.s.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "own",
          coordinates: { installationId: f.integration.id, channel: "C1" },
        },
        {
          taskId: f.s.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "other",
          coordinates: { installationId: other.id, channel: "C1" },
        },
      ]);
      await f.apply();
      const { slackBindingTeardownJob, slackInstallationTeardownJob } =
        await import("@/server/integrations/slack/due-work/housekeeping");
      const { runHousekeepingJob } = await import("../helpers/slack-housekeeping");
      await runHousekeepingJob(f.db, slackBindingTeardownJob(f.db));
      await runHousekeepingJob(f.db, slackInstallationTeardownJob(f.db));
      const channels = await f.db.select().from(taskChannels);
      expect(channels.find((c) => c.logicalKey === "own")?.status).toBe("closed");
      expect(channels.find((c) => c.logicalKey === "other")?.status).toBe("active");
      expect(
        (
          await f.db
            .select()
            .from(projectIntegrations)
            .where(eq(projectIntegrations.id, f.binding.id))
        )[0]?.teardownPendingAt,
      ).toBeNull();
      expect(
        (
          await f.db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, f.integration.id))
        )[0]?.teardownPendingAt,
      ).toBeNull();
      expect(await readTaskStatus(f.db, f.s.taskId)).toBe("running");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("rollback leaves no installation or channel effects", async () => {
    const f = await setupFact({ type: "app_uninstalled", ...fence });
    try {
      const { applyStateFact } = await import("@/server/integrations/slack/state-facts");
      const { accountIntegrations } = await import("@/server/db/schema");
      await expect(
        f.db.transaction(async (tx) => {
          await applyStateFact(tx, { inbox: f.inbox, delivery: f.delivery });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(
        (
          await f.db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, f.integration.id))
        )[0]?.disabledAt,
      ).toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

import { integrationOutbox } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";

async function receive(input: {
  db: AppDb;
  integration: SlackAccountIntegrationRow;
  payload: JsonObject;
}) {
  const payload = {
    ...input.payload,
    team_id: input.integration.externalWorkspaceId,
    api_app_id: input.integration.appId ?? "A_FIXTURE",
  };
  const after: (() => void | Promise<void>)[] = [];
  const response = await handleSlackEventsRequest(
    signed(JSON.stringify(payload), input.integration),
    input.integration.id,
    {
      db: input.db,
      after: (work) => {
        after.push(work);
      },
      nowSeconds: NOW,
      dedupe: new SlackDedupeStore(),
    },
  );
  expect(response.status).toBe(200);
  for (const work of after) await work();
}

describe("cold HTTP worker entity details", () => {
  it("dispatches a signed result_card request through the core entity-details shell after acknowledgement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const seeded = await seedSlackIntegration(db, scaffold, {
        integration: { botUserId: BOT_USER, appId: "A08APP001" },
      });
      const integration = asSlackAccountIntegration(seeded.integration);
      const client = createFakeSlackClient();
      const body = JSON.stringify({
        ...{
          type: "event_callback",
          event_id: "EVcold",
          event: {
            type: "entity_details_requested",
            user: HUMAN,
            trigger_id: "1234.5678.abcdef",
            external_ref: { id: "unknown-attempt", type: "result_card" },
          },
        },
        team_id: TEAM,
        api_app_id: "A08APP001",
      });
      const after: (() => void | Promise<void>)[] = [];
      vi.resetModules();
      const { handleSlackEventsRequest: coldIngress, SlackDedupeStore: ColdDedupe } =
        await import("@/server/integrations/slack/ingress");
      const response = await coldIngress(signed(body, integration), integration.id, {
        db,
        after: (work) => {
          after.push(work);
        },
        pressClientFactory: () => client,
        dedupe: new ColdDedupe(),
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      expect(client.callsTo("entity.presentDetails")).toHaveLength(0);
      for (const work of after) await work();
      expect(client.callsTo("entity.presentDetails").map((call) => call.args)).toEqual([
        { trigger_id: "1234.5678.abcdef", error: { status: "not_found" } },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
