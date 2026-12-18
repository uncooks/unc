import {
  withSlackExternalClient,
  slackExternalCall,
} from "@/server/integrations/slack/external-work";
import { clearExternalFailureCauses, createExternalAttemptCache } from "@/server/external-failure";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { instrumentPgliteStatements } from "../helpers/db";
import { writeProviderCheckpoint } from "@/server/integrations/outbound/checkpoints";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackAccountIntegration } from "../helpers/slack";
import { createFakeSlackClient, type FakeSlackOptions } from "../helpers/fake-slack";
import type { IdentityHoldOrigin } from "@/server/integrations/routing/identity-holds";
import {
  externalIdentities,
  integrationInbox,
  integrationOutbox,
  taskChannels,
} from "@/server/db/schema";
import { clearSlackUserCache } from "@/server/integrations/slack/directory-cache";
import { SLACK_MENTION_VERIFY_MAX } from "@/server/integrations/slack/mention-audience";
import { isJsonObject, jsonStringField, type JsonValue } from "@/lib/json-value";
import type { OutboxOpPayload } from "@/server/db/json-types";
import type {
  OutboundDestinationInput,
  OutboxHandlerContext,
} from "@/server/integrations/routing/registry";
import {
  classifySlackWriteFailure,
  createSlackOutbound,
} from "@/server/integrations/slack/outbox-handlers";
import {
  slackRoutingClientFactory,
  withSlackRoutingClientFactory,
} from "@/server/integrations/slack/routing-provider";
import {
  reconcileSlackMessage,
  slackOutboxReceipt,
} from "@/server/integrations/slack/outbox-reconcile";
import { uploadSlackOutboxFile } from "@/server/integrations/slack/outbox-upload";
import { renderSlackOutboxText } from "@/server/integrations/slack/outbox-render";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSlackClient,
  defaultAccountSlackClientFactory,
  createSlackAuthTestClient,
  createEnvGatedSlackClient,
  createSlackTeardownRevokeClient,
  inspectEnvGatedSlackFake,
  resetEnvGatedSlackFake,
  registerEnvGatedSlackFakeBinding,
  setEnvGatedSlackFakeThread,
  SlackApiError,
  type SlackAttemptOptions,
  type SlackClient,
  type SlackWorkspaceRow,
} from "@/server/integrations/slack/client";
import { SLACK_MESSAGE_METADATA_MAX_BYTES } from "@/server/integrations/slack/block-text";

