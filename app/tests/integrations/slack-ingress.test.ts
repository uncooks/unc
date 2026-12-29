import { registerSlackAccountEventHandler } from "@/server/integrations/slack/account-event-registry";
import { captureSlackAfter, signedSlackInteractivityRequest } from "../helpers/slack-core";
import {
  registerCapabilityHandler,
  type CapabilityHandler,
} from "@/server/integrations/routing/registry";
import { slackCapabilityMetadata } from "../helpers/slack-payload";
import { slackCapabilityValue } from "@/server/integrations/slack/press-normalize";
import {
  registerSlackRoutingProvider,
  setSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";
import { registerSlackEntityDetailsHandler } from "@/server/integrations/slack/entity-details-registry";
/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-restricted-types */
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import { normalizeSlackEvent } from "@/server/integrations/slack/normalize";
import { parseSlackCommand } from "@/server/integrations/slack/command";
import { createSlackOccurrenceEnricher } from "@/server/integrations/slack/enrich";
import { inboxRowFromOccurrence } from "@/server/integrations/routing/admission";
import { createPlaceholderSlackManifest } from "@/lib/slack-manifest";
import {
  accountIntegrations,
  integrationInbox,
  integrationReceipts,
  externalIdentities,
  members,
  slackInstallationSecrets,
} from "@/server/db/schema";
import {
  createSlackClient,
  createEnvGatedSlackClient,
  asSlackAccountIntegration,
  type IntegrationRow,
  type SlackAccountIntegrationRow,
} from "@/server/integrations/slack/client";
import {
  handleSlackEventsRequest,
  handleSlackInteractivityRequest,
  SlackDedupeStore,
  verifySlackSignature,
  type SlackAfter,
} from "@/server/integrations/slack/ingress";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedExternalIdentity, seedSlackIntegration } from "../helpers/slack";
import { createFakeSlackClient } from "../helpers/fake-slack";

const NOW = 1_800_000_000;
const SECRET = "signing-secret";

function signature(body: string, secret = SECRET, timestamp = NOW): string {
  return `v0=${createHmac("sha256", secret)
    .update(`v0:${String(timestamp)}:${body}`)
    .digest("hex")}`;
}

function request(
  body: string,
  opts: { secret?: string; timestamp?: number; signature?: string; contentType?: string } = {},
): Request {
  const timestamp = opts.timestamp ?? NOW;
  return new Request("https://unc.test/slack", {
    method: "POST",
    headers: {
      "content-type": opts.contentType ?? "application/json",
      "x-slack-request-timestamp": String(timestamp),
      "x-slack-signature": opts.signature ?? signature(body, opts.secret ?? SECRET, timestamp),
    },
    body,
  });
}

function captureAfter(): { after: SlackAfter; run: () => Promise<void>; count: () => number } {
  const callbacks: (() => void | Promise<void>)[] = [];
  return {
    after: (callback) => callbacks.push(callback),
    run: async () => {
      for (const callback of callbacks.splice(0)) await callback();
    },
    count: () => callbacks.length,
  };
}

async function fixture(botUserId?: string) {
  const database = await createTestDatabase();
  const scaffold = await scaffoldTask(database.db, { withWorker: false });
  const { integration } = await seedSlackIntegration(database.db, scaffold, {
    integration: {
      botId: "B_BOT",
      signingSecret: SECRET,
      appId: "A1",
      healthCheckedAt: new Date(),
      ...(botUserId ? { botUserId } : {}),
    },
  });
  return { ...database, scaffold, integration: asSlackAccountIntegration(integration) };
}

describe("Slack v0 verification", () => {
  it("signs the exact raw body bytes", () => {
    const raw = '{ "type": "event_callback", "event_id": "E1" }';
    expect(
      verifySlackSignature({
        rawBody: raw,
        timestamp: String(NOW),
        signature: signature(raw),
        signingSecret: SECRET,
        nowSeconds: NOW,
      }),
    ).toBe(true);
    expect(
      verifySlackSignature({
        rawBody: JSON.stringify(JSON.parse(raw)),
        timestamp: String(NOW),
        signature: signature(raw),
        signingSecret: SECRET,
        nowSeconds: NOW,
      }),
    ).toBe(false);
  });

  it.each([
    [
      "tampered body",
      {
        rawBody: "tampered",
        timestamp: String(NOW),
        signature: signature("original"),
        signingSecret: SECRET,
      },
    ],
    [
      "wrong secret",
      {
        rawBody: "body",
        timestamp: String(NOW),
        signature: signature("body"),
        signingSecret: "wrong",
      },
    ],
    [
      "stale timestamp",
      {
        rawBody: "body",
        timestamp: String(NOW - 301),
        signature: signature("body", SECRET, NOW - 301),
        signingSecret: SECRET,
      },
    ],
    [
      "future timestamp",
      {
        rawBody: "body",
        timestamp: String(NOW + 301),
        signature: signature("body", SECRET, NOW + 301),
        signingSecret: SECRET,
      },
    ],
    [
      "missing signature",
      { rawBody: "body", timestamp: String(NOW), signature: null, signingSecret: SECRET },
    ],
    [
      "malformed signature",
      { rawBody: "body", timestamp: String(NOW), signature: "v0=nope", signingSecret: SECRET },
    ],
    [
      "malformed timestamp",
      { rawBody: "body", timestamp: "1.5", signature: signature("body"), signingSecret: SECRET },
    ],
  ])("rejects %s", (_label, args) => {
    expect(verifySlackSignature({ ...args, nowSeconds: NOW })).toBe(false);
  });
});

