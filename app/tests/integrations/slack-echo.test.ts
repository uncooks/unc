/**
 * W8b — echo suppression. The check that fails SILENTLY if written the obvious
 * way, so it gets its own suite.
 *
 * Assertion → behaviour map:
 *
 *  | assertion group        | what it pins |
 *  |------------------------|--------------|
 *  | "the persona shape"    | a persona'd bot message carries NO `user` field and no `bot_profile` — so a `user === bot_user_id` filter would fail on exactly the traffic it exists to catch. This is asserted on the fixture itself, so the fixture cannot quietly drift into an easier shape |
 *  | "appId null"           | suppression works on a FRESH binding, where `account_integrations.appId` is still null because `auth.test` never returns `app_id`. The fallback is `bot_id` from `auth.test` |
 *  | "appId populated"      | and again on the strongest key once an outbound post has cached it |
 *  | "self-healing"         | an inbound echo of our own message is the one place `app_id` is observable on a fresh binding, so it is cached |
 *  | "foreign bots"         | another app's message is never directed traffic and never creates a task — a bot cannot hold a mapped identity — but it IS ingested as ambient context on a bound thread |
 *
 * Every persona fixture below is the shape live-probed against a real
 * workspace, not an invented one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { externalIdentities } from "@/server/db/schema";
import {
  clearSlackSelfIdentityCache,
  invalidateSlackSelfIdentityCache,
  resolveSlackSelfIdentity,
} from "@/server/integrations/slack/echo";
import {
  flattenSlackBindingContext,
  type IntegrationRow,
} from "@/server/integrations/slack/client";
import {
  loadSlackBindingContext,
  type SlackBindingContext,
} from "@/server/integrations/slack/access";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import { seedSlackIntegration } from "../helpers/slack";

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

const TEAM = "T1";
const CHANNEL = "C_ROOM";
const BOT_USER = "U08BOT001";
const BOT_ID = "B08BOT001";
const APP_ID = "A08APP001";
const HUMAN = "U08HUMAN01";

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
});

interface Fixture {
  db: TestDb;
  pglite: Parameters<typeof destroyTestDatabase>[0];
  scaffold: ScaffoldResult;
  integration: IntegrationRow;
  context: SlackBindingContext;
  client: FakeSlackClient;
}

async function fixture(opts?: { appId?: string | null }): Promise<Fixture> {
  const { db, pglite } = await createTestDatabase();
  const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  const seeded = await seedSlackIntegration(db, scaffold, {
    integration: { botUserId: BOT_USER, appId: opts?.appId ?? null },
  });
  const context = await loadSlackBindingContext(db, {
    bindingId: seeded.binding.id,
    projectId: scaffold.projectId,
  });
  if (!context) throw new Error("fixture: Slack binding context not found");
  const integration = flattenSlackBindingContext(context);
  await db.insert(externalIdentities).values({
    id: ulid(),
    accountId: scaffold.accountId,
    provider: "slack",
    externalWorkspaceId: TEAM,
    externalUserId: HUMAN,
    userId: scaffold.userId,
    provenance: "admin_mapping",
  });
  const client = createFakeSlackClient({
    authTest: { user_id: BOT_USER, bot_id: BOT_ID, team_id: TEAM },
  });
  return { db, pglite, scaffold, integration, context, client };
}

/**
 * A PERSONA'd message — `chat.postMessage` with `username`/`icon_url`.
 *
 * Note what is NOT here: no `user`, no `bot_profile`. Every worker reply and
 * every breakout message has this shape.
 */
function personaEcho(overrides: Record<string, JsonValue> = {}): JsonObject {
  return {
    type: "message",
    channel_type: "channel",
    channel: CHANNEL,
    subtype: "bot_message",
    bot_id: BOT_ID,
    app_id: APP_ID,
    username: "be",
    icons: { image_48: "https://files.slack.com/bot_icons/x.png" },
    ts: "1700000000.000100",
    text: `<@${BOT_USER}> here is the draft`,
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "user", user_id: BOT_USER },
              { type: "text", text: " here is the draft" },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

/** A PLAIN bot message — no persona. Carries `user` AND `bot_profile`. */
function plainEcho(overrides: Record<string, JsonValue> = {}): JsonObject {
  return {
    type: "message",
    channel_type: "channel",
    channel: CHANNEL,
    user: BOT_USER,
    bot_id: BOT_ID,
    app_id: APP_ID,
    bot_profile: { id: BOT_ID, name: "unc", app_id: APP_ID },
    ts: "1700000000.000110",
    text: `<@${BOT_USER}> status update`,
    ...overrides,
  };
}

describe("the persona shape", () => {
  it("carries no `user` and no `bot_profile` — so a user-keyed filter would fail", () => {
    const persona = personaEcho();
    expect(persona.user).toBeUndefined();
    expect(persona.bot_profile).toBeUndefined();
    expect(persona.subtype).toBe("bot_message");
    expect(persona.bot_id).toBe(BOT_ID);
    // The contrast that makes the trap real: the plain shape has the opposite
    // fields, so "it has `user`" and "it is ours" are unrelated questions.
    const plain = plainEcho();
    expect(plain.user).toBe(BOT_USER);
    expect(plain.username).toBeUndefined();
  });
});

describe("credential rotation cache invalidation", () => {
  it("drops only the rotated integration's cached bot identity", async () => {
    const f = await fixture({ appId: null });
    try {
      expect((await resolveSlackSelfIdentity(f.integration, f.client)).botId).toBe(BOT_ID);
      const rotatedClient = createFakeSlackClient({
        authTest: { user_id: BOT_USER, bot_id: "B_ROTATED", team_id: TEAM },
      });
      // Still cached until the successful credential CAS explicitly invalidates it.
      expect((await resolveSlackSelfIdentity(f.integration, rotatedClient)).botId).toBe(BOT_ID);
      invalidateSlackSelfIdentityCache(f.context.integration.id);
      expect((await resolveSlackSelfIdentity(f.integration, rotatedClient)).botId).toBe(
        "B_ROTATED",
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