function json(body: object, status = 200, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function requestBody(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

describe("Slack outbound client retry boundary", () => {
  it("admits inherited idempotent Slack reads but refuses mutations before physical I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackAccountIntegration(db, f);
      await db.transaction(async (tx) => {
        for (const operation of [
          "readDocument",
          "auth.test",
          "users.list",
          "usergroups.list",
          "files.info",
          "download",
          "canvases.sections.lookup",
        ]) {
          const run = vi.fn(() => Promise.resolve("read value"));
          const kind = ["auth.test", "users.list", "usergroups.list"].includes(operation)
            ? "slack_housekeeping"
            : "slack_canvas_sync";
          expect(await slackExternalCall(tx, integration, kind, operation, run)).toBe("read value");
          expect(run).toHaveBeenCalledOnce();
        }
        for (const operation of [
          "auth.revoke",
          "canvases.create",
          "canvases.delete",
          "canvases.edit",
          "canvases.access.set",
          "canvases.access.delete",
          "future.mutation",
        ]) {
          const run = vi.fn(() => Promise.resolve("mutated"));
          await expect(
            slackExternalCall(tx, integration, "slack_canvas_sync", operation, run),
          ).rejects.toThrow("root database handle");
          expect(run).not.toHaveBeenCalled();
        }
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "real wire nested Slack wrappers reuse one healthy admission (tombstone=%s)",
    async (tombstone) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldTask(db, { withWorker: false });
        const integration = await seedSlackAccountIntegration(db, f);
        if (tombstone) {
          await expect(
            slackExternalCall(db, integration, "slack_housekeeping", "auth.test", () =>
              Promise.reject(new SlackApiError("auth.test", "network_error")),
            ),
          ).rejects.toThrow();
          await clearExternalFailureCauses(
            db,
            { accountId: f.accountId, credentialKey: `slack:${integration.id}` },
            "user_retry",
          );
        }
        const fetchImpl = vi.fn(() =>
          Promise.resolve(json({ ok: true, user_id: "UBOT", team_id: "T1" })),
        );
        const owner = {
          workKind: "account_integrations",
          workId: integration.id,
          leaseToken: "wire-lease",
          cache: createExternalAttemptCache(),
        };
        const wire = createSlackClient({ token: "synthetic", fetchImpl, maxRetries: 0 });
        const nested = withSlackExternalClient(
          db,
          integration,
          "slack_housekeeping",
          withSlackExternalClient(db, integration, "slack_housekeeping", wire, owner),
          owner,
        );
        const counter = createSqlStatementCounter();
        const restore = instrumentPgliteStatements(pglite, counter);
        try {
          await counter.run(
            {
              key: JSON.stringify([
                f.accountId,
                "slack",
                `integration:${integration.id}`,
                "slack_housekeeping:auth.test",
                `slack:${integration.id}`,
              ]),
              lease: `wire-lease:${integration.accessRevision}`,
            },
            () => nested.authTest(),
          );
          expect(fetchImpl).toHaveBeenCalledTimes(1);
          expect(counter.counts()).toMatchObject({
            statements: 1,
            reads: 1,
            writes: 0,
            locks: 0,
            transactions: 0,
            savepoints: 0,
          });
        } finally {
          restore();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  afterEach(() => vi.unstubAllEnvs());

  it("preserves a definite physical-gate refusal without a network error or HTTP call", async () => {
    const { CanvasAccessCleanupPending } =
      await import("@/server/integrations/slack/canvas-content-barrier");
    const refused = new CanvasAccessCleanupPending();
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: true })));
    const client = createSlackClient({ token: "synthetic-token", fetchImpl, maxRetries: 3 });
    const attempt = {
      dispatch: <T>(_send: () => Promise<T>): Promise<T> => Promise.reject(refused),
    };
    await expect(
      client.canvasesEdit(
        { canvas_id: "F1", changes: [{ operation: "delete", section_id: "S1" }] },
        attempt,
      ),
    ).rejects.toBe(refused);
    await expect(
      client.canvasesCreate(
        { title: "Refused", document_content: { type: "markdown", markdown: "Unsent" } },
        attempt,
      ),
    ).rejects.toBe(refused);
    await expect(client.canvasesDownloadHtml({ canvas_id: "F1" }, attempt)).rejects.toBe(refused);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["pglite", "postgres"])(
    "fakes auth checks only with both the e2e (E2E_DB=%s) and Slack fake gates",
    async (db) => {
      vi.stubEnv("UNC_SLACK_FAKE", "1");
      vi.stubEnv("E2E_DB", db);
      const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: true })));
      const client = createSlackAuthTestClient(
        { token: "synthetic-token", fetchImpl },
        { externalWorkspaceId: "T_KMS", botUserId: "U_KMS" },
      );
      await expect(client.authTest()).resolves.toMatchObject({
        user_id: "U_KMS",
        team_id: "T_KMS",
        team: "Workspace T_KMS",
      });
      await expect(
        client.authTest({ beforeAttempt: () => Promise.reject(new Error("lease lost")) }),
      ).rejects.toThrow("lease lost");
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["0", "pglite"],
    ["1", "vitest"],
    ["1", ""],
    ["0", "postgres"],
  ])("uses the real auth transport when UNC_SLACK_FAKE=%s and E2E_DB=%s", async (fake, db) => {
    vi.stubEnv("UNC_SLACK_FAKE", fake);
    vi.stubEnv("E2E_DB", db);
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ ok: true, user_id: "U_REMOTE", team_id: "T_REMOTE" })),
    );
    const client = createSlackAuthTestClient(
      { token: "synthetic-token", fetchImpl, maxRetries: 0 },
      { externalWorkspaceId: "T_EXPECTED", botUserId: "U_EXPECTED" },
    );
    await expect(client.authTest()).resolves.toMatchObject({
      user_id: "U_REMOTE",
      team_id: "T_REMOTE",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("applies admission fencing to env-gated fake requests and teardown revocation", async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    const integration: SlackWorkspaceRow = {
      id: "hook-fake",
      accountId: "account",
      provider: "slack",
      externalWorkspaceId: "T1",
      externalWorkspaceName: null,
      botToken: "secret",
      signingSecret: "secret",
      botUserId: "U1",
      appId: null,
      selfServeClaimEnabled: false,
      lifecycleRevision: 0,
      disabledAt: null,
      disabledReason: null,
    };
    resetEnvGatedSlackFake(integration.id);
    const client = createEnvGatedSlackClient(integration);
    const attempt = { beforeAttempt: () => Promise.reject(new Error("lease lost")) };
    await expect(client.usersList({}, attempt)).rejects.toThrow("lease lost");
    await expect(client.chatPostMessage({ channel: "C1", text: "hello" }, attempt)).rejects.toThrow(
      "lease lost",
    );
    await expect(
      createSlackTeardownRevokeClient(integration).authRevoke({}, attempt),
    ).rejects.toThrow("lease lost");
    expect(inspectEnvGatedSlackFake(integration.id).total.usersList).toBe(0);
    expect(inspectEnvGatedSlackFake(integration.id).postedMessages).toBe(0);
    expect(inspectEnvGatedSlackFake(integration.id).total.authRevoke).toBe(0);
    await client.usersList({}, { beforeAttempt: () => Promise.resolve() });
    expect(inspectEnvGatedSlackFake(integration.id).total.usersList).toBe(1);
    const denied = {
      dispatch: <T>(_send: () => Promise<T>): Promise<T> =>
        Promise.reject(new Error("physical refusal")),
    };
    await expect(
      client.canvasesCreate(
        { title: "Never created", document_content: { type: "markdown", markdown: "body" } },
        denied,
      ),
    ).rejects.toThrow("physical refusal");
    expect(inspectEnvGatedSlackFake(integration.id).total.canvasesCreate).toBe(0);
    const sent = vi.fn();
    const dispatch = <T>(send: () => Promise<T>): Promise<T> => {
      sent();
      return send();
    };
    const { canvasId } = await client.canvasesCreate(
      { title: "Created", document_content: { type: "markdown", markdown: "body" } },
      { dispatch },
    );
    await client.canvasesAccessSet(
      { canvas_id: canvasId, channel_ids: ["C1"], access_level: "write" },
      { dispatch },
    );
    expect(sent).toHaveBeenCalledTimes(2);
    expect(inspectEnvGatedSlackFake(integration.id).total.canvasesCreate).toBe(1);
    expect(inspectEnvGatedSlackFake(integration.id).total.canvasesAccessSet).toBe(1);
  });
  it("shares replies transcripts and resets across binding and installation clients", async () => {
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    vi.stubEnv("E2E_DB", "pglite");
    const installationId = randomUUID();
    const bindingId = randomUUID();
    const workspace: SlackWorkspaceRow = {
      id: installationId,
      accountId: randomUUID(),
      provider: "slack",
      externalWorkspaceId: "T_SHARED",
      externalWorkspaceName: null,
      botToken: "test",
      signingSecret: "test",
      botUserId: "U_BOT",
      appId: null,
      selfServeClaimEnabled: false,
      lifecycleRevision: 0,
      disabledAt: null,
      disabledReason: null,
    };
    registerEnvGatedSlackFakeBinding(bindingId, installationId);
    resetEnvGatedSlackFake(bindingId);
    setEnvGatedSlackFakeThread(bindingId, {
      channelId: "C_SHARED",
      rootTs: "1.0",
      messages: [{ ts: "1.0", user: "U_HUMAN", text: "Shared transcript" }],
    });
    for (const identity of [bindingId, installationId]) {
      const client = createEnvGatedSlackClient(workspace, identity);
      expect(
        await client.conversationsRepliesMessage({
          channel: "C_SHARED",
          ts: "1.0",
          messageTs: "1.0",
          maxPages: 1,
        }),
      ).toMatchObject({ text: "Shared transcript" });
    }
    expect(inspectEnvGatedSlackFake(bindingId)).toEqual(inspectEnvGatedSlackFake(installationId));
    resetEnvGatedSlackFake(installationId);
    const client = createEnvGatedSlackClient(workspace, bindingId);
    expect(
      await client.conversationsRepliesMessage({
        channel: "C_SHARED",
        ts: "1.0",
        messageTs: "1.0",
        maxPages: 1,
      }),
    ).toBeNull();
  });
  it("fences a roster retry after Retry-After crosses lease expiry", async () => {
    let live = true;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "60" })),
    );
    const fence = vi.fn(() => (live ? Promise.resolve() : Promise.reject(new Error("lease lost"))));
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      maxRetries: 1,
      sleep: (ms) => {
        expect(ms).toBe(60_000);
        live = false;
        return Promise.resolve();
      },
    });
    await expect(client.usersList({}, { beforeAttempt: fence })).rejects.toThrow("lease lost");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fence).toHaveBeenCalledTimes(2);
  });

  it("rejects initial admission without making a request and does not serialize the hook", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      expect(requestBody(init)).not.toContain("beforeAttempt");
      return Promise.resolve(json({ ok: true }));
    });
    const client = createSlackClient({ token: "secret", fetchImpl });
    await expect(
      client.assistantThreadsSetStatus(
        { channel_id: "D1", thread_ts: "1.2", status: "Working" },
        { beforeAttempt: () => Promise.reject(new Error("lease lost")) },
      ),
    ).rejects.toThrow("lease lost");
    expect(fetchImpl).not.toHaveBeenCalled();
    await client.assistantThreadsSetStatus(
      { channel_id: "D1", thread_ts: "1.2", status: "Working" },
      { beforeAttempt: () => Promise.resolve() },
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rechecks admission before a canvas download follows an allowed redirect", async () => {
    let attempts = 0;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        fetchImpl.mock.calls.length === 1
          ? json({
              ok: true,
              file: { title: "Canvas", url_private_download: "https://files.slack.com/first" },
            })
          : new Response(null, {
              status: 302,
              headers: { location: "https://files.slack.com/second" },
            }),
      ),
    );
    const client = createSlackClient({ token: "secret", fetchImpl });
    await expect(
      client.canvasesDownloadHtml(
        { canvas_id: "F1" },
        {
          beforeAttempt: () =>
            ++attempts < 3 ? Promise.resolve() : Promise.reject(new Error("lease lost")),
        },
      ),
    ).rejects.toThrow("lease lost");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("maps an untrusted provider error field to a closed code", async () => {
    const client = createSlackClient({
      token: "secret",
      fetchImpl: () =>
        Promise.resolve(json({ ok: false, error: "secret routing detail from provider" })),
      maxRetries: 0,
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(client.authTest()).rejects.toMatchObject({
        method: "auth.test",
        code: "provider_rejected",
        message: "slack auth.test: provider_rejected",
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("bounds and redacts outbox diagnostics before throwing the stable code", async () => {
    const token = "sentinel-bot-credential";
    const capability = Buffer.alloc(32, 42).toString("base64url");
    const outbox = { opId: "outbox-id", op: "identity_prompt" } as const;
    const prefix = "too long: ".repeat(48);
    const credentialAtBoundary = `${prefix}${capability}`;
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          ok: false,
          error: `invalid_arguments ${token} /claim/${capability}`,
          response_metadata: {
            messages: [
              { ignored: "not a diagnostic string" },
              `[ERROR] Bearer ${token}; signing_secret="echoed-secret"`,
              credentialAtBoundary,
              "x".repeat(800),
              ...Array.from({ length: 10 }, (_, index) => `detail ${String(index)}`),
            ],
            ignored: "not a diagnostic field",
          },
        }),
      ),
    );
    const client = createSlackClient({ token, outbox, fetchImpl, maxRetries: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const request = client.chatPostMessage({ channel: "C1", text: "hello" });
      await expect(request).rejects.toMatchObject({
        code: "provider_rejected",
        message: "slack chat.postMessage: provider_rejected",
        status: 200,
      });
      await expect(request).rejects.not.toHaveProperty("rawError");
      await expect(request).rejects.not.toHaveProperty("messages");
      expect(warn.mock.calls).toEqual([
        [
          "[slack-outbox] provider rejected",
          {
            ...outbox,
            method: "chat.postMessage",
            rawError: "invalid_arguments [redacted] /claim/[redacted]",
            messages: [
              "[ERROR] Bearer [redacted]; signing_secret=[REDACTED]",
              `${prefix}[redacted]`,
              `${"x".repeat(499)}…`,
              ...Array.from({ length: 7 }, (_, index) => `detail ${String(index)}`),
            ],
          },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("logs stable rejections even without string diagnostics, but not successful replies", async () => {
    const outbox = { opId: "outbox-id", op: "update" } as const;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: false, error: "message_not_found" }))
      .mockResolvedValueOnce(
        json({
          ok: false,
          error: { unexpected: "not a string" },
          response_metadata: { messages: "not an array" },
        }),
      )
      .mockResolvedValueOnce(
        json({ ok: true, ts: "1.2", response_metadata: { messages: ["info"] } }),
      );
    const client = createSlackClient({ token: "secret", outbox, fetchImpl, maxRetries: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const payload = { channel: "C1", ts: "1.2", text: "hello" };
      await expect(client.chatUpdate(payload)).rejects.toMatchObject({ code: "message_not_found" });
      await expect(client.chatUpdate(payload)).rejects.toMatchObject({ code: "provider_rejected" });
      await expect(client.chatUpdate(payload)).resolves.toBeDefined();
      expect(warn.mock.calls).toEqual([
        [
          "[slack-outbox] provider rejected",
          { ...outbox, method: "chat.update", rawError: "message_not_found" },
        ],
        ["[slack-outbox] provider rejected", { ...outbox, method: "chat.update", rawError: null }],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not log idempotent reaction codes as rejections, but logs other reaction errors", async () => {
    const outbox = { opId: "outbox-id", op: "status" } as const;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: false, error: "already_reacted" }))
      .mockResolvedValueOnce(json({ ok: false, error: "no_reaction" }))
      .mockResolvedValueOnce(json({ ok: false, error: "not_reacted" }))
      .mockResolvedValueOnce(json({ ok: false, error: "invalid_name" }));
    const client = createSlackClient({ token: "secret", outbox, fetchImpl, maxRetries: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const reaction = { channel: "C1", timestamp: "1.2", name: "eyes" };
      await expect(client.reactionsAdd(reaction)).resolves.toBeUndefined();
      await expect(client.reactionsRemove(reaction)).resolves.toBeUndefined();
      await expect(client.reactionsRemove(reaction)).resolves.toBeUndefined();
      await expect(client.reactionsRemove(reaction)).rejects.toMatchObject({
        code: "invalid_name",
      });
      expect(warn.mock.calls).toEqual([
        [
          "[slack-outbox] provider rejected",
          { ...outbox, method: "reactions.remove", rawError: "invalid_name" },
        ],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("serializes every conversations.replies paging control, including oldest zero", async () => {
    let encoded = "";
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      encoded = requestBody(init);
      return Promise.resolve(
        json({ ok: true, messages: [], response_metadata: { next_cursor: "opaque-next" } }),
      );
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(
      client.conversationsReplies({
        channel: "C1",
        ts: "10.20",
        cursor: "opaque-current",
        limit: 37,
        include_all_metadata: true,
        oldest: "0",
      }),
    ).resolves.toEqual({ messages: [], nextCursor: "opaque-next" });

    expect(Object.fromEntries(new URLSearchParams(encoded))).toEqual({
      channel: "C1",
      ts: "10.20",
      limit: "37",
      cursor: "opaque-current",
      include_all_metadata: "true",
      oldest: "0",
    });
  });

  it("retries a definitive 429 and never sends link_names", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(typeof init?.body === "string" ? init.body : "");
      return Promise.resolve(
        bodies.length === 1
          ? json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "0" })
          : json({ ok: true, ts: "1.2" }),
      );
    });
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
      maxRetries: 1,
    });
    await expect(
      client.chatPostMessage({ channel: "C1", text: "hello", maxRetries: 1 }),
    ).resolves.toMatchObject({ ts: "1.2" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const body = new URLSearchParams(bodies[1]);
    expect(body.has("link_names")).toBe(false);
  });

  it("fits an oversized card's description into Slack's metadata cap, sending the rest as given", async () => {
    const bodies: URLSearchParams[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(new URLSearchParams(requestBody(init)));
      return Promise.resolve(json({ ok: true, ts: "1.2" }));
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    const action = (index: number) => ({
      text: `Action ${String(index)}`,
      action_id: `unc_action_${String(index)}`,
      value: "v".repeat(300),
    });
    const entity = (description: string) => ({
      entity_type: "slack#/entities/task",
      url: "https://unc.example/acme/p/tasks/42",
      external_ref: { id: "01CARD", type: "result_card" },
      entity_payload: {
        attributes: { title: { text: "#42 Ship the thing" } },
        fields: {
          status: { value: "Ready for review", tag_color: "blue" },
          description: { value: description, format: "markdown" },
        },
        actions: { primary_actions: [action(1), action(2)], overflow_actions: [action(3)] },
      },
    });
    const metadata = {
      event_type: "unc_outbox",
      event_payload: { marker: "m".repeat(40), projectionId: "p-1", generation: "3" },
    };
    const blocks = [{ type: "context", elements: [{ type: "mrkdwn", text: "Not shared" }] }];
    await client.chatPostMessage({
      channel: "C1",
      thread_ts: "1.1",
      text: "",
      blocks,
      entities: [entity("🙂".repeat(3000))],
      metadata,
      maxRetries: 0,
    });
    await client.chatUpdate({
      channel: "C1",
      ts: "1.2",
      text: "",
      blocks,
      entities: [entity("漢".repeat(5000))],
      metadata,
      maxRetries: 0,
    });
    for (const body of bodies) {
      const sent = body.get("metadata") ?? "";
      expect(Buffer.byteLength(sent)).toBeLessThanOrEqual(SLACK_MESSAGE_METADATA_MAX_BYTES);
      const parsed = JSON.parse(sent) as {
        event_type: string;
        event_payload: JsonValue;
        entities: ReturnType<typeof entity>[];
      };
      expect(parsed.event_type).toBe(metadata.event_type);
      expect(parsed.event_payload).toEqual(metadata.event_payload);
      const [card] = parsed.entities;
      const kept = card?.entity_payload.fields.description.value ?? "";
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.endsWith("…")).toBe(true);
      expect(card?.entity_payload.fields.status).toEqual(entity("").entity_payload.fields.status);
      expect(card?.entity_payload.attributes).toEqual(entity("").entity_payload.attributes);
      expect(card?.entity_payload.actions).toEqual(entity("").entity_payload.actions);
      expect(card?.external_ref).toEqual(entity("").external_ref);
      expect(body.get("text")).toBe("");
      expect(body.get("blocks")).toBe(JSON.stringify(blocks));
      expect(body.get("channel")).toBe("C1");
    }
    expect(bodies[0]?.get("thread_ts")).toBe("1.1");
    expect(bodies[1]?.get("ts")).toBe("1.2");

    await client.chatPostMessage({
      channel: "C1",
      text: "",
      entities: [entity("Short.")],
      metadata,
      maxRetries: 0,
    });
    expect(bodies[2]?.get("metadata")).toBe(
      JSON.stringify({ ...metadata, entities: [entity("Short.")] }),
    );
  });

  it("runs the ownership fence immediately before every post attempt", async () => {
    const order: string[] = [];
    const fetchImpl = vi.fn(() => {
      order.push("fetch");
      return Promise.resolve(
        fetchImpl.mock.calls.length === 1
          ? json({ ok: false, error: "ratelimited" }, 429, { "retry-after": "0" })
          : json({ ok: true, ts: "1.2" }),
      );
    });
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
      maxRetries: 1,
    });

    if (!client.chatPostMessageWithBeforeAttempt) throw new Error("attempt fence unavailable");
    await client.chatPostMessageWithBeforeAttempt({ channel: "C1", text: "hello" }, () => {
      order.push("fence");
      return Promise.resolve();
    });

    expect(order).toEqual(["fence", "fetch", "fence", "fetch"]);
  });

  it("form-encodes views.open modal JSON and never retries an ambiguous failure", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(requestBody(init));
      return Promise.resolve(json({}, 502));
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 3 });
    const view = {
      type: "modal",
      callback_id: "unc_ask_user",
      title: { type: "plain_text", text: "Question" },
      blocks: [],
    };
    await expect(client.viewsOpen({ trigger_id: "fixture-trigger", view })).rejects.toMatchObject({
      code: "http_502",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const params = new URLSearchParams(bodies[0]);
    expect(params.get("trigger_id")).toBe("fixture-trigger");
    expect(JSON.parse(params.get("view") ?? "null")).toEqual(view);
  });

  it("form-encodes views.publish, returns its hash, and refuses a missing hash", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(requestBody(init));
      return Promise.resolve(
        bodies.length === 1
          ? json({ ok: true, view: { hash: "next-hash" } })
          : json({ ok: true, view: {} }),
      );
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    const view = {
      type: "home",
      private_metadata: "unc-home:v1:digest",
      blocks: [{ type: "section", text: { type: "mrkdwn", text: "Home" } }],
    };

    await expect(
      client.viewsPublish({ user_id: "U1", view, hash: "current-hash" }),
    ).resolves.toEqual({ hash: "next-hash" });
    const params = new URLSearchParams(bodies[0]);
    expect(params.get("user_id")).toBe("U1");
    expect(params.get("hash")).toBe("current-hash");
    expect(JSON.parse(params.get("view") ?? "null")).toEqual(view);

    await expect(client.viewsPublish({ user_id: "U1", view })).rejects.toMatchObject({
      method: "views.publish",
      code: "malformed_response",
    });
    expect(new URLSearchParams(bodies[1]).has("hash")).toBe(false);
  });

  it.each([
    ["5xx", () => Promise.resolve(json({}, 500)), "http_500"],
    ["timeout", () => Promise.reject(new DOMException("timeout", "TimeoutError")), "timeout"],
  ])("does not retry ambiguous %s", async (_name, response, code) => {
    const fetchImpl = vi.fn(response);
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
      maxRetries: 3,
    });
    await expect(client.chatPostMessage({ channel: "C1", text: "hello" })).rejects.toMatchObject({
      code,
    } satisfies Partial<SlackApiError>);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("enables unfurls only when the server explicitly marks its link trusted", async () => {
    const bodies: string[] = [];
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(requestBody(init));
      return Promise.resolve(json({ ok: true, ts: "1.2" }));
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await client.chatPostMessage({ channel: "C1", text: "canvas http://attacker.example/x.png" });
    await client.chatPostMessage({ channel: "C1", text: "ordinary" });
    expect(new URLSearchParams(bodies[0]).get("unfurl_links")).toBe("false");
    expect(new URLSearchParams(bodies[0]).get("unfurl_media")).toBe("false");
    expect(new URLSearchParams(bodies[1]).get("unfurl_links")).toBe("false");
  });

  it("form-encodes canvas writes and never retries an ambiguous create", async () => {
    const bodies: string[] = [];
    const urls: string[] = [];
    const fetchImpl = vi.fn((url: string | URL | Request, init?: RequestInit) => {
      urls.push(requestUrl(url));
      bodies.push(requestBody(init));
      if (requestUrl(url).endsWith("canvases.create"))
        return Promise.resolve(json({ ok: true, canvas_id: "F1" }));
      if (requestUrl(url).endsWith("canvases.sections.lookup")) {
        return Promise.resolve(json({ ok: true, sections: [{ id: "S1" }, { nope: true }] }));
      }
      return Promise.resolve(json({ ok: true }));
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 3 });
    await expect(
      client.canvasesCreate({
        title: "Spec",
        document_content: { type: "markdown", markdown: "body" },
      }),
    ).resolves.toEqual({ canvasId: "F1" });
    await client.canvasesEdit({
      canvas_id: "F1",
      changes: [{ operation: "delete", section_id: "S1" }],
    });
    await expect(
      client.canvasesSectionsLookup({
        canvas_id: "F1",
        criteria: { section_types: ["table"] },
      }),
    ).resolves.toEqual({ sections: [{ id: "S1" }] });
    await client.canvasesAccessSet({ canvas_id: "F1", access_level: "read", channel_ids: ["C1"] });
    await client.canvasesAccessDelete({ canvas_id: "F1", channel_ids: ["C1"] });
    await client.canvasesAccessSet({ canvas_id: "F1", access_level: "read", user_ids: ["U1"] });
    await client.canvasesAccessDelete({ canvas_id: "F1", user_ids: ["U1"] });
    await client.canvasesDelete({ canvas_id: "F1" });
    expect(urls.some((url) => url.endsWith("canvases.delete"))).toBe(true);
    expect(JSON.parse(new URLSearchParams(bodies[0]).get("document_content") ?? "null")).toEqual({
      type: "markdown",
      markdown: "body",
    });
    expect(JSON.parse(new URLSearchParams(bodies[1]).get("changes") ?? "null")).toEqual([
      { operation: "delete", section_id: "S1" },
    ]);
    expect(new URLSearchParams(bodies[3]).get("channel_ids")).toBe('["C1"]');
    expect(new URLSearchParams(bodies[3]).has("user_ids")).toBe(false);
    expect(new URLSearchParams(bodies[5]).get("user_ids")).toBe('["U1"]');
    expect(new URLSearchParams(bodies[5]).has("channel_ids")).toBe(false);

    const failedFetch = vi.fn(() => Promise.resolve(json({}, 502)));
    const failed = createSlackClient({
      token: "secret",
      fetchImpl: failedFetch,
      sleep: () => Promise.resolve(),
      maxRetries: 3,
    });
    await expect(
      failed.canvasesCreate({
        title: "Spec",
        document_content: { type: "markdown", markdown: "body" },
      }),
    ).rejects.toMatchObject({ code: "http_502" });
    expect(failedFetch).toHaveBeenCalledTimes(1);
  });

  it("bounds canvas downloads and refuses a redirect outside Slack before forwarding auth", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn((url: string | URL | Request) => {
      calls.push(requestUrl(url));
      if (calls.length === 1) {
        return Promise.resolve(
          json({
            ok: true,
            file: { title: "Spec", url_private_download: "https://files.slack.com/files/F1" },
          }),
        );
      }
      return Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
      );
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(client.canvasesDownloadHtml({ canvas_id: "F1" })).rejects.toMatchObject({
      code: "unsafe_redirect",
    });
    expect(calls).toHaveLength(2);

    const largeFetch = vi.fn((url: string | URL | Request) =>
      requestUrl(url).includes("files.info")
        ? Promise.resolve(
            json({
              ok: true,
              file: { title: "Spec", url_private: "https://files.slack.com/files/F1" },
            }),
          )
        : Promise.resolve(new Response("12345", { status: 200 })),
    );
    const bounded = createSlackClient({ token: "secret", fetchImpl: largeFetch, maxRetries: 0 });
    await expect(
      bounded.canvasesDownloadHtml({ canvas_id: "F1", maxBytes: 4 }),
    ).rejects.toMatchObject({ code: "response_too_large" });
  });

  it("decodes the entity-escaped files.info title to the text the canvas heading shows", async () => {
    const fetchImpl = vi.fn((url: string | URL | Request) =>
      requestUrl(url).includes("files.info")
        ? Promise.resolve(
            json({
              ok: true,
              file: {
                id: "F1",
                title: "Gap analysis &amp; todo &lt;draft&gt;",
                url_private: "https://files.slack.com/files/F1",
              },
            }),
          )
        : Promise.resolve(new Response("<h1>Gap analysis &amp; todo &lt;draft&gt;</h1>")),
    );
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(client.canvasesDownloadHtml({ canvas_id: "F1" })).resolves.toMatchObject({
      title: "Gap analysis & todo <draft>",
    });
    await expect(client.filesInfoCanvas({ file: "F1" })).resolves.toMatchObject({
      title: "Gap analysis & todo <draft>",
    });
  });
});

describe("conversations.info", () => {
  it("ORs the three external-sharing flags into one answer", async () => {
    const cases: { flags: Record<string, boolean>; shared: boolean }[] = [
      { flags: {}, shared: false },
      { flags: { is_ext_shared: true }, shared: true },
      // Nobody external is in the room YET — and a Connect member gets channel
      // history when they arrive, so anything written now is written for them.
      { flags: { is_pending_ext_shared: true }, shared: true },
      // Same company, a Grid workspace this binding was never installed into.
      { flags: { is_org_shared: true }, shared: true },
    ];
    for (const { flags, shared } of cases) {
      const fetchImpl = vi.fn(() =>
        Promise.resolve(json({ ok: true, channel: { id: "C1", name: "general", ...flags } })),
      );
      const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
      await expect(client.conversationsInfo({ channel: "C1" })).resolves.toMatchObject({
        id: "C1",
        name: "general",
        externallyShared: shared,
      });
    }
  });

  it("reads absent flags as false rather than truthy-testing them", async () => {
    // Slack omits these on a plain internal channel. A `0`/`""` would be a
    // Slack that changed its wire format, and neither is `true`.
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({ ok: true, channel: { id: "C1", is_ext_shared: 0, is_org_shared: "" } }),
      ),
    );
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(client.conversationsInfo({ channel: "C1" })).resolves.toMatchObject({
      isExtShared: false,
      isOrgShared: false,
      externallyShared: false,
    });
  });

  it("throws rather than inventing a channel it could not describe", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: true, channel: {} })));
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(client.conversationsInfo({ channel: "C1" })).rejects.toMatchObject({
      code: "malformed_response",
    });
  });

  it("surfaces missing_scope, which is what a DM genuinely answers here", async () => {
    // This app requests `channels:read`/`groups:read` and NOT `im:read`.
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false, error: "missing_scope" })));
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(client.conversationsInfo({ channel: "D1" })).rejects.toMatchObject({
      code: "missing_scope",
    });
  });
});