describe("Slack ingress routes", () => {
  it("returns url_verification and gives unknown ids the same rejection as bad signatures", async () => {
    const f = await fixture();
    try {
      const body = JSON.stringify({ type: "url_verification", challenge: "challenge-token" });
      const scheduled = captureAfter();
      const ok = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      const unknown = await handleSlackEventsRequest(request(body), ulid(), {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      const bad = await handleSlackEventsRequest(
        request(body, { signature: signature(body, "wrong") }),
        f.integration.id,
        { db: f.db, after: scheduled.after, nowSeconds: NOW },
      );
      expect([ok.status, await ok.text()]).toEqual([200, "challenge-token"]);
      expect([unknown.status, await unknown.text()]).toEqual([401, "unauthorized"]);
      expect([bad.status, await bad.text()]).toEqual([401, "unauthorized"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  // Account deletion removes the `account_integrations` row entirely. A future
  // callback for that integration id must
  // resolve to the SAME clean rejection as an id that never existed, with no
  // crash and no processor work, even though the request is validly signed
  // with the secret the deleted installation held.
  it("resolves nothing for a validly-signed callback whose integration was deleted", async () => {
    const f = await fixture();
    try {
      const deletedSecret = f.integration.signingSecret;
      await f.db.delete(accountIntegrations).where(eq(accountIntegrations.id, f.integration.id));

      const calls: string[] = [];
      const scheduled = captureAfter();
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-deleted",
        team_id: "T1",
        event: { type: "message", channel: "C1", ts: "1.1" },
      });
      const response = await handleSlackEventsRequest(
        request(body, { secret: deletedSecret }),
        f.integration.id,
        { db: f.db, after: scheduled.after, nowSeconds: NOW },
      );
      await scheduled.run();

      expect([response.status, await response.text()]).toEqual([401, "unauthorized"]);
      expect(scheduled.count()).toBe(0);
      expect(calls).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("acks before a slow registered account event handler", async () => {
    const f = await fixture();
    try {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      registerSlackAccountEventHandler("test_slow", () => blocked);
      const scheduled = captureAfter();
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-slow",
        team_id: "T1",
        event: { type: "test_slow", channel: "C1", ts: "1.1" },
      });
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      expect(scheduled.count()).toBe(1);
      const work = scheduled.run();
      await Promise.resolve();
      expect(scheduled.count()).toBe(0);
      release();
      await work;
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("dedupes event_id and channel/ts atomically while namespacing integrations", async () => {
    const f = await fixture();
    try {
      const { integration: secondRow } = await seedSlackIntegration(f.db, f.scaffold, {
        integration: {
          id: ulid(),
          externalWorkspaceId: "T2",
          signingSecret: SECRET,
          appId: "A1",
          healthCheckedAt: new Date(),
        },
      });
      const second = asSlackAccountIntegration(secondRow);
      const calls: string[] = [];
      registerSlackAccountEventHandler("test_dedupe", async ({ integration }) => {
        calls.push(integration.id);
      });
      const store = new SlackDedupeStore();
      const deliver = async (
        integration: SlackAccountIntegrationRow,
        eventId: string,
        team: string,
        channel: string,
        ts: string,
      ) => {
        const scheduled = captureAfter();
        const body = JSON.stringify({
          type: "event_callback",
          api_app_id: "A1",
          event_id: eventId,
          team_id: team,
          event: { type: "test_dedupe", channel, ts },
        });
        await handleSlackEventsRequest(request(body), integration.id, {
          db: f.db,
          after: scheduled.after,
          dedupe: store,
          nowSeconds: NOW,
        });
        await scheduled.run();
      };
      await Promise.all([
        deliver(f.integration, "E1", "T1", "C1", "1.1"),
        deliver(f.integration, "E1", "T1", "C1", "1.1"),
      ]);
      await deliver(f.integration, "E2", "T1", "C1", "1.1");
      await deliver(second, "E1", "T2", "C1", "1.1");
      expect(calls).toEqual([f.integration.id, second.id]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each([
    ["message", "app_mention"],
    ["app_mention", "message"],
  ])("durably admits twins in order %s then %s without legacy dispatch", async (first, second) => {
    const f = await fixture();
    try {
      for (const [index, type] of [first, second, first].entries()) {
        const body = JSON.stringify({
          type: "event_callback",
          api_app_id: "A1",
          event_id: index === 2 ? "E-0" : `E-${String(index)}`,
          team_id: "T1",
          event: { type, user: "U1", channel: "C1", ts: "1.1", text: "@unc implement" },
        });
        const scheduled = captureAfter();
        const response = await handleSlackEventsRequest(request(body), f.integration.id, {
          db: f.db,
          after: scheduled.after,
          nowSeconds: NOW,
        });
        expect(response.status).toBe(200);
        const rows = await f.db.select().from(integrationInbox);
        expect(rows).toHaveLength(Math.min(index + 1, 2));
        expect(rows.every((row) => row.eventType === "slack.mention")).toBe(true);
        expect(new Set(rows.map((row) => row.subjectKey)).size).toBe(1);
        await scheduled.run();
      }
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("admits user_change durably before ack without a mapping or process-local reservation", async () => {
    const f = await fixture();
    try {
      const store = new SlackDedupeStore();
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-user",
        team_id: "T1",
        event: { type: "user_change", user: { id: "U1" } },
      });
      for (let pass = 0; pass < 2; pass++) {
        const scheduled = captureAfter();
        const response = await handleSlackEventsRequest(request(body), f.integration.id, {
          db: f.db,
          after: scheduled.after,
          dedupe: store,
          nowSeconds: NOW,
        });
        expect(response.status).toBe(200);
        expect(await f.db.select().from(integrationInbox)).toHaveLength(1);
        expect(store.sizeFor(f.integration.id)).toBe(0);
        await scheduled.run();
      }
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("isolates identity-only controls and refuses unsigned legacy DM choices", async () => {
    const f = await fixture();
    const scheduled = captureSlackAfter();
    try {
      const handedOff = ["unc_identity_link", "result_card_link"];
      for (const actionId of [
        ...handedOff,
        "unc_dm_start_new",
        "unc_dm_continue",
        `unc_dm_continue:${ulid()}`,
        "unc_dm_continue_select",
        "unc_dm_continue_extra",
        "unc_dm_continue:",
        "unc_ask_user_answer",
        "result_card_accept",
        "unc_breakout_open",
        "unc_summary_post",
      ]) {
        const payload: JsonObject = {
          type: "block_actions",
          api_app_id: "A1",
          team: { id: "T1" },
          user: { id: "U1" },
          actions: [
            { action_id: "unc_ask_user_answer", value: "not-allowed" },
            { action_id: actionId, value: "child-token" },
          ],
        };
        const response = await handleSlackInteractivityRequest(
          signedSlackInteractivityRequest(payload, { timestamp: NOW, signingSecret: SECRET }),
          f.integration.id,
          {
            db: f.db,
            after: scheduled.after,
            nowSeconds: NOW,
          },
        );
        expect([response.status, await response.text()]).toEqual([200, ""]);
        await scheduled.run();
      }
      expect((await f.db.select().from(integrationInbox)).map((row) => row.eventType)).toEqual([
        "slack.identity_link",
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("never falls back to legacy interactivity for unsigned feature controls", async () => {
    const f = await fixture();
    try {
      const scheduled = captureAfter();
      const response = await handleSlackInteractivityRequest(
        signedSlackInteractivityRequest(
          { type: "view_submission", api_app_id: "A1", team: { id: "T1" }, user: { id: "U1" } },
          { timestamp: NOW, signingSecret: SECRET },
        ),
        f.integration.id,
        {
          db: f.db,
          after: scheduled.after,
          nowSeconds: NOW,
        },
      );
      expect([response.status, await response.text(), scheduled.count()]).toEqual([200, "", 0]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("decodes form payload without normalizing the signed bytes and 200-drops malformed forms", async () => {
    const f = await fixture();
    try {
      const seen: unknown[] = [];
      const payload = JSON.stringify({
        type: "block_actions",
        api_app_id: "A1",
        team: { id: "T1" },
        value: "a+b & c",
      });
      const raw = new URLSearchParams({ payload }).toString();
      const scheduled = captureAfter();
      const response = await handleSlackInteractivityRequest(
        request(raw, { contentType: "application/x-www-form-urlencoded" }),
        f.integration.id,
        { db: f.db, after: scheduled.after, nowSeconds: NOW },
      );
      expect(response.status).toBe(200);
      await scheduled.run();
      expect(seen).toEqual([]);
      const malformed = captureAfter();
      const dropped = await handleSlackInteractivityRequest(
        request("payload=%7Bbad", { contentType: "application/x-www-form-urlencoded" }),
        f.integration.id,
        { db: f.db, after: malformed.after, nowSeconds: NOW },
      );
      expect([dropped.status, malformed.count()]).toEqual([200, 0]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("200-drops unsupported types and does not log untrusted retry metadata", async () => {
    const f = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const body of [
        JSON.stringify({ type: "unsupported" }),
        JSON.stringify({
          type: "app_rate_limited",
          team_id: "T1",
          api_app_id: "A1",
          minute_rate_limited: 42,
        }),
      ]) {
        const scheduled = captureAfter();
        expect(
          (
            await handleSlackEventsRequest(request(body), f.integration.id, {
              db: f.db,
              after: scheduled.after,
              nowSeconds: NOW,
            })
          ).status,
        ).toBe(200);
        await scheduled.run();
      }
      const eventBody = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-retry",
        team_id: "T1",
        event: { type: "message", channel: "C", ts: "1" },
      });
      const retryRequest = request(eventBody);
      retryRequest.headers.set("x-slack-retry-num", "1");
      retryRequest.headers.set("x-slack-retry-reason", "http_timeout");
      const scheduled = captureAfter();
      await handleSlackEventsRequest(retryRequest, f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      await scheduled.run();
      expect((await f.db.select().from(integrationInbox)).map((row) => row.eventType)).toEqual([
        "slack.state",
      ]);
      expect(warn.mock.calls.flat().join(" ")).not.toContain("http_timeout");
      expect(warn.mock.calls.flat().join(" ")).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
      await destroyTestDatabase(f.pglite);
    }
  });

  it("drops a validly signed payload for another workspace", async () => {
    const f = await fixture();
    try {
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-cross",
        team_id: "T-other",
        event: { type: "message", channel: "C", ts: "1" },
      });
      const scheduled = captureAfter();
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      await scheduled.run();
      expect([response.status, scheduled.count()]).toEqual([200, 0]);
      expect(await f.db.select().from(integrationInbox)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("rejects content type and declared/actual oversize before signature lookup", async () => {
    // `null` deliberately proves these return before touching the database.
    const db = null as never;
    const wrongType = request("{}", { contentType: "text/plain" });
    expect(
      (await handleSlackEventsRequest(wrongType, ulid(), { db, after: captureAfter().after }))
        .status,
    ).toBe(415);

    const declared = request("{}");
    declared.headers.set("content-length", String(2 * 1024 * 1024 + 1));
    expect(
      (await handleSlackEventsRequest(declared, ulid(), { db, after: captureAfter().after }))
        .status,
    ).toBe(413);

    const actual = request("x".repeat(2 * 1024 * 1024 + 1));
    expect(
      (await handleSlackEventsRequest(actual, ulid(), { db, after: captureAfter().after })).status,
    ).toBe(413);
  });

  it("fails closed when an event callback omits or mismatches workspace/app identity", async () => {
    const f = await fixture();
    try {
      const payloads = [
        {
          type: "event_callback",
          api_app_id: "A1",
          event_id: "missing-team",
          event: { type: "message" },
        },
        {
          type: "event_callback",
          team_id: "T1",
          event_id: "missing-app",
          event: { type: "message" },
        },
        {
          type: "event_callback",
          api_app_id: "A-other",
          team_id: "T1",
          event_id: "wrong-app",
          event: { type: "message" },
        },
      ];
      for (const payload of payloads) {
        const scheduled = captureAfter();
        const response = await handleSlackEventsRequest(
          request(JSON.stringify(payload)),
          f.integration.id,
          { db: f.db, after: scheduled.after, nowSeconds: NOW },
        );
        expect([response.status, scheduled.count()]).toEqual([200, 0]);
      }
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Last inbound event tracking", () => {
  it("records type/channel/timestamp from a signature-verified event and ignores an invalid signature", async () => {
    const f = await fixture();
    try {
      const eventTimeSeconds = 1_700_000_000;
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-inbound",
        team_id: "T1",
        event_time: eventTimeSeconds,
        event: { type: "app_mention", channel: "C-INBOUND", ts: "1.1" },
      });
      const scheduled = captureAfter();
      await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      await scheduled.run();
      const [row] = await f.db
        .select({
          at: slackInstallationSecrets.lastInboundEventAt,
          type: slackInstallationSecrets.lastInboundEventType,
          channelId: slackInstallationSecrets.lastInboundEventChannelId,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(row?.type).toBe("app_mention");
      expect(row?.channelId).toBe("C-INBOUND");
      expect(row?.at?.getTime()).toBe(eventTimeSeconds * 1000);

      // Invalid signature: the request is unauthenticated and must never mutate
      // binding state, even though everything about the payload is otherwise
      // well-formed.
      const badBody = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-bad-sig",
        team_id: "T1",
        event_time: eventTimeSeconds + 1000,
        event: { type: "app_mention", channel: "C-SHOULD-NOT-LAND", ts: "2.2" },
      });
      const badScheduled = captureAfter();
      const badResponse = await handleSlackEventsRequest(
        request(badBody, { signature: signature(badBody, "wrong-secret") }),
        f.integration.id,
        { db: f.db, after: badScheduled.after, nowSeconds: NOW },
      );
      expect(badResponse.status).toBe(401);
      expect(badScheduled.count()).toBe(0);
      const [unchanged] = await f.db
        .select({
          channelId: slackInstallationSecrets.lastInboundEventChannelId,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(unchanged?.channelId).toBe("C-INBOUND");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("fences the update to the addressed integration only", async () => {
    const f = await fixture();
    try {
      const otherScaffold = await scaffoldTask(f.db, { withWorker: false });
      const { integration: other } = await seedSlackIntegration(f.db, otherScaffold, {
        integration: {
          id: ulid(),
          externalWorkspaceId: "T-OTHER",
          signingSecret: SECRET,
          appId: "A1",
        },
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-fence",
        team_id: "T1",
        event_time: 1_700_000_000,
        event: { type: "message", channel: "C1", ts: "1.1" },
      });
      const scheduled = captureAfter();
      await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      await scheduled.run();
      const [untouched] = await f.db
        .select({ at: slackInstallationSecrets.lastInboundEventAt })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, other.id))
        .limit(1);
      expect(untouched?.at).toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("never moves lastInboundEventAt backwards for an out-of-order retry", async () => {
    const f = await fixture();
    try {
      const newer = 1_700_000_500;
      const older = 1_700_000_000;
      const deliver = async (eventId: string, eventTime: number, channel: string) => {
        const body = JSON.stringify({
          type: "event_callback",
          api_app_id: "A1",
          event_id: eventId,
          team_id: "T1",
          event_time: eventTime,
          event: { type: "message", channel, ts: "1.1" },
        });
        const scheduled = captureAfter();
        await handleSlackEventsRequest(request(body), f.integration.id, {
          db: f.db,
          after: scheduled.after,
          nowSeconds: NOW,
        });
        await scheduled.run();
      };
      await deliver("E-newer", newer, "C-NEW");
      await deliver("E-older-retry", older, "C-OLD");
      const [row] = await f.db
        .select({
          at: slackInstallationSecrets.lastInboundEventAt,
          channelId: slackInstallationSecrets.lastInboundEventChannelId,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(row?.at?.getTime()).toBe(newer * 1000);
      expect(row?.channelId).toBe("C-NEW");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("still routes the event when the last-inbound write throws", async () => {
    const f = await fixture();
    try {
      // Simulate a write-path failure that hits only the fenced UPDATE (not the
      // earlier binding lookup, which selects the whole row and must keep
      // working): any write setting a non-null value now violates a check
      // constraint. This is the regression the naive "write, then route"
      // placement introduces: a throw here must not swallow an already-
      // verified, already-acked event.
      await f.db.execute(
        sql`alter table slack_installation_secrets add constraint force_inbound_write_failure check (last_inbound_event_at is null)`,
      );
      let routed = 0;
      registerSlackAccountEventHandler("test_telemetry_failure", async () => {
        routed += 1;
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-throws",
        team_id: "T1",
        event_time: 1_700_000_000,
        event: { type: "test_telemetry_failure", channel: "C1", ts: "1.1" },
      });
      const scheduled = captureAfter();
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      await scheduled.run();
      expect(routed).toBe(1);
    } finally {
      // The database is shared across this file's tests and reset with DELETE,
      // which cannot drop a constraint. Leaving it would fail every later
      // last-inbound write.
      await f.db.execute(
        sql`alter table slack_installation_secrets drop constraint if exists force_inbound_write_failure`,
      );
      await destroyTestDatabase(f.pglite);
    }
  });

  it("falls back to the ingress arrival clock when event_time is missing", async () => {
    const f = await fixture();
    try {
      let routed = 0;
      registerSlackAccountEventHandler("test_missing_clock", async () => {
        routed += 1;
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-no-time",
        team_id: "T1",
        event: { type: "test_missing_clock", channel: "C1", ts: "1.1" },
      });
      const scheduled = captureAfter();
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      await scheduled.run();
      expect(routed).toBe(1);
      const [row] = await f.db
        .select({ at: slackInstallationSecrets.lastInboundEventAt })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(row?.at?.getTime()).toBe(NOW * 1000);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("falls back to the ingress arrival clock when event_time is malformed", async () => {
    const f = await fixture();
    try {
      let routed = 0;
      registerSlackAccountEventHandler("test_malformed_clock", async () => {
        routed += 1;
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-bad-time",
        team_id: "T1",
        event_time: "not-a-number",
        event: { type: "test_malformed_clock", channel: "C1", ts: "1.1" },
      });
      const scheduled = captureAfter();
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      expect(response.status).toBe(200);
      await scheduled.run();
      expect(routed).toBe(1);
      const [row] = await f.db
        .select({ at: slackInstallationSecrets.lastInboundEventAt })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(row?.at?.getTime()).toBe(NOW * 1000);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  /**
   * `integration` (and its `lifecycleRevision`) is resolved once, at the top
   * of `handleSlackEventsRequest`, BEFORE the ack — and captured in the
   * closure that runs later, detached. A credential rotation racing between
   * that resolution and the detached write must not let a callback verified
   * against the OLD signing secret write an observation that reads as proof
   * the NEW credentials work. Simulating the race directly (bump the row's
   * `lifecycleRevision` between resolution and the detached run, exactly what
   * `rotateIntegrationCredentials` does) isolates the fence from the rest of
   * rotation's behavior.
   */
  it("does not repopulate the observation from a pre-rotation callback that lands after rotation", async () => {
    const f = await fixture();
    try {
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-stale-revision",
        team_id: "T1",
        event_time: 1_700_000_000,
        event: { type: "message", channel: "C-STALE", ts: "1.1" },
      });
      const scheduled = captureAfter();
      // Resolves `integration` at revision 0 and schedules the detached work,
      // but does not run it yet.
      await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      // A rotation lands in between: same mutation `rotateIntegrationCredentials` makes.
      await f.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1` })
        .where(eq(accountIntegrations.id, f.integration.id));
      // Now the stale-revision callback actually runs.
      await scheduled.run();
      const [row] = await f.db
        .select({
          at: slackInstallationSecrets.lastInboundEventAt,
          channelId: slackInstallationSecrets.lastInboundEventChannelId,
        })
        .from(slackInstallationSecrets)
        .where(eq(slackInstallationSecrets.accountIntegrationId, f.integration.id))
        .limit(1);
      expect(row?.at).toBeNull();
      expect(row?.channelId).toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("drops the event when the installation revision changes before detached processing", async () => {
    const f = await fixture();
    try {
      let routed = 0;
      registerSlackAccountEventHandler("test_stale_revision", async () => {
        routed++;
      });
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-stale-revision-routes",
        team_id: "T1",
        event_time: 1_700_000_000,
        event: { type: "test_stale_revision", channel: "C1", ts: "1.1" },
      });
      const scheduled = captureAfter();
      await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      await f.db
        .update(accountIntegrations)
        .set({ lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1` })
        .where(eq(accountIntegrations.id, f.integration.id));
      await scheduled.run();
      expect(routed).toBe(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Slack dedupe bounds", () => {
  it("expires entries and enforces its hard cap", async () => {
    let now = 100;
    const store = new SlackDedupeStore({ ttlMs: 10, maxEntries: 2, now: () => now });
    expect(await store.reserve("I1", ["a"])).toBe(true);
    expect(await store.reserve("I1", ["a"])).toBe(false);
    expect(await store.reserve("I1", ["b"])).toBe(true);
    expect(await store.reserve("I1", ["c"])).toBe(true);
    expect(store.sizeFor("I1")).toBe(2);
    expect(store.has("I1", "a")).toBe(false);
    now = 111;
    expect(await store.reserve("I1", ["b"])).toBe(true);
  });

  it("caps each integration independently", async () => {
    const store = new SlackDedupeStore({ ttlMs: 100, maxEntries: 2, now: () => 1 });
    expect(await store.reserve("I1", ["a", "b"])).toBe(true);
    expect(await store.reserve("I2", ["x", "y"])).toBe(true);
    expect(await store.reserve("I1", ["c"])).toBe(true);
    expect(store.has("I1", "a")).toBe(false);
    expect(store.has("I2", "x")).toBe(true);
    expect(store.sizeFor("I2")).toBe(2);
  });
});

describe("in-module Slack fake gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is available with E2E_DB=pglite but unreachable in ordinary production", async () => {
    const integration = {
      id: "I1",
      botToken: "never-used",
      botUserId: "U_BOT",
      externalWorkspaceId: "T1",
    } as IntegrationRow;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    vi.stubEnv("E2E_DB", "");
    expect(() => createEnvGatedSlackClient(integration)).toThrow(/only available/);
    vi.stubEnv("E2E_DB", "pglite");
    await expect(createEnvGatedSlackClient(integration).authTest()).resolves.toMatchObject({
      user_id: "U_BOT",
      team_id: "T1",
    });
  });
});

describe("Slack reaction idempotency", () => {
  it("accepts Slack's already-present/already-absent errors but preserves real failures", async () => {
    const codes = ["already_reacted", "no_reaction", "not_reacted", "invalid_name"];
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ ok: false, error: codes.shift() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const client = createSlackClient({ token: "not-real", fetchImpl, maxRetries: 0 });
    await expect(
      client.reactionsAdd({ channel: "C1", timestamp: "1.1", name: "eyes" }),
    ).resolves.toBeUndefined();
    await expect(
      client.reactionsRemove({ channel: "C1", timestamp: "1.1", name: "eyes" }),
    ).resolves.toBeUndefined();
    await expect(
      client.reactionsRemove({ channel: "C1", timestamp: "1.1", name: "eyes" }),
    ).resolves.toBeUndefined();
    await expect(
      client.reactionsAdd({ channel: "C1", timestamp: "1.1", name: "bad" }),
    ).rejects.toMatchObject({ code: "invalid_name" });
  });
});

describe("Slack app id discovery", () => {
  it("reads app_id from the first outbound message without failing a successful post on cache error", async () => {
    const seen: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            ts: "1.1",
            message: { app_id: "A123" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    const client = createSlackClient({
      token: "not-real",
      fetchImpl,
      onAppId: async (appId) => {
        seen.push(appId);
        throw new Error("db unavailable");
      },
    });
    await expect(client.chatPostMessage({ channel: "C1", text: "hello" })).resolves.toEqual({
      ts: "1.1",
      appId: "A123",
    });
    expect(seen).toEqual(["A123"]);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("db unavailable");
    warn.mockRestore();
  });
});

/**
 * Every scope and every event is pinned by name.
 *
 * unc distributes one INTERNAL app per customer workspace, so the manifest is
 * effectively irreversible: a scope or event removed here cannot be restored by
 * a code change — it needs every customer's Slack admin to reinstall the app.
 * Removal is the cheap direction, addition is the expensive one, so the exact
 * lists are asserted rather than a spot-check. The manifest includes scopes and events for the full supported lifecycle,
 * including canvas reads, file reads, and workspace access changes.
 *
 * Adding to either list is fine and expected — the assertion is a floor, not a
 * ceiling. Deleting from one should require deliberately editing this test.
 */
const MANIFEST_SCOPES = [
  "app_mentions:read",
  "canvases:read", // canvases.sections.lookup — the only source of `section_id` (W13)
  "canvases:write", // canvases.create/edit/delete/access.* — W13 is dead without it
  "channels:history",
  "channels:read", // conversations.info; also insures the archive events against a doc conflict
  "chat:write",
  "chat:write.customize",
  "files:read", // W8c file ingestion
  "files:write", // W9 artifact delivery
  "groups:history",
  "groups:read",
  "im:history",
  "im:write",
  "links:read", // Slack gates delivery of `link_shared` on this, not on links:write
  "links:write", // chat.unfurl — writes into a message somebody else wrote
  "mpim:history",
  "reactions:write",
  "usergroups:read",
  "users:read",
  "users:read.email",
] as const;

const MANIFEST_EVENTS = [
  "app_mention",
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
  "app_uninstalled", // survives its own subject: after revocation there is no state to resolve
  "tokens_revoked",
  "channel_archive", // with W8b, the only terminal transition in the design
  "channel_unarchive", // §4.1.3 "reopened → resume"; without it archive is permanent
  "channel_deleted",
  "group_archive",
  "group_unarchive",
  "group_deleted",
  "channel_left", // the likeliest real ending: bot removed from the channel
  "group_left",
  "channel_rename", // the cached channel name a transcript row prints; payload carries the new one
  "group_rename",
  "member_left_channel",
  "team_join", // free with users:read, carries the full user object
  "user_change",
  "subteam_created", // the role-collision scan is point-in-time without these
  "subteam_updated",
  "team_access_granted", // free, and org_deploy_enabled is already true
  "team_access_revoked",
  "app_home_opened",
  "link_shared", // needs links:read to be delivered, and unfurl_domains to fire at all
  "entity_details_requested", // Work Object details panel; scope-free, needs rich_previews active
] as const;

/**
 * Match one LIVE list entry: a whole line, indented by spaces/tabs only.
 *
 * A plain substring check is defeated by the most idiomatic way to disable a
 * single YAML line — commenting it out (`# - channel_archive`) — and by leaving
 * the name behind in a prose comment while deleting the entry itself. `[ \t]`
 * rather than `\s` because `\s` matches newlines and would let the anchor span
 * lines. The name is regex-escaped: `message.channels`, `chat:write.customize`
 * and `users:read.email` all contain `.`, which would otherwise be a wildcard.
 */
function manifestListItem(name: string): RegExp {
  return new RegExp(`^[ \\t]*- ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m");
}

/**
 * The manifest PARSED, so assertions can name exact paths.
 *
 * A whole-line regex proves a string is present somewhere in the file; it does
 * not prove it is in the right list. An event moved into `oauth_config.scopes.bot`,
 * or a scope into `bot_events`, satisfies every line-anchored check while
 * producing an app Slack will reject or silently under-permission. Since this
 * manifest is irreversible per customer, the test has to fail when the file is
 * WRONG, not merely when a name is ABSENT.
 */
async function parsedManifest(): Promise<{
  scopes: unknown;
  events: unknown;
  appHome: Record<string, unknown> | undefined;
  interactivity: Record<string, unknown> | undefined;
}> {
  const raw = await readFile(new URL("../../slack/manifest.yaml", import.meta.url), "utf8");
  const doc = parseYaml(raw) as {
    features?: { app_home?: Record<string, unknown> };
    oauth_config?: { scopes?: { bot?: unknown } };
    settings?: {
      event_subscriptions?: { bot_events?: unknown };
      interactivity?: Record<string, unknown>;
    };
  };
  return {
    scopes: doc.oauth_config?.scopes?.bot,
    events: doc.settings?.event_subscriptions?.bot_events,
    appHome: doc.features?.app_home,
    interactivity: doc.settings?.interactivity,
  };
}

describe("Slack manifest", () => {
  it("pins the irreversible day-one events, scopes, and manual delayed-event instruction", async () => {
    const { scopes, events, interactivity } = await parsedManifest();
    // Exact set equality in both directions, at the exact YAML paths. Equality
    // rather than containment so the counts are ENFORCED, not asserted in prose:
    // an entry added without updating these lists fails here and has to be
    // justified in the same change.
    expect(scopes).toEqual([...MANIFEST_SCOPES]);
    expect(events).toEqual([...MANIFEST_EVENTS]);

    // Belt and braces: also require each name to be a live, uncommented line,
    // which set equality on the parsed doc cannot see.
    const manifest = await readFile(new URL("../../slack/manifest.yaml", import.meta.url), "utf8");
    for (const event of MANIFEST_EVENTS) expect(manifest).toMatch(manifestListItem(event));
    for (const scope of MANIFEST_SCOPES) expect(manifest).toMatch(manifestListItem(scope));
    expect(manifest).toContain("org_deploy_enabled: true");
    // W10 rides on interactivity being enabled and requires NO new scope:
    // `views.open` needs none (live-probed — a bogus trigger_id comes back
    // `invalid_trigger_id`, not `missing_scope`, and Slack checks scope first).
    // Asserted on the PARSED doc, not as a substring: `interactivity:` appears
    // in a comment too, and a substring match is a spell-check rather than a pin.
    expect(interactivity?.is_enabled).toBe(true);
    expect(typeof interactivity?.request_url).toBe("string");
    expect(String(interactivity?.request_url)).toContain("/interactivity");
  });

  /**
   * A user CANNOT DM an app whose Messages tab is disabled or read-only. unc
   * can open a W11 breakout DM regardless, so the failure is silent and
   * one-way: the human simply cannot reply and `message.im` never fires from
   * their side. Unlike a scope this is reversible app config, but it would ship
   * visibly broken.
   */
  it("keeps the App Home messages tab open so breakout DMs are two-way", async () => {
    // Exact path, so the keys must actually be nested under
    // `features.app_home` — a stray `messages_tab_enabled: true` anywhere else
    // in the file changes nothing about the app Slack builds.
    const { appHome } = await parsedManifest();
    expect(appHome?.messages_tab_enabled).toBe(true);
    expect(appHome?.messages_tab_read_only_enabled).toBe(false);

    // Belt and braces: live, uncommented lines.
    const manifest = await readFile(new URL("../../slack/manifest.yaml", import.meta.url), "utf8");
    expect(manifest).toMatch(/^[ \t]*app_home:$/m);
    expect(manifest).toMatch(/^[ \t]*messages_tab_enabled: true$/m);
    expect(manifest).toMatch(/^[ \t]*messages_tab_read_only_enabled: false$/m);
  });

  /**
   * The install sequence's step 1 offers admins a placeholder manifest from
   * the bind form, before any binding (and therefore any real integration id)
   * exists. It must describe the exact same app as the checked-in YAML — full
   * structural equality, not a field-by-field spot check, so a change to
   * either one that the other doesn't mirror fails here rather than shipping
   * two apps that quietly diverge.
   */
  it("pins the bind-form placeholder manifest to the checked-in YAML", async () => {
    const raw = await readFile(new URL("../../slack/manifest.yaml", import.meta.url), "utf8");
    const doc: unknown = parseYaml(raw);
    expect(doc).toEqual(createPlaceholderSlackManifest());
  });
});

describe("Playwright fake wiring", () => {
  /**
   * The gate test above proves `createEnvGatedSlackClient` behaves; this proves
   * the seam has a LIVE CONSUMER. `UNC_SLACK_FAKE` is only ever set by
   * `playwright.config.ts`'s `webServerEnv()`, and e2e does not run in CI — so
   * without this assertion, deleting that one line would unwire
   * `e2e/slack-transport.spec.ts` with nothing failing anywhere.
   *
   * Match a whole LIVE line, not a substring. The explanatory comment beside
   * the assignment also contains `UNC_SLACK_FAKE`, so a name-only check would
   * survive deleting the very line it guards; and anchoring with `\s*` (which
   * cannot absorb `// `) means commenting the line out fails too — that being
   * the likeliest shape of a well-meaning cleanup.
   */
  it("keeps the e2e webServer pointed at the in-module fake", async () => {
    const config = await readFile(new URL("../../playwright.config.ts", import.meta.url), "utf8");
    expect(config).toMatch(/^\s*base\.UNC_SLACK_FAKE = "1";$/m);
  });
});

describe("core ingress normalization", () => {
  it.each(["message", "app_mention"])(
    "classifies %s using authenticated addressing, not delivery type",
    async (type) => {
      const f = await fixture();
      try {
        const occurrence = normalizeSlackEvent({
          integration: f.integration,
          payload: {
            event_id: `E-${type}`,
            event: { type, channel: "C1", ts: "1.000001", text: "@unc implement this" },
          },
        });
        expect(occurrence?.envelope.type).toBe("slack.mention");
        expect(occurrence?.subjectKey).toBe("C1:1.000001");
        expect(occurrence?.envelope.command).toEqual({
          addressed: true,
          verb: "implement",
          projectSlug: null,
          roles: [],
        });
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("preserves safe authenticated shared-message context without private URLs", async () => {
    const f = await fixture();
    try {
      const shared = {
        is_msg_unfurl: true,
        is_share: true,
        text: "shared private content",
        fallback: "shared fallback",
        author_name: "A Colleague",
        author_subname: "colleague",
        author_id: "U_COLLEAGUE",
        ts: "1.000001",
        channel_id: "D_PRIVATE",
      };
      const occurrence = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-shared-private",
          event: {
            type: "app_mention",
            channel: "C1",
            ts: "2.000001",
            text: "@unc read this",
            attachments: [
              { text: "untrusted website preview", url_private: "https://private.invalid" },
              {
                ...shared,
                url_private: "https://private.invalid/token",
                token: "private-token",
                from_url: "https://slack.invalid/private",
              },
            ],
          },
        },
      });
      expect(occurrence?.payload).toMatchObject({ message: { attachments: [shared] } });
      const stored = JSON.stringify(occurrence);
      expect(stored).not.toContain("url_private");
      expect(stored).not.toContain("private-token");
      expect(stored).not.toContain("https://slack.invalid/private");
      expect(occurrence?.envelope.text).toContain("shared private content");
      expect(occurrence?.envelope.text).toContain("A Colleague (U_COLLEAGUE)");
      expect(occurrence?.envelope.text).not.toContain("untrusted website preview");
      expect(occurrence?.envelope.command?.addressed).toBe(true);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("excludes code and quotes from addressing and parses project/role commands", () => {
    expect(
      parseSlackCommand(
        {
          text: "> @unc implement quoted\n`@unc implement inline`\n```\n@unc implement fenced\n```",
        },
        "UBOT",
      ),
    ).toEqual({ addressed: false, verb: null, projectSlug: null, roles: [] });
    expect(
      parseSlackCommand({ text: "@unc widgets implement this @ts @rust @ts" }, "UBOT"),
    ).toEqual({
      addressed: true,
      verb: "implement",
      projectSlug: "widgets",
      roles: ["ts", "rust"],
    });
    expect(
      parseSlackCommand(
        {
          text: "@unc implement",
          blocks: [
            {
              type: "rich_text",
              elements: [
                { type: "rich_text_quote", elements: [{ type: "text", text: "@unc implement" }] },
                {
                  type: "rich_text_section",
                  elements: [{ type: "text", text: "@unc", style: { code: true } }],
                },
              ],
            },
          ],
        },
        "UBOT",
      ).addressed,
    ).toBe(false);
  });

  it("keeps DM mentions private, ambient replies non-reopening, and bot echoes admitted", async () => {
    const f = await fixture();
    try {
      const normalize = (event: JsonObject) =>
        normalizeSlackEvent({ integration: f.integration, payload: { event_id: "E1", event } });
      expect(
        normalize({ type: "app_mention", channel: "D1", ts: "1.1", text: "@unc implement" })
          ?.envelope.type,
      ).toBe("slack.dm_message");
      const ambient = normalize({
        type: "message",
        channel: "C1",
        ts: "2.1",
        thread_ts: "1.1",
        text: "context",
      });
      expect(ambient?.reopenAuthority).toBe(false);
      expect(ambient?.parentSubjectKey).toBe("C1:1.1");
      expect(normalize({ type: "message", channel: "C1", ts: "1.1", text: "`@unc`" })).toBeNull();
      const bot = normalize({
        type: "message",
        channel: "C1",
        ts: "1.1",
        bot_id: "B1",
        text: "@unc",
      });
      expect(bot?.envelope.actor.isBot).toBe(true);
      expect(bot?.reopenAuthority).toBe(false);
      expect(bot).not.toBeNull();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("projects edits/deletes from exact authenticated revisions without a Slack fetch", async () => {
    const f = await fixture();
    try {
      const payload: JsonObject = {
        event_id: "E-delete",
        event: {
          type: "message",
          subtype: "message_deleted",
          channel: "C1",
          deleted_ts: "1.1",
          event_ts: "3.1",
          previous_message: { ts: "1.1", user: "U1", text: "secret", thread_ts: "1.0" },
        },
      };
      const occurrence = normalizeSlackEvent({ integration: f.integration, payload });
      if (!occurrence) throw new Error("expected deletion");
      expect(occurrence.subjectRevision).toBe("3.1");
      expect(occurrence.isDelete).toBe(true);
      expect(occurrence.envelope.text).toBe("");
      const factory = vi.fn(() => {
        throw new Error("no Slack I/O for mutation");
      });
      const projection = await createSlackOccurrenceEnricher(factory)(f.db, {
        inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
        signal: new AbortController().signal,
      });
      expect(projection.attachments).toEqual([]);
      expect(factory).not.toHaveBeenCalled();
      const edited = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-edit",
          event: {
            type: "message",
            subtype: "message_changed",
            channel: "C1",
            event_ts: "4.1",
            message: { ts: "1.1", user: "U1", text: "@unc implement corrected" },
          },
        },
      });
      expect(edited?.eventClass).toBe("input_mutation");
      expect(edited?.envelope.type).toBe("slack.message_edited");
      expect(edited?.subjectKey).toBe(occurrence.subjectKey);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("normalizes state facts and gives rate-limit retries a stable occurrence identity", async () => {
    const f = await fixture();
    try {
      const state = normalizeSlackEvent({
        integration: f.integration,
        payload: { event_id: "E-state", event: { type: "channel_archive", channel: "C1" } },
      });
      expect(state?.eventClass).toBe("provider_state_fact");
      expect(state?.envelope.type).toBe("slack.state");
      const payload = { type: "app_rate_limited", minute_rate_limited: 42 };
      expect(normalizeSlackEvent({ integration: f.integration, payload })?.occurrenceId).toBe(
        normalizeSlackEvent({ integration: f.integration, payload })?.occurrenceId,
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("core worker enrichment", () => {
  it("preserves authenticated content when the fetched message has been edited", async () => {
    const f = await fixture();
    try {
      const occurrence = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-original",
          event: {
            type: "app_mention",
            channel: "C1",
            user: "U1",
            ts: "1.1",
            text: "@unc implement original",
          },
        },
      });
      if (!occurrence) throw new Error("expected original");
      const client = createFakeSlackClient({
        files: {
          F1: {
            id: "F1",
            name: "canonical.txt",
            size: 8,
            mimetype: "text/plain",
            url_private: "https://files.slack.com/canonical-private-secret",
          },
        },
        replies: {
          "C1:1.1": [
            {
              ts: "1.1",
              text: "@unc widgets implement replacement",
              edited: { ts: "2.1" },
              channel_type: "channel",
              permalink: "https://slack.test/edited",
              files: [
                {
                  id: "F1",
                  name: "changed-name.txt",
                  size: 20,
                  mimetype: "text/plain",
                  url_private: "https://files.slack.com/private-secret",
                },
              ],
            },
          ],
        },
      });
      const projection = await createSlackOccurrenceEnricher(() => client)(f.db, {
        inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
        signal: new AbortController().signal,
      });
      expect(projection.envelope.text).toBe("@unc implement original");
      expect(projection.envelope.command?.projectSlug).toBeNull();
      expect(projection.envelope.url).toBeUndefined();
      expect(projection.attachments?.[0]?.name).toBe("canonical.txt");
      expect(projection.attachments?.[0]?.size).toBe(8);
      expect(projection.attachments?.[0]?.mime).toBe("text/plain");
      expect(JSON.stringify(projection)).not.toContain("private-secret");
      expect(JSON.stringify(projection)).not.toContain("replacement");
      expect(JSON.stringify(projection)).not.toContain("changed-name");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("exposes an own-bot root marker without changing the subject identity", async () => {
    const f = await fixture();
    try {
      const occurrence = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-bot-root",
          event: {
            type: "message",
            channel: "C1",
            user: f.integration.botUserId,
            bot_id: "B1",
            app_id: "A1",
            ts: "1.1",
            text: "root",
            metadata: {
              event_type: "unc_outbox",
              event_payload: { marker: "own-root-marker", untrusted: "discard" },
            },
          },
        },
      });
      if (!occurrence) throw new Error("expected bot echo");
      const client = createFakeSlackClient({ replies: { "C1:1.1": [{ ts: "1.1" }] } });
      const projection = await createSlackOccurrenceEnricher(() => client)(f.db, {
        inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
        signal: new AbortController().signal,
      });
      expect(occurrence.subjectKey).toBe("C1:1.1");
      expect(occurrence.envelope.actor.isBot).toBe(true);
      expect(occurrence.reopenAuthority).toBe(false);
      expect(projection.parentRootMarker).toBe("own-root-marker");
      expect(JSON.stringify(projection)).not.toContain("untrusted");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("retries a missing fetch without producing degraded content", async () => {
    const f = await fixture();
    try {
      const occurrence = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-retry",
          event: {
            type: "message",
            channel: "C1",
            user: "U1",
            ts: "1.1",
            text: "@unc implement original",
          },
        },
      });
      if (!occurrence) throw new Error("expected original");
      const inbox = inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} });
      let attempt = 0;
      const enrich = createSlackOccurrenceEnricher(() =>
        createFakeSlackClient({
          files: {
            F1: {
              id: "F1",
              name: "original.txt",
              size: 12,
              mimetype: "text/plain",
              url_private: "https://files.slack.com/original",
            },
          },
          replies: {
            "C1:1.1":
              ++attempt === 1
                ? []
                : [
                    {
                      ts: "1.1",
                      files: [{ id: "F1", name: "original.txt", size: 12, mimetype: "text/plain" }],
                    },
                  ],
          },
        }),
      );
      await expect(enrich(f.db, { inbox, signal: new AbortController().signal })).rejects.toThrow(
        "slack_message_unavailable",
      );
      const projection = await enrich(f.db, { inbox, signal: new AbortController().signal });
      expect(projection.envelope.text).toBe("@unc implement original");
      expect(projection.attachments?.[0]?.name).toBe("original.txt");
      expect(await f.db.select().from(integrationInbox)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("projects identical content for poor/full twins and reads parent metadata explicitly", async () => {
    const f = await fixture();
    try {
      const file = {
        id: "F1",
        name: "notes.txt",
        size: 8,
        mimetype: "text/plain",
        url_private: "https://files.slack.com/secret",
      };
      const root = {
        ts: "1.0",
        app_id: "A1",
        metadata: { event_type: "unc_outbox", event_payload: { marker: "root-marker" } },
      };
      const child = { ts: "1.1", thread_ts: "1.0", channel_type: "channel", files: [file] };
      const client = createFakeSlackClient({
        files: { F1: file },
        replies: { "C1:1.0": [root, child] },
      });
      const enrich = createSlackOccurrenceEnricher(() => client);
      const projections = [];
      for (const type of ["app_mention", "message"]) {
        const occurrence = normalizeSlackEvent({
          integration: f.integration,
          receivedAt: new Date("2026-01-01T00:00:00Z"),
          payload: {
            event_id: `E-${type}`,
            event: {
              type,
              channel: "C1",
              user: "U1",
              ts: "1.1",
              thread_ts: "1.0",
              text: "@unc implement",
              ...(type === "message" ? { channel_type: "channel", files: [file] } : {}),
            },
          },
        });
        if (!occurrence) throw new Error("expected twin");
        projections.push(
          await enrich(f.db, {
            inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
            signal: new AbortController().signal,
          }),
        );
      }
      expect(projections[0]).toEqual(projections[1]);
      expect(projections[0]?.parentRootMarker).toBe("root-marker");
      expect(JSON.stringify(projections)).not.toContain("url_private");
      expect(
        client
          .callsTo("conversations.replies")
          .some(
            (call) =>
              call.args !== null &&
              isJsonObject(call.args) &&
              call.args.channel === "C1" &&
              call.args.ts === "1.0" &&
              call.args.include_all_metadata === true,
          ),
      ).toBe(true);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("projects the original stored content when a known deletion makes the fetch unavailable", async () => {
    const f = await fixture();
    try {
      const original = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-before-delete",
          event: {
            type: "message",
            channel: "C1",
            user: "U1",
            ts: "1.1",
            text: "@unc implement original",
          },
        },
      });
      const deletion = normalizeSlackEvent({
        integration: f.integration,
        payload: {
          event_id: "E-known-delete",
          event: {
            type: "message",
            subtype: "message_deleted",
            channel: "C1",
            deleted_ts: "1.1",
            event_ts: "2.1",
            previous_message: { ts: "1.1", user: "U1" },
          },
        },
      });
      if (!original || !deletion) throw new Error("expected normalized revisions");
      await f.db
        .insert(integrationInbox)
        .values(inboxRowFromOccurrence(deletion, { kind: "slack_installation", frozen: {} }));
      const projection = await createSlackOccurrenceEnricher(() =>
        createFakeSlackClient({ replies: { "C1:1.1": [] } }),
      )(f.db, {
        inbox: inboxRowFromOccurrence(original, { kind: "slack_installation", frozen: {} }),
        signal: new AbortController().signal,
      });
      expect(projection.envelope.text).toBe("@unc implement original");
      expect(projection.attachments).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("admits edits, deletes, and private DM mentions without dispatching to a legacy callback", async () => {
    const f = await fixture();
    try {
      const events: JsonObject[] = [
        {
          type: "message",
          channel: "D1",
          channel_type: "im",
          user: "U1",
          ts: "1.1",
          text: "@unc implement",
        },
        {
          type: "message",
          subtype: "message_changed",
          channel: "D1",
          channel_type: "im",
          event_ts: "2.1",
          message: { ts: "1.1", user: "U1", text: "corrected" },
        },
        {
          type: "message",
          subtype: "message_deleted",
          channel: "D1",
          channel_type: "im",
          event_ts: "3.1",
          deleted_ts: "1.1",
          previous_message: { ts: "1.1", user: "U1" },
        },
      ];
      for (const [index, event] of events.entries()) {
        const body = JSON.stringify({
          type: "event_callback",
          api_app_id: "A1",
          event_id: `E-private-${String(index)}`,
          team_id: "T1",
          event,
        });
        const scheduled = captureAfter();
        const response = await handleSlackEventsRequest(request(body), f.integration.id, {
          db: f.db,
          after: scheduled.after,
          nowSeconds: NOW,
        });
        expect(response.status).toBe(200);
        const rows = await f.db.select().from(integrationInbox);
        expect(rows).toHaveLength(index + 1);
        await scheduled.run();
      }
      const rows = await f.db.select().from(integrationInbox);
      expect(rows.map((row) => row.eventType)).toEqual([
        "slack.dm_message",
        "slack.message_edited",
        "slack.message_deleted",
      ]);
      expect(rows[2]?.isDelete).toBe(true);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("returns non-2xx on durable admission failure so Slack can retry", async () => {
    const f = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fail = vi
      .spyOn(f.db, "transaction")
      .mockRejectedValueOnce(new Error("secret provider failure"));
    try {
      const body = JSON.stringify({
        type: "event_callback",
        api_app_id: "A1",
        event_id: "E-db-failure",
        team_id: "T1",
        event: { type: "message", channel: "C1", ts: "1.1", user: "U1", text: "@unc implement" },
      });
      const scheduled = captureAfter();
      const response = await handleSlackEventsRequest(request(body), f.integration.id, {
        db: f.db,
        after: scheduled.after,
        nowSeconds: NOW,
      });
      expect(response.status).toBe(500);
      expect(scheduled.count()).toBe(0);
      expect(warn.mock.calls.flat().join(" ")).not.toContain("secret provider failure");
    } finally {
      fail.mockRestore();
      warn.mockRestore();
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Slack signed capability ingress", () => {
  async function pressFixture() {
    const f = await fixture("UBOT");
    const client = createFakeSlackClient({
      users: { U1: { id: "U1", team_id: "T1" }, U2: { id: "U2", team_id: "T1" } },
      authTest: { user_id: "UBOT" },
      members: { C1: ["UBOT", "U1", "U2"] },
    });
    registerSlackRoutingProvider();
    setSlackRoutingClientFactory(() => client);
    await seedExternalIdentity(f.db, f.scaffold, { externalUserId: "U1" });
    const scheduled = captureSlackAfter();
    const receive = (payload: JsonObject, budgetMs = 10_000) =>
      handleSlackInteractivityRequest(
        signedSlackInteractivityRequest(payload, { timestamp: NOW, signingSecret: SECRET }),
        f.integration.id,
        {
          db: f.db,
          after: scheduled.after,
          nowSeconds: NOW,
          pressClientFactory: () => client,
          pressBudgetMs: budgetMs,
        },
      );
    const target = (kind: string, extra: { exp?: number; targetId?: string } = {}) =>
      slackCapabilityValue({
        kind,
        targetId: extra.targetId ?? "target",
        taskId: f.scaffold.taskId,
        generation: 1,
        exp: extra.exp ?? Math.floor(Date.now() / 1000) + 3600,
      });
    const payload = (token: string, trigger = ulid(), user = "U1"): JsonObject => ({
      type: "block_actions",
      api_app_id: "A1",
      team: { id: "T1" },
      user: { id: user },
      channel: { id: "C1" },
      trigger_id: trigger,
      response_url: "https://hooks.slack.com/actions/T1/1/secret",
      actions: [{ action_id: "unc_capability:fixture", value: token, action_ts: trigger }],
    });
    return {
      ...f,
      client,
      scheduled,
      receive,
      target,
      payload,
      async dispose() {
        setSlackRoutingClientFactory();
        await destroyTestDatabase(f.pglite);
      },
    };
  }

  it("silently acknowledges known URL navigation while refusing unknown controls", async () => {
    const f = await pressFixture();
    try {
      const navigation = {
        ...f.payload(""),
        actions: [{ action_id: "unc_breakout_link", url: "https://unc.test/task/1" }],
      };
      const response = await f.receive(navigation);
      expect(response.status).toBe(200);
      await f.scheduled.run();
      expect(f.client.calls).toEqual([]);
      expect(await f.db.select().from(integrationInbox)).toEqual([]);

      await f.receive({
        ...navigation,
        actions: [{ action_id: "unknown_decision", url: "https://unc.test/task/1" }],
      });
      expect(JSON.stringify(f.client.callsTo("response_url"))).toContain("no longer available");
    } finally {
      await f.dispose();
    }
  });

  it("executes through the durable dispatcher once and persists no transient UI secrets", async () => {
    const f = await pressFixture();
    try {
      const kind = `core-press-${ulid()}`;
      const order: string[] = [];
      const execute = vi.fn<CapabilityHandler["execute"]>(async (tx, input) => {
        expect(input.actor.uncUserId).toBe(f.scaffold.userId);
        expect(input.occurrence.envelope.actor).toEqual(input.actor);
        expect(input.inbox.actor).toEqual(input.actor);
        order.push("execute");
        await tx
          .update(accountIntegrations)
          .set({ displayName: "Applied once" })
          .where(eq(accountIntegrations.id, f.integration.id));
        return { applied: "once" };
      });
      registerCapabilityHandler(kind, {
        prepare: async (_tx, context) => {
          expect(context.actor.uncUserId).toBe(f.scaffold.userId);
          order.push("prepare");
          return {
            prelock: async () => {
              order.push("prelock");
            },
          };
        },
        authorize: async (_tx, context) => {
          expect(context.actor.uncUserId).toBe(f.scaffold.userId);
          order.push("authorize");
          return { ok: true };
        },
        execute,
      });
      const payload = f.payload(f.target(kind), "fresh-sensitive-trigger");
      const response = await f.receive(payload);
      expect([response.status, await response.text()]).toEqual([200, ""]);
      await f.scheduled.run();
      expect(order).toEqual(["prepare", "prelock", "authorize", "execute"]);
      await f.receive(payload); // exact occurrence replay
      await f.receive(f.payload(f.target(kind))); // distinct occurrence, same action
      await f.scheduled.run();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(f.client.calls.some((call) => call.method === "conversations.replies")).toBe(false);
      const inbox = await f.db.select().from(integrationInbox);
      const serialized = JSON.stringify(inbox);
      expect(serialized).not.toContain("fresh-sensitive-trigger");
      expect(serialized).not.toContain("hooks.slack.com");
      expect(inbox).toHaveLength(2);
      expect(
        (await f.db.select().from(integrationReceipts)).filter((row) => row.actionKey),
      ).toHaveLength(1);
      expect(order.slice(4)).toEqual([
        "prepare",
        "prelock",
        "authorize",
        "prepare",
        "prelock",
        "authorize",
      ]);
    } finally {
      await f.dispose();
    }
  });

  it("scopes owner actions to the effective unc user and rechecks remaps and membership on both replay paths", async () => {
    const f = await pressFixture();
    try {
      const other = await scaffoldTask(f.db, { withWorker: false });
      await f.db.insert(members).values({
        id: ulid(),
        organizationId: f.scaffold.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      await seedExternalIdentity(f.db, f.scaffold, { externalUserId: "U2", userId: other.userId });
      const kind = `core-owner-${ulid()}`;
      const execute = vi.fn<CapabilityHandler["execute"]>(async (_tx, input) => ({
        owner: input.actor.uncUserId ?? "missing",
      }));
      registerCapabilityHandler(kind, {
        actorScoped: true,
        authorize: async () => ({ ok: true }),
        execute,
      });
      const token = f.target(kind);
      const original = f.payload(token);
      await f.receive(original);
      await f.receive(f.payload(token, ulid(), "U2"));
      await f.receive(f.payload(token));
      expect(execute).toHaveBeenCalledTimes(2);
      expect(
        (await f.db.select().from(integrationReceipts)).filter((row) => row.actionKey),
      ).toHaveLength(2);
      const remapped = await scaffoldTask(f.db, { withWorker: false });
      await f.db.insert(members).values({
        id: ulid(),
        organizationId: f.scaffold.accountId,
        userId: remapped.userId,
        role: "member",
        createdAt: new Date(),
      });
      await f.db
        .update(externalIdentities)
        .set({ userId: remapped.userId })
        .where(eq(externalIdentities.externalUserId, "U1"));
      await f.receive(original); // stored attribution is not authority after remapping
      expect(
        JSON.stringify(f.client.calls.filter((call) => call.method === "response_url").at(-1)),
      ).toContain("no longer available");
      const retained = await f.db.select().from(integrationReceipts);
      expect(
        retained.some(
          (row) => isJsonObject(row.actionResult) && row.actionResult.owner === f.scaffold.userId,
        ),
      ).toBe(true); // retained winner stays unchanged
      await f.db.delete(members).where(eq(members.userId, other.userId));
      await f.db.delete(members).where(eq(members.userId, remapped.userId));
      await f.receive(f.payload(token, ulid(), "U2"));
      await f.receive(f.payload(token, ulid(), "U1"));
      await f.scheduled.run();
      expect(execute).toHaveBeenCalledTimes(2);
      const responses = f.client.calls.filter((call) => call.method === "response_url");
      expect(JSON.stringify(responses)).toContain("no longer available");
    } finally {
      await f.dispose();
    }
  });

  it("does not execute unauthorized, tampered, expired or stale controls", async () => {
    const f = await pressFixture();
    try {
      const kind = `core-refuse-${ulid()}`;
      const execute = vi.fn<CapabilityHandler["execute"]>(async () => ({ applied: true }));
      registerCapabilityHandler(kind, {
        authorize: async () => ({ refused: "stale_generation" }),
        execute,
      });
      await f.receive(f.payload(f.target(kind)));
      await f.receive(f.payload(f.target(kind, { exp: 1 })));
      const { parseSlackCapabilityValue } =
        await import("@/server/integrations/slack/press-normalize");
      const parsed = parseSlackCapabilityValue(f.target(kind));
      const tampered = `unc.press.v1.${Buffer.from(JSON.stringify({ ...parsed, signature: "bad" })).toString("base64url")}`;
      await f.receive(f.payload(tampered));
      await f.db.delete(externalIdentities);
      await f.receive(f.payload(f.target(kind)));
      await f.scheduled.run();
      expect(execute).not.toHaveBeenCalled();
      expect(
        (await f.db.select().from(integrationReceipts)).every(
          (receipt) => receipt.actionKey === null,
        ),
      ).toBe(true);
    } finally {
      await f.dispose();
    }
  });

  it("re-presents a committed opener with a fresh trigger after expiry and uses an independent submission capability", async () => {
    const f = await pressFixture();
    try {
      const opener = `core-opener-${ulid()}`;
      const submit = `core-submit-${ulid()}`;
      const execute = vi.fn<CapabilityHandler["execute"]>(async () => ({
        ui: "modal",
        view: {
          type: "modal",
          callback_id: "core-submit",
          title: { type: "plain_text", text: "Answer" },
          private_metadata: slackCapabilityMetadata(f.target(submit)),
          blocks: [],
        },
      }));
      const submission = vi.fn<CapabilityHandler["execute"]>(async (_tx, input) => ({
        state: input.occurrence.payload,
      }));
      registerCapabilityHandler(opener, {
        opensModal: true,
        authorize: async () => ({ ok: true }),
        execute,
      });
      registerCapabilityHandler(submit, {
        authorize: async () => ({ ok: true }),
        execute: submission,
      });
      const firstOpen = vi
        .spyOn(f.client, "viewsOpen")
        .mockRejectedValueOnce(new Error("expired_trigger_id"));
      await f.receive(f.payload(f.target(opener), "expired-trigger"));
      await f.receive(f.payload(f.target(opener), "fresh-trigger"));
      expect(execute).toHaveBeenCalledTimes(1);
      expect(firstOpen).toHaveBeenCalledTimes(2);
      expect(firstOpen.mock.calls[1]?.[0].trigger_id).toBe("fresh-trigger");
      const view = firstOpen.mock.calls[1]?.[0].view;
      await f.receive({
        type: "view_submission",
        api_app_id: "A1",
        team: { id: "T1" },
        user: { id: "U1" },
        view: {
          id: "V1",
          hash: "h1",
          callback_id: "core-submit",
          private_metadata: view?.private_metadata ?? "",
          state: { values: { answer: { text: "yes" } } },
        },
      });
      await f.scheduled.run();
      expect(submission).toHaveBeenCalledTimes(1);
      expect(
        (await f.db.select().from(integrationReceipts)).filter((receipt) => receipt.actionKey),
      ).toHaveLength(2);
      expect(JSON.stringify(await f.db.select().from(integrationInbox))).not.toContain(
        "hooks.slack.com",
      );
    } finally {
      await f.dispose();
    }
  });

  it("keeps durable work alive on inline timeout without opening a modal late", async () => {
    const f = await pressFixture();
    const gate = Promise.withResolvers<undefined>();
    try {
      const kind = `core-delayed-${ulid()}`;
      const execute = vi.fn<CapabilityHandler["execute"]>(async () => {
        await gate.promise;
        return { ui: "modal", view: { type: "modal", blocks: [] } };
      });
      registerCapabilityHandler(kind, {
        opensModal: true,
        authorize: async () => ({ ok: true }),
        execute,
      });
      expect((await f.receive(f.payload(f.target(kind)), 1)).status).toBe(200);
      expect(f.client.calls.some((call) => call.method === "views.open")).toBe(false);
      gate.resolve(undefined);
      await f.scheduled.run();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(f.client.calls.some((call) => call.method === "views.open")).toBe(false);
      await f.receive(f.payload(f.target(kind)));
      await f.scheduled.run();
      expect(f.client.calls.some((call) => call.method === "views.open")).toBe(true);
    } finally {
      gate.resolve(undefined);
      await f.dispose();
    }
  });

  it("dispatches entity details only through the feature registry, never the legacy processor", async () => {
    const f = await pressFixture();
    try {
      const type = `core-entity-${ulid()}`;
      const handler = vi.fn(async () => undefined);
      registerSlackEntityDetailsHandler(type, handler);
      const event = {
        type: "entity_details_requested",
        user: "U1",
        trigger_id: "transient-entity-trigger",
        external_ref: { id: "result", type },
      };
      const response = await handleSlackEventsRequest(
        request(
          JSON.stringify({
            type: "event_callback",
            api_app_id: "A1",
            team_id: "T1",
            event_id: ulid(),
            event,
          }),
        ),
        f.integration.id,
        { db: f.db, after: f.scheduled.after, nowSeconds: NOW },
      );
      expect(response.status).toBe(200);
      expect(handler).not.toHaveBeenCalled();
      await f.scheduled.run();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await f.db.select().from(integrationInbox)).toEqual([]);
    } finally {
      await f.dispose();
    }
  });
});