describe("chat.unfurl", () => {
  it("sends the raw ts and a JSON unfurls map", async () => {
    let encoded = "";
    let url = "";
    const fetchImpl = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      url = requestUrl(input);
      encoded = requestBody(init);
      return Promise.resolve(json({ ok: true }));
    });
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    const unfurls = { "https://unc.test/a/b/1": { blocks: [{ type: "section" }] } };
    await expect(
      // A ts whose precision a double would destroy — the same trap
      // `chat.getPermalink` documents.
      client.chatUnfurl({ channel: "C1", ts: "1786257609.502309", unfurls }),
    ).resolves.toEqual({ unfurled: true });

    expect(url).toBe("https://slack.com/api/chat.unfurl");
    expect(Object.fromEntries(new URLSearchParams(encoded))).toEqual({
      channel: "C1",
      ts: "1786257609.502309",
      unfurls: JSON.stringify(unfurls),
    });
  });

  it("never retries an ambiguous write", async () => {
    // A timeout may follow an ACCEPTED write, and there is no reservation row
    // to reconcile a second attempt against — so one attempt, then concede.
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false }, 502)));
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => Promise.resolve(),
      maxRetries: 3,
    });
    await expect(
      client.chatUnfurl({ channel: "C1", ts: "1.2", unfurls: {} }),
    ).rejects.toBeInstanceOf(SlackApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(["cannot_find_message", "cannot_unfurl_url", "cannot_prompt", "cannot_find_service"])(
    "reports %s as nothing-to-do rather than a failure",
    async (code) => {
      const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false, error: code })));
      const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
      await expect(client.chatUnfurl({ channel: "C1", ts: "1.2", unfurls: {} })).resolves.toEqual({
        unfurled: false,
      });
    },
  );

  it("still throws an error it does not recognise", async () => {
    // "We do not know what happened" and "there was nothing to do" are
    // different answers, and only one of them is safe to report as normal.
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false, error: "missing_scope" })));
    const client = createSlackClient({ token: "secret", fetchImpl, maxRetries: 0 });
    await expect(
      client.chatUnfurl({ channel: "C1", ts: "1.2", unfurls: {} }),
    ).rejects.toMatchObject({ code: "missing_scope" });
  });
});

describe("outbox client transport classification", () => {
  it.each([
    ["2", 2000],
    [null, 1000],
    ["bad", 1000],
    ["", 1000],
    ["-1", 1000],
    ["99999", 60000],
  ])("preserves HTTP 429 and bounded Retry-After %s", async (header, expected) => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json(
          { ok: false, error: "ratelimited" },
          429,
          typeof header === "string" ? { "retry-after": header } : {},
        ),
      ),
    );
    const client = createSlackClient({ token: "sentinel-token", fetchImpl });
    const error = await client
      .chatPostMessage({ channel: "C1", text: "sentinel-text", maxRetries: 0 })
      .catch((error: Error) => error);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ status: 429, retryAfterMs: expected });
    expect(classifySlackWriteFailure(error instanceof Error ? error : null)).toEqual({
      rate_limited: true,
      retryAfterMs: expected,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("rejects JSON ratelimited on HTTP 200, rather than scheduling retries", async () => {
    const client = createSlackClient({
      token: "secret",
      fetchImpl: () => Promise.resolve(json({ ok: false, error: "ratelimited" })),
    });
    const error = await client
      .chatPostMessage({ channel: "C1", text: "hello", maxRetries: 0 })
      .catch((error: Error) => error);
    expect(classifySlackWriteFailure(error instanceof Error ? error : null)).toEqual({
      rejected: true,
      code: "ratelimited",
    });
  });
  it("treats 5xx after a write as ambiguous with no hidden retry", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false }, 503)));
    const client = createSlackClient({ token: "secret", fetchImpl });
    const error = await client
      .filesGetUploadURLExternal({ filename: "sentinel-file", length: 2, maxRetries: 0 })
      .catch((error: Error) => error);
    expect(classifySlackWriteFailure(error instanceof Error ? error : null)).toEqual({
      ambiguous: true,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("propagates a caller's AbortSignal through a write", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new Error("sentinel-token"));
            },
            { once: true },
          );
          controller.abort();
        }),
    );
    const client = createSlackClient({ token: "secret", fetchImpl });
    await expect(
      client.chatPostMessage(
        { channel: "C1", text: "hello", maxRetries: 0 },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ code: "network_error" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("refuses even a Slack-hosted private-download redirect", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://files.slack.com/other" } }),
      ),
    );
    const client = createSlackClient({ token: "secret", fetchImpl });
    await expect(
      client.downloadPrivateFile?.({ url: "https://files.slack.com/file", maxBytes: 10 }),
    ).rejects.toMatchObject({ code: "unsafe_redirect" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("bounds exact message lookup and preserves full metadata", async () => {
    const fetchImpl = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const body = new URLSearchParams(requestBody(init));
      expect(body.get("include_all_metadata")).toBe("true");
      return Promise.resolve(
        json({
          ok: true,
          messages: [
            {
              ts: "1.2",
              edited: { ts: "1.3" },
              metadata: { event_type: "unc_outbox", event_payload: { marker: "mark" } },
            },
          ],
          response_metadata: { next_cursor: "next" },
        }),
      );
    });
    const client = createSlackClient({ token: "secret", fetchImpl });
    await expect(
      client.conversationsRepliesMessage({ channel: "C1", ts: "1.2" }),
    ).resolves.toMatchObject({
      edited: { ts: "1.3" },
      metadata: { event_payload: { marker: "mark" } },
    });
    await expect(
      client.conversationsRepliesMessage({ channel: "C1", ts: "missing", maxPages: 2 }),
    ).rejects.toMatchObject({ code: "pagination_limit" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it("cancels a read while waiting for Retry-After without another HTTP request", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(json({ ok: false }, 429, { "retry-after": "60" })),
    );
    const client = createSlackClient({
      token: "secret",
      fetchImpl,
      sleep: () => {
        controller.abort();
        return new Promise<void>(() => undefined);
      },
    });
    await expect(client.usersInfo("U1", { signal: controller.signal })).rejects.toMatchObject({
      code: "timeout",
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it("keeps distinct file identities and gates metadata payloads on the opt-in read flag", async () => {
    const fake = createFakeSlackClient({ trackPostedMessages: true });
    const first = await fake.filesGetUploadURLExternal({ filename: "one", length: 1 });
    const second = await fake.filesGetUploadURLExternal({ filename: "two", length: 1 });
    expect(first.fileId).not.toBe(second.fileId);
    const post = await fake.chatPostMessage({
      channel: "C1",
      text: "root",
      metadata: { event_type: "unc_outbox", event_payload: { marker: "mark" } },
    });
    const normal = await fake.conversationsReplies({ channel: "C1", ts: post.ts });
    const full = await fake.conversationsReplies({
      channel: "C1",
      ts: post.ts,
      include_all_metadata: true,
    });
    expect(normal.messages[0]?.metadata).toEqual({ event_type: "unc_outbox" });
    expect(full.messages[0]?.metadata).toEqual({
      event_type: "unc_outbox",
      event_payload: { marker: "mark" },
    });
  });
  it("sanitizes untrusted Slack entities and renders CommonMark", () => {
    const text = renderSlackOutboxText(
      "**Result** <@U_BOT> <!channel> [site](https://unc.test/result)",
    );
    expect(text).toContain("*Result*");
    expect(text).not.toContain("<@U_BOT>");
    expect(text).not.toContain("<!channel>");
    expect(text).toContain("<https://unc.test/result|site>");
  });
  it("encodes only unambiguous scoped handles in prose, not code, links or raw entities", () => {
    const audience = [{ userId: "one", providerUserId: "UONE", handles: ["user_alice", "alice"] }];
    const text = renderSlackOutboxText(
      "@user_alice @alice @bob `@alice` [@alice](https://unc.test/@alice) <@UOTHER> <!channel>\n```\n@alice\n```",
      audience,
    );
    expect(text.match(/<@UONE>/g)).toHaveLength(2);
    expect(text).toContain("@bob");
    expect(text).toContain("`@alice`");
    expect(text).toContain("<https://unc.test/@alice|@alice>");
    expect(text).toContain("&lt;@UOTHER&gt;");
    expect(text).not.toContain("<!channel>");
    expect(
      renderSlackOutboxText("@alice", [
        ...audience,
        { userId: "two", providerUserId: "UTWO", handles: ["alice"] },
      ]),
    ).toBe("@alice");
  });
  it("pings an audience member by Slack id in either form, never in code or for an outsider", () => {
    const audience = [
      { userId: null, providerUserId: "U057T4M4LMU", handles: [] },
      { userId: "one", providerUserId: "UONE", handles: ["alice"] },
    ];
    const text = renderSlackOutboxText(
      "<@U057T4M4LMU> and @U057T4M4LMU, <@UONE|alice> `<@U057T4M4LMU>` <@UOUTSIDER> @UOUTSIDER1",
      audience,
    );
    expect(text).toBe(
      "<@U057T4M4LMU> and <@U057T4M4LMU>, <@UONE> `&lt;@U057T4M4LMU&gt;` &lt;@UOUTSIDER&gt; @UOUTSIDER1",
    );
  });
  it("prints a cached name for a Slack id that is not in the audience", () => {
    const names = new Map([
      ["U057T4M4LMU", "Robin <Ops>"],
      ["UONE", "Alice"],
    ]);
    const audience = [{ userId: "one", providerUserId: "UONE", handles: ["alice"] }];
    expect(
      renderSlackOutboxText(
        "ask <@U057T4M4LMU|robin> or @U057T4M4LMU, then @UONE and @UNKNOWN01",
        audience,
        {
          names,
        },
      ),
    ).toBe("ask @Robin &lt;Ops&gt; or @Robin &lt;Ops&gt;, then <@UONE> and @UNKNOWN01");
  });
});

describe("S3 Slack outbox handlers and recovery", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let db: TestDb;
  let scaffold: ScaffoldResult;
  let installationId: string;
  let installationLifecycle: number;
  let channel: typeof taskChannels.$inferSelect;
  beforeEach(async () => {
    database = await createTestDatabase();
    db = database.db;
    scaffold = await scaffoldTask(db);
    const installation = await seedSlackAccountIntegration(db, scaffold, { appId: "A_FAKE" });
    installationId = installation.id;
    installationLifecycle = installation.lifecycleRevision;
    const [row] = await db
      .insert(taskChannels)
      .values({
        taskId: scaffold.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: randomUUID(),
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        result: true,
        side: false,
        privacy: "public",
        status: "active",
      })
      .returning();
    if (!row) throw new Error("channel missing");
    channel = row;
  });
  afterEach(async () => {
    await destroyTestDatabase(database.pglite);
  });
  async function fixture(payload: OutboxOpPayload, checkpoint: JsonValue | null = null) {
    if (!("op" in payload)) throw new Error("op required");
    const [op] = await db
      .insert(integrationOutbox)
      .values({
        accountId: scaffold.accountId,
        projectId: scaffold.projectId,
        taskId: scaffold.taskId,
        channelId: channel.id,
        destination: {
          provider: "slack",
          kind: "thread",
          connection: {
            accountId: scaffold.accountId,
            provider: "slack",
            connectionKey: installationId,
          },
          coordinates: channel.coordinates,
          logicalKey: channel.logicalKey,
        },
        op: payload.op,
        payload,
        idempotencyKey: randomUUID(),
        providerCheckpoint: checkpoint,
        ...(payload.op === "create_root" ? { marker: randomUUID(), rootGeneration: 1 } : {}),
      })
      .returning();
    if (!op) throw new Error("op missing");
    const destination: OutboundDestinationInput = {
      subject: "task_channel",
      accountId: scaffold.accountId,
      projectId: scaffold.projectId,
      channelRow: channel,
      outboxRow: op,
    };
    const checkpoints: JsonValue[] = [];
    const ctx: OutboxHandlerContext = {
      db,
      signal: new AbortController().signal,
      checkpoint(value) {
        checkpoints.push(value);
        op.providerCheckpoint = value;
        return Promise.resolve();
      },
    };
    return { op, destination, ctx, checkpoints };
  }
  describe("mention audience", () => {
    async function linkScaffoldUser(slackUserId: string) {
      await db.insert(externalIdentities).values({
        id: randomUUID(),
        accountId: scaffold.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: slackUserId,
        userId: scaffold.userId,
        provenance: "admin_mapping",
      });
    }
    async function postedText(fake: ReturnType<typeof createFakeSlackClient>, text: string) {
      const input = await fixture({ op: "post", text });
      const outbound = createSlackOutbound(() => fake);
      await outbound.handlers.post.dispatch(input.op, input.destination, input.ctx);
      const posts = fake.callsTo("chat.postMessage");
      const args = posts[posts.length - 1]?.args ?? null;
      return isJsonObject(args) ? jsonStringField(args, "text") : null;
    }
    const infoCalls = (fake: ReturnType<typeof createFakeSlackClient>) =>
      fake
        .callsTo("users.info")
        .map((call) => (isJsonObject(call.args) ? jsonStringField(call.args, "userId") : null));

    it("pings thread members by id, and verifies only unlinked mention-only ids the post names", async () => {
      await linkScaffoldUser("ULINKED01");
      const fake = createFakeSlackClient({
        replies: {
          "C1:1.0": [
            {
              user: "UAUTHOR01",
              ts: "1.0",
              text: "<@UROBIN001> <@UBOT00001> <@UGONE0001> <@UFAIL0001> <@UODD00001> <@ULINKED01> <@UIDLE0001> `<@UCODE0001>`",
            },
          ],
        },
        users: {
          UROBIN001: { id: "UROBIN001", name: "robin", profile: { display_name: "" } },
          UBOT00001: { id: "UBOT00001", name: "deploybot", is_bot: true },
          UGONE0001: { id: "UGONE0001", name: "gone", deleted: true },
          UODD00001: { id: "" },
          UIDLE0001: { id: "UIDLE0001", name: "idle" },
        },
      });
      const text =
        "cc <@UAUTHOR01> @UROBIN001 <@UBOT00001> @UGONE0001 <@UFAIL0001> <@UODD00001> @testuser <@UCODE0001> <@UOUTSIDE1>";
      expect(await postedText(fake, text)).toBe(
        "cc <@UAUTHOR01> <@UROBIN001> @deploybot @gone &lt;@UFAIL0001&gt; &lt;@UODD00001&gt; <@ULINKED01> &lt;@UCODE0001&gt; &lt;@UOUTSIDE1&gt;",
      );
      expect(infoCalls(fake).sort()).toEqual(
        ["UBOT00001", "UFAIL0001", "UGONE0001", "UODD00001", "UROBIN001"].sort(),
      );
      // Another instance: verdicts come from the table, only the unanswered ids ask again.
      clearSlackUserCache();
      expect(await postedText(fake, text)).toContain("<@UROBIN001> @deploybot @gone");
      expect(infoCalls(fake).slice(5).sort()).toEqual(["UFAIL0001", "UODD00001"]);
    });
    it("verifies a mentioned person inside the outbox attempt's dispatch fence", async () => {
      const fake = createFakeSlackClient({
        replies: { "C1:1.0": [{ user: "UAUTHOR01", ts: "1.0", text: "<@UROBIN001>" }] },
        users: { UROBIN001: { id: "UROBIN001", name: "robin" } },
      });
      const fences: SlackAttemptOptions["dispatch"][] = [];
      const client: SlackClient = {
        ...fake,
        usersInfo(userId, attempt) {
          fences.push(attempt?.dispatch);
          return fake.usersInfo(userId, attempt);
        },
      };
      const input = await fixture({ op: "post", text: "@UROBIN001" });
      const dispatch = <T>(send: () => Promise<T>): Promise<T> => send();
      await createSlackOutbound(() => client).handlers.post.dispatch(input.op, input.destination, {
        ...input.ctx,
        dispatch,
      });
      expect(fences).toEqual([dispatch]);
      expect(fake.callsTo("chat.postMessage")[0]?.args).toMatchObject({ text: "<@UROBIN001>" });
    });
    it("verifies at most eight mention-only ids per post", async () => {
      const ids = Array.from({ length: 10 }, (_, i) => `UHUMAN00${i}`);
      const fake = createFakeSlackClient({
        replies: {
          "C1:1.0": [{ user: "UAUTHOR01", ts: "1.0", text: ids.map((id) => `<@${id}>`).join(" ") }],
        },
        users: Object.fromEntries(ids.map((id) => [id, { id }])),
      });
      const posted = await postedText(fake, ids.map((id) => `@${id}`).join(" "));
      expect(infoCalls(fake)).toEqual(ids.slice(0, SLACK_MENTION_VERIFY_MAX));
      expect(posted).toBe(
        [...ids.slice(0, 8).map((id) => `<@${id}>`), "@UHUMAN008", "@UHUMAN009"].join(" "),
      );
    });
  });
  it("treats deleting an absent bot message as successful cleanup", async () => {
    const input = await fixture({ op: "delete", providerMessageId: "gone" });
    const client = createFakeSlackClient({ deleteError: "message_not_found" });
    const outbound = createSlackOutbound(() => client);
    expect(
      await outbound.handlers.delete.dispatch(input.op, input.destination, input.ctx),
    ).toMatchObject({
      sent: true,
      externalSuccess: undefined,
    });
  });
  it("redacts a proven cleanup root and clears rich blocks while preserving its thread", async () => {
    const { DISCLOSURE_ROOT_REDACTION } =
      await import("@/server/integrations/outbound/disclosure-roots");
    const input = await fixture({
      op: "delete",
      providerMessageId: "root",
      redactText: DISCLOSURE_ROOT_REDACTION,
    });
    const client = createFakeSlackClient();
    const outbound = createSlackOutbound(() => client);
    expect(
      await outbound.handlers.delete.dispatch(input.op, input.destination, input.ctx),
    ).toMatchObject({
      sent: true,
      externalSuccess: { key: { workKind: "slack_outbox:chat.update" } },
    });
    expect(client.calls.filter((call) => call.method === "chat.delete")).toHaveLength(0);
    expect(
      client.calls.filter((call) => call.method === "chat.update").map((call) => call.args),
    ).toEqual([
      { channel: "C1", ts: "root", text: DISCLOSURE_ROOT_REDACTION, blocks: [], maxRetries: 0 },
    ]);
  });
  async function identityFixture(origin: string | null = "C1") {
    const input = await fixture({ op: "post", text: "unused" });
    const holdId = randomUUID();
    input.op.op = "identity_prompt";
    input.op.payload = { op: "identity_prompt", holdId, reason: "unmapped" };
    const actor = { providerUserId: "U_HUMAN", isBot: false, machine: false };
    const [inbox] = await db
      .insert(integrationInbox)
      .values({
        accountId: scaffold.accountId,
        provider: "slack",
        connectionKey: installationId,
        occurrenceId: randomUUID(),
        payloadHash: "a".repeat(64),
        eventClass: "fresh",
        eventType: "slack.mention",
        actor,
        envelope: {
          provider: "slack",
          type: "slack.mention",
          actor,
          subject: {},
          receivedAt: new Date().toISOString(),
        },
        payload: origin ? { channelId: origin } : {},
        accessTarget: {
          kind: "slack_installation",
          frozen: {
            accountIntegrationId: installationId,
            lifecycleRevision: installationLifecycle,
            accessRevision: 1,
          },
        },
        receivedAt: new Date(),
      })
      .returning();
    if (!inbox) throw new Error("inbox missing");
    const hold: IdentityHoldOrigin = {
      holdId,
      status: "awaiting_identity",
      expiresAt: new Date(Date.now() + 60000),
      generation: 1,
      connection: input.op.destination.connection,
      senderProviderUserId: "U_HUMAN",
      inbox,
    };
    const destination: OutboundDestinationInput = {
      subject: "connection_user",
      accountId: scaffold.accountId,
      projectId: null,
      connection: input.op.destination.connection,
      recipientProviderUserId: "U_HUMAN",
      originChannel: null,
      authorization: { identity_hold: holdId },
      outboxRow: input.op,
    };
    return { ...input, hold, destination };
  }
  const source = { bytes: new Uint8Array([1, 2]), filename: "safe.txt", contentType: "text/plain" };
  it.each<OutboxOpPayload>([
    { op: "create_root", text: "root" },
    { op: "post", text: "post" },
    { op: "update", providerMessageId: "1.2", text: "edit" },
    { op: "delete", providerMessageId: "1.2" },
    { op: "reaction", providerMessageId: "1.2", reaction: "eyes" },
    { op: "reaction", providerMessageId: "1.2", reaction: "eyes", remove: true },
    { op: "result_card", text: "Result", result: { status: "completed", summary: "done" } },
    { op: "upload", ref: "unused" },
  ])("dispatches $op through the explicit no-retry boundary", async (payload) => {
    const input = await fixture(payload);
    const fake = createFakeSlackClient({ trackPostedMessages: true });
    const outbound = createSlackOutbound(() => fake, {
      resolveUploadSource: () => Promise.resolve(source),
    });
    const handler =
      "op" in payload ? outbound.handlers[payload.op as keyof typeof outbound.handlers] : undefined;
    if (!handler) throw new Error("handler missing");
    expect(await handler.dispatch(input.op, input.destination, input.ctx)).toMatchObject({
      sent: true,
    });
    const writes = fake.calls.filter((call) =>
      [
        "chat.postMessage",
        "chat.update",
        "chat.delete",
        "reactions.add",
        "reactions.remove",
        "files.getUploadURLExternal",
        "files.completeUploadExternal",
      ].includes(call.method),
    );
    for (const call of writes) expect(call.args).toMatchObject({ maxRetries: 0 });
  });
  it.each([
    ["current generation", { stage: "allocated", fileId: "F0", resend: 1 }, 1, 0],
    ["earlier generation", { stage: "allocated", fileId: "F0", resend: 0 }, 1, 1],
    ["legacy (generation 0)", { stage: "allocated", fileId: "F0" }, 0, 0],
  ] as const)(
    "the upload dispatch gate with a %s checkpoint",
    async (_kind, checkpoint, resendCount, allocations) => {
      const input = await fixture({ op: "upload", ref: "unused" }, checkpoint);
      input.op.resendCount = resendCount;
      const fake = createFakeSlackClient();
      const outbound = createSlackOutbound(() => fake, {
        resolveUploadSource: () => Promise.resolve(source),
      });
      expect(
        await outbound.handlers.upload.dispatch(input.op, input.destination, input.ctx),
      ).toMatchObject(allocations ? { sent: true } : { ambiguous: true });
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(allocations);
    },
  );
  it.each([false, true])(
    "treats an already-applied reaction as success (remove=%s)",
    async (remove) => {
      const input = await fixture({
        op: "reaction",
        providerMessageId: "1.2",
        reaction: "eyes",
        remove,
      });
      const fake = createFakeSlackClient({
        reactionsAddErrors: ["already_reacted"],
        reactionsRemoveErrors: ["no_reaction"],
      });
      expect(
        await createSlackOutbound(() => fake).handlers.reaction.dispatch(
          input.op,
          input.destination,
          input.ctx,
        ),
      ).toMatchObject({
        sent: true,
        externalSuccess: {
          key: { workKind: `slack_outbox:reactions.${remove ? "remove" : "add"}` },
        },
      });
    },
  );
  it("does not publish lifecycle prose", async () => {
    const first = await fixture({ op: "status", state: "started", text: "Started" });
    const fake = createFakeSlackClient({ trackPostedMessages: true });
    const outbound = createSlackOutbound(() => fake);
    expect(
      await outbound.handlers.status.dispatch(first.op, first.destination, first.ctx),
    ).toMatchObject({ sent: true });
    const second = await fixture({ op: "status", state: "needs_input", text: "Needs input" });
    await outbound.inPlaceStatus.applyLatest(second.op.payload, 2, second.destination, second.ctx);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
    expect(fake.callsTo("chat.update")).toHaveLength(0);
  });
  it("correlates a Slack HTTP-200 rejection to the exact outbox row through the production factory", async () => {
    const input = await fixture({
      op: "result_card",
      phase: "review",
      text: "Result summary",
      attemptId: "01ATTEMPT",
    });
    const fetchImpl = vi.fn(() =>
      Promise.resolve(
        json({
          ok: false,
          error: "no_text",
          response_metadata: { messages: ["[WARN] The message metadata is too large."] },
        }),
      ),
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
    try {
      const outcome = await withSlackRoutingClientFactory(defaultAccountSlackClientFactory, () =>
        createSlackOutbound(slackRoutingClientFactory).handlers.result_card.dispatch(
          input.op,
          input.destination,
          input.ctx,
        ),
      );
      expect(outcome).toMatchObject({ rejected: true, code: "provider_rejected" });
      expect(JSON.stringify(outcome)).not.toContain("no_text");
      expect(JSON.stringify(outcome)).not.toContain("The message metadata is too large");
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(
        warn.mock.calls.filter(([label]) => label === "[slack-outbox] provider rejected"),
      ).toEqual([
        [
          "[slack-outbox] provider rejected",
          {
            opId: input.op.id,
            op: "result_card",
            method: "chat.postMessage",
            rawError: "no_text",
            messages: ["[WARN] The message metadata is too large."],
          },
        ],
      ]);
    } finally {
      warn.mockRestore();
      fetchSpy.mockRestore();
    }
  });
  it("recovers a post accepted before the response timed out by exact own-bot marker", async () => {
    const input = await fixture({ op: "post", text: "sentinel-text" });
    const fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "applied_then_timeout" }],
    });
    const outbound = createSlackOutbound(() => fake);
    expect(
      await outbound.handlers.post.dispatch(input.op, input.destination, input.ctx),
    ).toMatchObject({
      ambiguous: true,
      external: {
        failure: { disposition: "transient" },
        admission: { key: { workKind: "slack_outbox:chat.postMessage" } },
      },
    });
    expect(
      await outbound.reconcile.reconcile(input.op, input.destination, {
        db,
        signal: input.ctx.signal,
        providerCheckpoint: null,
      }),
    ).toMatchObject({ found: true });
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(fake.callsTo("conversations.replies")[0]?.args).toMatchObject({
      include_all_metadata: true,
    });
  });
  it.each([
    "wrong-bot",
    "wrong-channel",
    "missing-metadata",
    "wrong-thread",
    "wrong-marker",
    "not-found",
    "page-bound",
  ])("reconcile refuses unsafe/insufficient marker evidence: %s", async (kind) => {
    const input = await fixture({ op: "post", text: "hello" });
    const message = {
      ts: "2.0",
      thread_ts: kind === "wrong-thread" ? "different" : "1.0",
      channel: kind === "wrong-channel" ? "C2" : "C1",
      bot_id: kind === "wrong-bot" ? "B_OTHER" : "B_BOT",
      metadata:
        kind === "missing-metadata"
          ? undefined
          : {
              event_type: "unc_outbox",
              event_payload: {
                marker: kind === "wrong-marker" ? "other" : input.op.idempotencyKey,
              },
            },
    };
    const pages =
      kind === "page-bound"
        ? Array.from({ length: 6 }, () => [])
        : kind === "not-found"
          ? []
          : [message];
    const fake = createFakeSlackClient({ replies: { "C1:1.0": pages } });
    const result = await reconcileSlackMessage({
      client: fake,
      op: input.op,
      coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
      self: { botId: "B_BOT", appId: null },
      signal: input.ctx.signal,
    });
    expect(result).toEqual(kind === "page-bound" ? { unknown: true } : { not_found: true });
  });
  it("finds a root through conversations.history and returns thread coordinates", async () => {
    const input = await fixture({ op: "create_root", text: "root" });
    const fake = createFakeSlackClient({
      history: {
        C1: [
          {
            ts: "2.0",
            bot_id: "B_BOT",
            metadata: {
              event_type: "unc_outbox",
              event_payload: { marker: input.op.marker ?? input.op.idempotencyKey },
            },
          },
        ],
      },
    });
    expect(
      await reconcileSlackMessage({
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1" },
        self: { botId: "B_BOT", appId: null },
        signal: input.ctx.signal,
      }),
    ).toEqual({
      found: true,
      providerMessageId: "2.0",
      receipt: slackOutboxReceipt({ installationId, channel: "C1" }, "2.0", true),
    });
    expect(fake.callsTo("conversations.history")[0]?.args).toMatchObject({
      include_all_metadata: true,
    });
  });
  it.each(["inactive", "admin_help", "claim"] as const)(
    "identity prompt resolves its %s content at dispatch time",
    async (kind) => {
      const input = await identityFixture();
      const fake = createFakeSlackClient();
      const outbound = createSlackOutbound(() => fake, {
        loadHoldOrigin: () => Promise.resolve(input.hold),
        resolveClaimLink: () =>
          Promise.resolve(
            kind === "claim" ? { kind, url: "https://unc.test/claim/private-token" } : { kind },
          ),
      });
      const destination = input.destination;
      const result = await outbound.identityPromptHandler.dispatch(
        input.op,
        destination,
        input.ctx,
      );
      expect(result).toEqual(
        kind === "inactive" ? { rejected: true, code: "hold_inactive" } : { sent: true },
      );
      expect(fake.callsTo("chat.postEphemeral")).toHaveLength(kind === "inactive" ? 0 : 1);
      expect(input.checkpoints).toEqual([]);
    },
  );
  it("sends identity prompts only to the sender's bot DM when there is no origin channel", async () => {
    const input = await identityFixture(null);
    const fake = createFakeSlackClient();
    const outbound = createSlackOutbound(() => fake, {
      loadHoldOrigin: () => Promise.resolve(input.hold),
      resolveClaimLink: () => Promise.resolve({ kind: "admin_help" }),
    });
    const destination = input.destination;
    expect(
      await outbound.identityPromptHandler.dispatch(input.op, destination, input.ctx),
    ).toMatchObject({ sent: true });
    expect(fake.callsTo("conversations.open")[0]?.args).toEqual({
      users: "U_HUMAN",
      maxRetries: 0,
    });
    expect(fake.callsTo("chat.postMessage")[0]?.args).toMatchObject({
      channel: "D-U_HUMAN",
      maxRetries: 0,
    });
    expect(fake.callsTo("chat.postEphemeral")).toHaveLength(0);
  });
  it.each(["missing", "settled", "expired", "sender", "connection", "lifecycle"])(
    "rejects unsafe identity hold evidence: %s",
    async (kind) => {
      const input = await identityFixture();
      if (kind === "settled") input.hold.status = "settled";
      if (kind === "expired") input.hold.expiresAt = new Date(0);
      if (kind === "sender") input.hold.senderProviderUserId = "U_OTHER";
      if (kind === "connection")
        input.hold.connection = { ...input.hold.connection, connectionKey: "other" };
      if (kind === "lifecycle")
        input.hold.inbox.accessTarget.frozen = {
          accountIntegrationId: installationId,
          lifecycleRevision: installationLifecycle + 1,
        };
      const fake = createFakeSlackClient();
      const resolveClaimLink = vi.fn(() => Promise.resolve({ kind: "admin_help" as const }));
      const outbound = createSlackOutbound(() => fake, {
        loadHoldOrigin: () => Promise.resolve(kind === "missing" ? null : input.hold),
        resolveClaimLink,
      });
      expect(
        await outbound.identityPromptHandler.dispatch(input.op, input.destination, input.ctx),
      ).toEqual({
        rejected: true,
        code: ["missing", "settled", "expired"].includes(kind)
          ? "hold_inactive"
          : kind === "lifecycle"
            ? "destination_access_revoked"
            : "destination_unauthorized",
      });
      expect(fake.calls).toEqual([]);
      expect(resolveClaimLink).not.toHaveBeenCalled();
    },
  );
  it.each(["nonmember", "archived", "read-failure", "page-bound", "ephemeral-rejected"])(
    "falls back to the sender DM for unusable origin evidence: %s",
    async (kind) => {
      const input = await identityFixture();
      const fake = createFakeSlackClient({
        members:
          kind === "nonmember"
            ? { C1: ["U_OTHER"] }
            : kind === "page-bound"
              ? { C1: Array.from({ length: 6 }, () => ["U_OTHER"]) }
              : undefined,
        conversations: kind === "archived" ? { C1: { isArchived: true } } : undefined,
        conversationsInfoError: kind === "read-failure" ? "missing_scope" : undefined,
        postEphemeralError: kind === "ephemeral-rejected" ? "not_in_channel" : undefined,
      });
      const outbound = createSlackOutbound(() => fake, {
        loadHoldOrigin: () => Promise.resolve(input.hold),
        resolveClaimLink: () => Promise.resolve({ kind: "admin_help" }),
      });
      expect(
        await outbound.identityPromptHandler.dispatch(input.op, input.destination, input.ctx),
      ).toMatchObject({ sent: true });
      expect(fake.callsTo("chat.postEphemeral")).toHaveLength(
        kind === "ephemeral-rejected" ? 1 : 0,
      );
      expect(fake.callsTo("conversations.open")).toHaveLength(1);
      expect(fake.callsTo("chat.postMessage")[0]?.args).toMatchObject({
        channel: "D-U_HUMAN",
        maxRetries: 0,
      });
      if (kind === "page-bound") expect(fake.callsTo("conversations.members")).toHaveLength(5);
    },
  );
  it.each(["timeout", "ratelimited"])(
    "does not duplicate identity prompts after an uncertain/rejected ephemeral: %s",
    async (code) => {
      const input = await identityFixture();
      const fake = createFakeSlackClient({ postEphemeralError: code });
      const outbound = createSlackOutbound(() => fake, {
        loadHoldOrigin: () => Promise.resolve(input.hold),
        resolveClaimLink: () => Promise.resolve({ kind: "admin_help" }),
      });
      expect(
        await outbound.identityPromptHandler.dispatch(input.op, input.destination, input.ctx),
      ).toMatchObject({
        ...(code === "timeout" ? { ambiguous: true } : { rejected: true, code }),
        external: {
          failure: { disposition: "transient" },
          admission: { key: { workKind: "slack_outbox:chat.postEphemeral" } },
        },
      });
      expect(fake.callsTo("chat.postEphemeral")).toHaveLength(1);
      expect(fake.callsTo("conversations.open")).toHaveLength(0);
      expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
    },
  );
  it("persists the fenced upload checkpoint before each external step and reconciles the completed share", async () => {
    const input = await fixture({ op: "upload", ref: "unused" });
    const token = randomUUID();
    input.op.claimToken = token;
    await db
      .update(integrationOutbox)
      .set({ status: "sending", claimToken: token, claimExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(integrationOutbox.id, input.op.id));
    const fake = createFakeSlackClient({ completeOutcomes: [{ kind: "applied_then_timeout" }] });
    const ctx = {
      ...input.ctx,
      checkpoint: (value: JsonValue) => writeProviderCheckpoint(db, input.op, value),
    };
    expect(
      await uploadSlackOutboxFile({
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        ctx,
        source,
      }),
    ).toEqual({ ambiguous: true });
    const [stored] = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, input.op.id));
    if (!stored) throw new Error("stored op missing");
    expect(stored.providerCheckpoint).toMatchObject({ stage: "uploaded" });
    expect(JSON.stringify(stored.providerCheckpoint)).not.toContain("https:");
    expect(
      await createSlackOutbound(() => fake).reconcile.reconcile(stored, input.destination, {
        db,
        signal: ctx.signal,
        providerCheckpoint: stored.providerCheckpoint,
      }),
    ).toMatchObject({ found: true });
    expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(1);
  });
  it.each(["allocation", "bytes", "complete"])(
    "only a first-step HTTP 429 permits upload redispatch (%s)",
    async (phase) => {
      const input = await fixture({ op: "upload", ref: "unused" });
      const fake = createFakeSlackClient({
        [phase === "allocation"
          ? "allocationOutcomes"
          : phase === "bytes"
            ? "uploadOutcomes"
            : "completeOutcomes"]: [{ kind: "http_error", status: 429, retryAfterMs: 5000 }],
      });
      const args = {
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        ctx: input.ctx,
        source,
      };
      expect(await uploadSlackOutboxFile(args)).toEqual(
        phase === "allocation" ? { rate_limited: true, retryAfterMs: 5000 } : { ambiguous: true },
      );
      if (phase === "allocation") {
        expect(input.op.providerCheckpoint).toBeNull();
        expect(await uploadSlackOutboxFile(args)).toMatchObject({ sent: true });
      } else {
        expect(await uploadSlackOutboxFile(args)).toEqual({ ambiguous: true });
        expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(1);
      }
    },
  );
  it.each([
    "malformed_response",
    "ratelimited",
    "provider_rejected",
    "timeout",
    "network_error",
    "internal_error",
    "fatal_error",
  ])(
    "retries definite allocation rejection but retains uncertain checkpoints (%s)",
    async (code) => {
      const input = await fixture({ op: "upload", ref: "unused" });
      const fake = createFakeSlackClient({ allocationOutcomes: [{ kind: "error", code }] });
      const args = {
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        ctx: input.ctx,
        source,
      };
      const rejected = ["ratelimited", "provider_rejected"].includes(code);
      expect(await uploadSlackOutboxFile(args)).toEqual(
        rejected ? { rejected: true, code } : { ambiguous: true },
      );
      expect(input.op.providerCheckpoint).toEqual(
        rejected ? null : { stage: "allocating", resend: 0 },
      );
      expect(await uploadSlackOutboxFile(args)).toMatchObject(
        rejected ? { sent: true } : { ambiguous: true },
      );
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(rejected ? 2 : 1);
    },
  );
  it.each(["allocating", "allocated", "uploaded"])(
    "crash after %s checkpoint does not allocate a second file",
    async (stage) => {
      const input = await fixture({ op: "upload", ref: "unused" });
      const fake = createFakeSlackClient();
      const ctx = {
        ...input.ctx,
        checkpoint(value: JsonValue) {
          input.checkpoints.push(value);
          input.op.providerCheckpoint = value;
          if (value && typeof value === "object" && !Array.isArray(value) && value.stage === stage)
            return Promise.reject(new Error("crash"));
          return Promise.resolve();
        },
      };
      await uploadSlackOutboxFile({
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        ctx,
        source,
      }).catch(() => undefined);
      const count = fake.callsTo("files.getUploadURLExternal").length;
      expect(
        await uploadSlackOutboxFile({
          client: fake,
          op: input.op,
          coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
          ctx: input.ctx,
          source,
        }),
      ).toEqual({ ambiguous: true });
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(count);
    },
  );
  it.each([
    ["legacy", { stage: "allocated", fileId: "F0" }],
    ["earlier generation", { stage: "uploaded", fileId: "F0", resend: 0 }],
  ] as const)(
    "an explicit resend replaces a %s upload checkpoint, and the replacement blocks its own generation",
    async (_kind, checkpoint) => {
      const input = await fixture({ op: "upload", ref: "unused" }, checkpoint);
      input.op.resendCount = 1;
      const fake = createFakeSlackClient();
      const args = {
        client: fake,
        op: input.op,
        coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
        ctx: input.ctx,
        source,
      };
      expect(await uploadSlackOutboxFile(args)).toMatchObject({ sent: true });
      expect(input.op.providerCheckpoint).toMatchObject({ stage: "uploaded", resend: 1 });
      expect(await uploadSlackOutboxFile(args)).toEqual({ ambiguous: true });
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(1);
    },
  );
  it.each(["allocation", "bytes", "complete"])(
    "an applied-then-timeout at upload %s is ambiguous",
    async (phase) => {
      const input = await fixture({ op: "upload", ref: "unused" });
      const options: FakeSlackOptions = {
        [phase === "allocation"
          ? "allocationOutcomes"
          : phase === "bytes"
            ? "uploadOutcomes"
            : "completeOutcomes"]: [{ kind: "applied_then_timeout" }],
      };
      const fake = createFakeSlackClient(options);
      const outbound = createSlackOutbound(() => fake);
      expect(
        await uploadSlackOutboxFile({
          client: fake,
          op: input.op,
          coordinates: { installationId, channel: "C1", thread_ts: "1.0" },
          ctx: input.ctx,
          source,
        }),
      ).toEqual({ ambiguous: true });
      expect(
        await outbound.reconcile.reconcile(input.op, input.destination, {
          db,
          signal: input.ctx.signal,
          providerCheckpoint: input.op.providerCheckpoint,
        }),
      ).toMatchObject(phase === "complete" ? { found: true } : { unknown: true });
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(1);
    },
  );
  it.each(["wrong-channel", "wrong-thread", "files-info-error", "missing-file-id"])(
    "upload reconciliation stays unknown with %s",
    async (kind) => {
      const input = await fixture(
        { op: "upload", ref: "unused" },
        kind === "missing-file-id" ? { stage: "allocating" } : { stage: "uploaded", fileId: "F1" },
      );
      const fake = createFakeSlackClient({
        files: {
          F1: {
            id: "F1",
            shares: {
              public: {
                [kind === "wrong-channel" ? "C2" : "C1"]: [
                  { ts: "2.0", thread_ts: kind === "wrong-thread" ? "other" : "1.0" },
                ],
              },
            },
          },
        },
        ...(kind === "files-info-error"
          ? { filesInfoOutcomes: [{ kind: "error", code: "file_not_found" }] }
          : {}),
      });
      expect(
        await createSlackOutbound(() => fake).reconcile.reconcile(input.op, input.destination, {
          db,
          signal: input.ctx.signal,
          providerCheckpoint: input.op.providerCheckpoint,
        }),
      ).toMatchObject({
        unknown: true,
        ...(kind === "files-info-error"
          ? {
              external: {
                failure: { disposition: "unit" },
                admission: { key: { workKind: "slack_outbox:files.info" } },
              },
            }
          : {}),
      });
      expect(fake.callsTo("files.getUploadURLExternal")).toHaveLength(0);
    },
  );
});

describe("Slack destination discovery client", () => {
  it.each([undefined, "public_channel,private_channel"] as const)(
    "lists unarchived channels with requested types %s and cursor",
    async (types) => {
      const fetchImpl = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        const params = new URLSearchParams(requestBody(init));
        expect(params.get("types")).toBe(types ?? "public_channel");
        expect(params.get("exclude_archived")).toBe("true");
        expect(params.get("limit")).toBe("200");
        expect(params.get("cursor")).toBe("next-page");
        return Promise.resolve(
          json({
            ok: true,
            channels: [
              { id: "CREPORTS", name: "reports", is_member: true },
              { id: "COTHER", name: "other", is_member: false },
            ],
            response_metadata: { next_cursor: "page-after" },
          }),
        );
      });
      const client = createSlackClient({ token: "synthetic-token", fetchImpl });
      expect(await client.conversationsList({ types, limit: 200, cursor: "next-page" })).toEqual({
        channels: [
          { id: "CREPORTS", name: "reports", isMember: true },
          { id: "COTHER", name: "other", isMember: false },
        ],
        nextCursor: "page-after",
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
    },
  );

  it("allows the picker to disable retries", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json({ ok: false }, 503)));
    const sleep = vi.fn(() => Promise.resolve());
    const client = createSlackClient({ token: "synthetic-token", fetchImpl, sleep });
    await expect(client.conversationsList({ maxRetries: 0 })).rejects.toBeInstanceOf(SlackApiError);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });
});
