import * as webhookSecrets from "@/server/integrations/webhook/secrets";
import * as routingProviders from "@/server/integrations/routing/providers";
import { handleInboundWebhook } from "@/server/integrations/webhook/handler";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@/lib/json-value";
import type { NormalizedOccurrence } from "@/server/integrations/routing/registry";
import type { LoopCreateRevisionConfig } from "@/server/db/json-types";
import * as routingAdmission from "@/server/integrations/routing/admission";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

import { POST } from "@/app/api/hooks/w/[endpointId]/route";
import { INBOUND_WEBHOOK_MAX_BYTES } from "@/server/integrations/webhook/handler";
import { TEMPLATE_FIELD_LIMITS } from "@/server/integrations/routing/template-language/render";
import * as auth from "@/server/integrations/webhook/auth";
import { webhookConfigSchema, type WebhookConfig } from "@/server/integrations/webhook/auth";
import {
  webhookProvider,
  normalizeWebhookOccurrence,
} from "@/server/integrations/webhook/provider";
import * as rateLimit from "@/server/integrations/webhook/rate-limit";
import {
  consumeWebhookToken,
  resetWebhookRateLimitsForTests,
} from "@/server/integrations/webhook/rate-limit";
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  generateEndpointId,
} from "@/server/integrations/webhook/secrets";
import { webhookSubscriptionAuthority as authority } from "@/server/integrations/routing/authority/webhook-subscription";
import {
  EVENT_ENVELOPE_SCHEMA,
  inferPayloadSchema,
} from "@/server/integrations/routing/template-language/schema";
import { rotateAppSecrets } from "@/server/app-secrets/rotate";
import {
  accounts,
  users,
  projects,
  projectLoops,
  projectSubscriptions,
  integrationReceipts,
  integrationInbox,
  integrationInboxDeliveries,
  projectLoopRevisions,
  tasks,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { must } from "../helpers/assert";

const config: WebhookConfig = { authMode: "static_header", authHeaderName: "x-hook-secret" };
const revealSchema = z.object({ endpointId: z.string(), url: z.string(), secret: z.string() });
const sample = { level: "error", id: "one", fingerprint: "alert" };
const schemas = { payload: inferPayloadSchema(sample), event: EVENT_ENVELOPE_SCHEMA };
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let accountId: string;
let projectId: string;
let userId: string;

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  accountId = randomUUID();
  projectId = randomUUID();
  userId = randomUUID();
  await db.insert(accounts).values({ id: accountId, slug: accountId, createdAt: new Date() });
  await db
    .insert(users)
    .values({ id: userId, email: `${userId}@example.test`, name: "Webhook author" });
  await db.insert(projects).values({ id: projectId, accountId, slug: projectId });
  resetWebhookRateLimitsForTests();
  vi.spyOn(routingAdmission, "wakeIntegrationRouting").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await destroyTestDatabase(pglite);
});

async function seedWebhook(authorityConfig: WebhookConfig = config) {
  const loopId = randomUUID();
  const subscriptionId = randomUUID();
  await db.insert(projectLoops).values({
    id: loopId,
    accountId,
    projectId,
    name: "Webhook",
    action: "create",
    createdBy: userId,
  });
  await db.insert(projectSubscriptions).values({
    id: subscriptionId,
    accountId,
    projectId,
    loopId,
    provider: "webhook",
    authorityKind: "webhook_subscription",
    authorityConfig,
    connectionKey: `subscription:${subscriptionId}`,
    eventTypes: ["request"],
    payloadSchemas: { request: schemas.payload },
    samplePayload: sample,
  });
  const issued = await db.transaction((tx) =>
    must(authority.onSubscriptionCreated?.bind(authority), "Credential hook")(tx, {
      subscriptionId,
      config: authorityConfig,
    }),
  );
  return { subscriptionId, loopId, ...revealSchema.parse(issued.revealOnce) };
}
async function subscription(id: string) {
  return must(
    (await db.select().from(projectSubscriptions).where(eq(projectSubscriptions.id, id)))[0],
    "Subscription",
  );
}
function request(
  secret: string,
  body = JSON.stringify(sample),
  cfg = config,
  extra: Record<string, string> = {},
) {
  const headers = new Headers({ "content-type": "application/json", ...extra });
  if (cfg.authMode === "static_header") headers.set(cfg.authHeaderName, secret);
  else {
    const ts = String(Math.floor(Date.now() / 1_000));
    if (cfg.timestampHeaderName && !headers.has(cfg.timestampHeaderName))
      headers.set(cfg.timestampHeaderName, ts);
    const signed = cfg.timestampHeaderName
      ? `${headers.get(cfg.timestampHeaderName) ?? ""}.${body}`
      : body;
    headers.set(
      cfg.authHeaderName,
      `sha256=${createHmac("sha256", secret).update(signed).digest("hex")}`,
    );
  }
  return new Request("http://localhost/api/hooks/w/test", { method: "POST", headers, body });
}
function post(endpointId: string, req: Request) {
  return POST(req, { params: Promise.resolve({ endpointId }) });
}
async function occurrence(id: string): Promise<NormalizedOccurrence> {
  const sub = await subscription(id);
  return normalizeWebhookOccurrence({
    subscription: sub,
    config,
    headers: new Headers(),
    rawBody: JSON.stringify(sample),
    payload: sample,
    receivedAt: new Date(),
  });
}

describe("inbound webhook HTTP", () => {
  it.each([false, true])(
    "contains route parameter failures without logging thrown payloads, non-Error=%s",
    async (nonError) => {
      const sentinel = "CONFIDENTIAL_ROUTE_PAYLOAD";
      const failure = nonError
        ? { params: [sentinel] }
        : new Error(sentinel, { cause: new Error(sentinel) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const parameters = vi.fn<() => Promise<{ endpointId: string }>>().mockRejectedValue(failure);
      const response = await POST(request("not-a-secret"), { params: parameters() });
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal_error" });
      expect(warn).toHaveBeenCalled();
      expect(
        inspect([warn.mock.calls, log.mock.calls, consoleError.mock.calls], { depth: null }),
      ).not.toContain(sentinel);
      expect(await db.select().from(integrationReceipts)).toEqual([]);
      expect(await db.select().from(integrationInbox)).toEqual([]);
      expect(await db.select().from(integrationInboxDeliveries)).toEqual([]);
    },
  );

  it("accepts 202, freezes the authenticated machine envelope and wakes only after commit", async () => {
    const hook = await seedWebhook();
    const response = await post(hook.endpointId, request(hook.secret));
    expect(response.status).toBe(202);
    const body = z
      .object({ occurrenceId: z.string(), duplicate: z.boolean() })
      .parse(await response.json());
    expect(body.duplicate).toBe(false);
    expect(body.occurrenceId).toBe(
      createHash("sha256").update(hook.subscriptionId).update(JSON.stringify(sample)).digest("hex"),
    );
    const normalized = must(
      (await db.select().from(integrationInbox))[0],
      "Persisted normalized occurrence",
    );
    expect(normalized.accountId).toBe(accountId);
    expect(normalized.connectionKey).toBe(`subscription:${hook.subscriptionId}`);
    expect(normalized.targetSubscriptionId).toBe(hook.subscriptionId);
    expect(normalized.envelope.provider).toBe("webhook");
    expect(normalized.envelope.actor.machine).toBe(true);
    expect(normalized.payload).toEqual(sample);
    expect(JSON.stringify(normalized)).not.toContain(hook.secret);
    expect(routingAdmission.wakeIntegrationRouting).toHaveBeenCalledOnce();
    const delivery = must(
      (await db.select().from(integrationInboxDeliveries))[0],
      "Persisted delivery",
    );
    await processIntegrationDelivery(db, delivery.id);
    expect((await db.select().from(integrationInboxDeliveries))[0]?.status).toBe("settled");
    expect((await db.select().from(integrationReceipts))[0]?.decision).toBe("ignored");

    expect(webhookProvider.eventTypes.request?.payloadSchemaFromSample).toBe(true);
    expect(webhookProvider.eventTypes.request?.supportsWorkOnTriggerHead).toBe(false);
    expect(
      webhookProvider.eventTypes.request?.payloadSchema(await subscription(hook.subscriptionId)),
    ).toEqual(schemas.payload);
  });

  it("materializes an authenticated webhook through a real processor pass and skips disabled creation", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    accountId = scaffold.accountId;
    projectId = scaffold.projectId;
    userId = scaffold.userId;
    const { runtimeId } = await createTestRuntime(db, {
      accountId: accountId,
      availableAdapters: [
        {
          id: "claude",
          name: "Claude",
          models: [
            { efforts: [], id: "sonnet" },
            { efforts: [], id: "opus" },
          ],
        },
      ],
    });

    const hook = await seedWebhook();
    const revisionId = randomUUID();
    const revision: LoopCreateRevisionConfig = {
      action: "create",
      title: "Alert {payload.level}",
      brief: "Inspect {payload.id}",
      content: "Investigate {payload.fingerprint}",
      product: "other",
      requirePlanApproval: false,
      validationEffort: "off",
      runDevServer: false,
      coordinatorAgentOverride: null,
      workerAgentOverrides: {},
      baseBranch: null,
      workOn: "new_branch",
      dedupeKeyTemplate: null,
      followups: {
        repeats: { enabled: false, message: "Repeat", max: 3 },
        replies: { enabled: false, message: "Reply" },
      },
      afterClose: { mode: "stop", ttlDays: 0 },
      channels: [],
      trigger: {
        provider: "webhook",
        connectionKey: `subscription:${hook.subscriptionId}`,
        eventTypes: ["request"],
        filter: {},
        conditions: [],
        payloadSchemas: { request: schemas.payload },
      },
    };
    await db.insert(projectLoopRevisions).values({
      id: revisionId,
      loopId: hook.loopId,
      projectId,
      revisionNumber: 1,
      action: "create",
      workflowId: scaffold.workflowId,
      runtimeId,

      runAsUserId: userId,
      workflowKind: "regular",
      createdBy: userId,
      config: revision,
    });
    await db
      .update(projectLoops)
      .set({ currentRevisionId: revisionId })
      .where(eq(projectLoops.id, hook.loopId));
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(202);
    const first = must((await db.select().from(integrationInboxDeliveries))[0], "Webhook delivery");
    await processIntegrationDelivery(db, first.id);
    const settled = must(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, first.id))
      )[0],
      "Settled webhook delivery",
    );
    expect(settled.decision).toBe("created");
    const task = must(
      (
        await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, must(settled.taskId, "Materialized task id")))
      )[0],
      "Webhook task",
    );
    expect(task.source).toBe("webhook");
    expect(task.createdBy).toBe(userId);
    expect(task.loopRevisionId).toBe(revisionId);
    expect(task.content).not.toContain("UNTRUSTED external data");
    expect(task.integrationProvenance?.content?.map((segment) => segment.text).join("")).toBe(
      task.content,
    );
    expect(task.content).toContain("alert");
    await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, hook.loopId));
    expect(
      (
        await post(
          hook.endpointId,
          request(hook.secret, '{"level":"error","id":"next","fingerprint":"new"}'),
        )
      ).status,
    ).toBe(202);
    const next = must(
      (await db.select().from(integrationInboxDeliveries)).find((item) => item.id !== first.id),
      "Disabled delivery",
    );
    await processIntegrationDelivery(db, next.id);
    const skipped = must(
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, next.id))
      )[0],
      "Skipped delivery",
    );
    expect(skipped.decision).toBe("ignored");
    expect(skipped.reason).toBe("loop_disabled");
  });

  it("replays duplicate occurrences and refuses conflicting hashes with 409", async () => {
    const cfg: WebhookConfig = {
      ...config,
      occurrenceIdSource: { kind: "header", value: "x-occurrence" },
    };
    const hook = await seedWebhook(cfg);
    expect(
      (
        await post(
          hook.endpointId,
          request(hook.secret, JSON.stringify(sample), cfg, { "x-occurrence": "same" }),
        )
      ).status,
    ).toBe(202);
    const replay = await post(
      hook.endpointId,
      request(hook.secret, JSON.stringify(sample), cfg, { "x-occurrence": "same" }),
    );
    expect(await replay.json()).toEqual({ occurrenceId: "same", duplicate: true });
    expect(
      (
        await post(
          hook.endpointId,
          request(hook.secret, '{"level":"warning"}', cfg, { "x-occurrence": "same" }),
        )
      ).status,
    ).toBe(409);
  });

  it("returns indistinguishable 404 bodies for unknown/deleted endpoints and always performs dummy crypto", async () => {
    const dummy = vi.spyOn(auth, "performWebhookDummyHmac");
    const hook = await seedWebhook();
    const unknown = await post(generateEndpointId(), request("wrong"));
    await db
      .update(projectLoops)
      .set({ deletedAt: new Date() })
      .where(eq(projectLoops.id, hook.loopId));
    const deleted = await post(hook.endpointId, request(hook.secret));
    expect(unknown.status).toBe(404);
    expect(deleted.status).toBe(404);
    expect(await unknown.json()).toEqual(await deleted.json());
    expect(dummy).toHaveBeenCalledTimes(2);
    expect(await db.select().from(integrationReceipts)).toHaveLength(0);
  });

  it("rotates endpoint and secret, returning 404 for the old URL and 401 for the old secret", async () => {
    const hook = await seedWebhook();
    const rotated = await db.transaction((tx) =>
      must(authority.rotateCredentials?.bind(authority), "Rotate hook")(tx, {
        subscriptionId: hook.subscriptionId,
      }),
    );
    const next = revealSchema.parse(rotated.revealOnce);
    expect(next.endpointId).not.toBe(hook.endpointId);
    expect(next.secret).not.toBe(hook.secret);
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(404);
    expect((await post(next.endpointId, request(hook.secret))).status).toBe(401);
    expect((await post(next.endpointId, request(next.secret))).status).toBe(202);
  });

  it("keeps a disabled loop's endpoint live", async () => {
    const hook = await seedWebhook();
    await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, hook.loopId));
    await db
      .update(projectSubscriptions)
      .set({ enabled: false })
      .where(eq(projectSubscriptions.id, hook.subscriptionId));
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(202);
    expect(await db.select().from(integrationInbox)).toHaveLength(1);
  });

  it.each<WebhookConfig>([
    config,
    { authMode: "hmac_sha256", authHeaderName: "x-signature" },
    { authMode: "hmac_sha256", authHeaderName: "x-signature", timestampHeaderName: "x-time" },
  ])("authenticates $authMode and refuses bad credentials before admission", async (cfg) => {
    const hook = await seedWebhook(cfg);
    expect(
      (await post(hook.endpointId, request("wrong", JSON.stringify(sample), cfg))).status,
    ).toBe(401);
    expect(await db.select().from(integrationReceipts)).toHaveLength(0);
    expect(
      (await post(hook.endpointId, request(hook.secret, JSON.stringify(sample), cfg))).status,
    ).toBe(202);
  });

  it("refuses stale, missing or malformed HMAC timestamps and invalid digests", async () => {
    const cfg: WebhookConfig = {
      authMode: "hmac_sha256",
      authHeaderName: "x-signature",
      timestampHeaderName: "x-time",
    };
    const hook = await seedWebhook(cfg);
    const old = String(Math.floor(Date.now() / 1_000) - 301);
    expect(
      (await post(hook.endpointId, request(hook.secret, "{}", cfg, { "x-time": old }))).status,
    ).toBe(401);
    for (const timestamp of ["invalid", "1.2"])
      expect(
        (await post(hook.endpointId, request(hook.secret, "{}", cfg, { "x-time": timestamp })))
          .status,
      ).toBe(401);
    const missing = request(hook.secret, "{}", cfg);
    missing.headers.delete("x-time");
    expect((await post(hook.endpointId, missing)).status).toBe(401);
    const bad = request(hook.secret, "{}", cfg);
    bad.headers.set("x-signature", "sha256=not-hex");
    expect((await post(hook.endpointId, bad)).status).toBe(401);
  });

  it("enforces declared and streamed body caps while accepting the exact byte boundary", async () => {
    const hook = await seedWebhook();
    const prefix = '{"padding":"';
    const suffix = '"}';
    const body =
      prefix + "x".repeat(INBOUND_WEBHOOK_MAX_BYTES - prefix.length - suffix.length) + suffix;
    expect((await post(hook.endpointId, request(hook.secret, body))).status).toBe(202);
    expect((await post(hook.endpointId, request(hook.secret, `${body} `))).status).toBe(413);
    const declared = request(hook.secret, "{}");
    declared.headers.set("content-length", String(INBOUND_WEBHOOK_MAX_BYTES + 1));
    expect((await post(hook.endpointId, declared)).status).toBe(413);
  });

  it("refuses malformed/deep/wide JSON and ignores braces/colons inside strings", async () => {
    const hook = await seedWebhook();
    for (const body of [
      "{broken",
      `${"[".repeat(33)}0${"]".repeat(33)}`,
      JSON.stringify(
        Object.fromEntries(Array.from({ length: 10_001 }, (_, i) => [`k${String(i)}`, i])),
      ),
    ])
      expect((await post(hook.endpointId, request(hook.secret, body))).status).toBe(400);
    expect(
      (
        await post(
          hook.endpointId,
          request(hook.secret, JSON.stringify({ text: `${"{[:".repeat(100)}\\\"` })),
        )
      ).status,
    ).toBe(202);
    expect(
      (await post(hook.endpointId, request(hook.secret, `${"[".repeat(32)}0${"]".repeat(32)}`)))
        .status,
    ).toBe(202);
  });

  it("rejects JSONB-invalid values and keys before any durable admission, accepting valid Unicode", async () => {
    const hook = await seedWebhook();
    for (const body of [
      '{"nested":{"text":"\\u0000"}}',
      '{"\\u0000":"key"}',
      '{"text":"\\ud800"}',
      '{"text":"\\udfff"}',
      '{"\\ud800":"key"}',
    ]) {
      const response = await post(hook.endpointId, request(hook.secret, body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_payload" });
    }
    expect(await db.select().from(integrationInbox)).toHaveLength(0);
    expect(await db.select().from(integrationReceipts)).toHaveLength(0);
    expect(await db.select().from(integrationInboxDeliveries)).toHaveLength(0);
    for (const value of ["😀", "\\u0000"])
      expect(
        (await post(hook.endpointId, request(hook.secret, JSON.stringify({ value })))).status,
      ).toBe(202);
  });

  it("guards normalized occurrence JSON before authority hooks and receipt writes", async () => {
    const hook = await seedWebhook();
    const normalized = await occurrence(hook.subscriptionId);
    const admitAuthority = vi.spyOn(authority, "admit");
    for (const invalid of [
      { ...normalized, payload: { "\u0000": "invalid key" } },
      { ...normalized, envelope: { ...normalized.envelope, text: "\ud800" } },
    ])
      await expect(
        db.transaction((tx) => routingAdmission.admitInboxOccurrence(tx, invalid)),
      ).rejects.toThrow("invalid_payload");
    expect(admitAuthority).not.toHaveBeenCalled();
    expect(await db.select().from(integrationReceipts)).toHaveLength(0);
    expect(await db.select().from(integrationInbox)).toHaveLength(0);
    expect(await db.select().from(integrationInboxDeliveries)).toHaveLength(0);
  });

  it.each(["lookup", "decrypt", "setup", "database"] as const)(
    "contains payload-bearing %s errors with a generic response and payload-free console arguments",
    async (stage) => {
      const hook = await seedWebhook();
      const sentinel = "CONFIDENTIAL_WEBHOOK_PAYLOAD";
      const error = Object.assign(new Error(sentinel, { cause: new Error(sentinel) }), {
        params: [sentinel],
        detail: sentinel,
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      if (stage === "lookup")
        vi.spyOn(db, "select").mockImplementationOnce(() => {
          throw error;
        });
      if (stage === "decrypt")
        vi.spyOn(webhookSecrets, "decryptWebhookSecret").mockImplementationOnce(() => {
          throw error;
        });
      if (stage === "setup")
        vi.spyOn(routingProviders, "ensureRoutingProviders").mockImplementationOnce(() => {
          throw error;
        });
      if (stage === "database") vi.spyOn(db, "transaction").mockRejectedValueOnce(error);
      const response = await handleInboundWebhook(request(hook.secret), hook.endpointId, db);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "internal_error" });
      expect(warn).toHaveBeenCalled();
      expect(
        inspect([warn.mock.calls, log.mock.calls, consoleError.mock.calls], { depth: null }),
      ).not.toContain(sentinel);
      expect(routingAdmission.wakeIntegrationRouting).not.toHaveBeenCalled();
    },
  );

  it("limits endpoint burst traffic and refills 60 tokens per minute", async () => {
    const hook = await seedWebhook();
    // The burst shares one instant: on a slow runner 20 posts outlast the
    // 1 s it takes to refill a token. Explicit clocks below pass through.
    const consume = rateLimit.consumeWebhookToken;
    const burstAt = Date.now();
    vi.spyOn(rateLimit, "consumeWebhookToken").mockImplementation(
      (endpointId: string, nowMs = burstAt) => consume(endpointId, nowMs),
    );
    for (let i = 0; i < 20; i++)
      expect((await post(hook.endpointId, request(hook.secret))).status).toBe(202);
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(429);
    resetWebhookRateLimitsForTests();
    for (let i = 0; i < 20; i++) expect(consumeWebhookToken(hook.endpointId, 0)).toBe(true);
    expect(consumeWebhookToken(hook.endpointId, 0)).toBe(false);
    expect(consumeWebhookToken(hook.endpointId, 999)).toBe(false);
    expect(consumeWebhookToken(hook.endpointId, 1_000)).toBe(true);
    expect(consumeWebhookToken(hook.endpointId, 1_000)).toBe(false);
  });

  it("returns 429 for a real full backlog but still replays existing occurrences", async () => {
    const hook = await seedWebhook();
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(202);
    const baseInbox = must((await db.select().from(integrationInbox))[0], "Base inbox");
    const baseReceipt = must((await db.select().from(integrationReceipts))[0], "Base receipt");
    const ids = Array.from({ length: 999 }, (_, index) => ({
      inboxId: randomUUID(),
      receiptId: randomUUID(),
      occurrenceId: `backlog-${String(index)}`,
    }));
    await db.transaction(async (tx) => {
      await tx.insert(integrationReceipts).values(
        ids.map((item) => ({
          ...baseReceipt,
          id: item.receiptId,
          occurrenceId: item.occurrenceId,
        })),
      );
      await tx
        .insert(integrationInbox)
        .values(
          ids.map((item) => ({ ...baseInbox, id: item.inboxId, occurrenceId: item.occurrenceId })),
        );
      await tx.insert(integrationInboxDeliveries).values(
        ids.map((item) => ({
          accountId,
          createProjectId: projectId,
          inboxId: item.inboxId,
          receiptId: item.receiptId,
        })),
      );
    });
    expect(await (await post(hook.endpointId, request(hook.secret))).json()).toHaveProperty(
      "duplicate",
      true,
    );
    vi.mocked(routingAdmission.wakeIntegrationRouting).mockClear();
    const response = await post(hook.endpointId, request(hook.secret, '{"id":"another"}'));
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "backlog_full" });
    expect(routingAdmission.wakeIntegrationRouting).not.toHaveBeenCalled();
    expect(await db.select().from(integrationReceipts)).toHaveLength(1_000);
  });

  it("uses a rendered single-line payload id or a configured header", async () => {
    const templateCfg: WebhookConfig = {
      ...config,
      occurrenceIdSource: { kind: "template", value: "{payload.id}" },
    };
    const templateHook = await seedWebhook(templateCfg);
    expect(
      await (
        await post(
          templateHook.endpointId,
          request(templateHook.secret, '{"id":"abc\\ndef"}', templateCfg),
        )
      ).json(),
    ).toEqual({ occurrenceId: "abcdef", duplicate: false });
    const headerCfg: WebhookConfig = {
      ...config,
      occurrenceIdSource: { kind: "header", value: "x-occurrence" },
    };
    const headerHook = await seedWebhook(headerCfg);
    expect(
      await (
        await post(
          headerHook.endpointId,
          request(headerHook.secret, "{}", headerCfg, { "x-occurrence": "from-header" }),
        )
      ).json(),
    ).toEqual({ occurrenceId: "from-header", duplicate: false });
    expect(
      (await post(headerHook.endpointId, request(headerHook.secret, "{}", headerCfg))).status,
    ).toBe(400);
    expect(
      (await post(templateHook.endpointId, request(templateHook.secret, "{}", templateCfg))).status,
    ).toBe(400);
  });

  it("refuses template ids over the limit instead of clipping them into a shared identity", async () => {
    const templateCfg: WebhookConfig = {
      ...config,
      occurrenceIdSource: { kind: "template", value: "{payload.id}" },
    };
    const hook = await seedWebhook(templateCfg);
    const prefix = "x".repeat(TEMPLATE_FIELD_LIMITS.occurrenceId);
    const receipts = (await db.select().from(integrationReceipts)).length;
    for (const suffix of ["a", "b"]) {
      const response = await post(
        hook.endpointId,
        request(hook.secret, JSON.stringify({ id: `${prefix}${suffix}` }), templateCfg),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_payload" });
    }
    expect(await db.select().from(integrationReceipts)).toHaveLength(receipts);
    expect(
      await (
        await post(
          hook.endpointId,
          request(hook.secret, JSON.stringify({ id: prefix }), templateCfg),
        )
      ).json(),
    ).toEqual({ occurrenceId: prefix, duplicate: false });
  });

  it("authenticates after root-key rotation and removal of the old key", async () => {
    vi.stubEnv("APP_SECRETS_KEYRING", `old:${"56".repeat(32)}`);
    const hook = await seedWebhook();
    vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)},old:${"56".repeat(32)}`);
    const check = await rotateAppSecrets(db, { check: true });
    expect(check.converged).toBe(false);
    const rotated = await rotateAppSecrets(db, { batchSize: 1 });
    expect(rotated.converged).toBe(true);
    expect(rotated.counts.find((count) => count.table === "project_subscriptions")).toMatchObject({
      column: "secret_ciphertext",
      rotated: 1,
      remaining: 0,
    });
    vi.stubEnv("APP_SECRETS_KEYRING", `new:${"78".repeat(32)}`);
    expect((await post(hook.endpointId, request(hook.secret))).status).toBe(202);
    expect(
      decryptWebhookSecret(
        hook.subscriptionId,
        must((await subscription(hook.subscriptionId)).secretCiphertext, "Ciphertext"),
      ),
    ).toBe(hook.secret);
  });
});

describe("webhook subscription authority", () => {
  it("admits at account/connection level without any project input, including disabled loops", async () => {
    const hook = await seedWebhook();
    await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, hook.loopId));
    await db
      .update(projectSubscriptions)
      .set({ enabled: false })
      .where(eq(projectSubscriptions.id, hook.subscriptionId));
    const normalized = await occurrence(hook.subscriptionId);
    expect(
      await db.transaction((tx) => authority.admit(tx, { occurrence: normalized, accountId })),
    ).toEqual({ frozen: { subscriptionId: hook.subscriptionId, secretRevision: 1 } });
    normalized.authorityEvidence = undefined;
    expect(
      await db.transaction((tx) => authority.admit(tx, { occurrence: normalized, accountId })),
    ).toEqual({ refused: "webhook_unauthenticated" });
  });

  it("refuses a foreign account, noncanonical identity or rotated evidence", async () => {
    const hook = await seedWebhook();
    const normalized = await occurrence(hook.subscriptionId);
    expect(
      await db.transaction((tx) =>
        authority.admit(tx, { occurrence: normalized, accountId: "foreign" }),
      ),
    ).toEqual({ refused: "connection_foreign_account" });
    expect(
      await db.transaction((tx) =>
        authority.admit(tx, { occurrence: { ...normalized, connectionKey: "wrong" }, accountId }),
      ),
    ).toEqual({ refused: "connection_user_mismatch" });
    await db.transaction((tx) =>
      must(authority.rotateCredentials?.bind(authority), "Rotate hook")(tx, {
        subscriptionId: hook.subscriptionId,
      }),
    );
    expect(
      await db.transaction((tx) => authority.admit(tx, { occurrence: normalized, accountId })),
    ).toEqual({ refused: "webhook_credentials_rotated" });
  });

  it("validates headers, account/project ownership and occurrence paths", async () => {
    const hook = await seedWebhook();
    const validate = (candidate: JsonObject, pid = projectId) =>
      db.transaction((tx) =>
        authority.validateSubscriptionConfig(tx, {
          provider: "webhook",
          accountId,
          projectId: pid,
          subscriptionId: hook.subscriptionId,
          config: candidate,
          stage: "publish",
          placeholderContext: schemas,
        }),
      );
    expect(await validate({ ...config, authHeaderName: "bad header" })).toEqual({
      refused: "invalid_webhook_config",
    });
    const otherProjectId = randomUUID();
    await db.insert(projects).values({ id: otherProjectId, accountId, slug: otherProjectId });
    expect(await validate(config, otherProjectId)).toEqual({ refused: "connection_unbound" });
    const otherAccount = randomUUID();
    const foreignProjectId = randomUUID();
    await db
      .insert(accounts)
      .values({ id: otherAccount, slug: otherAccount, createdAt: new Date() });
    await db
      .insert(projects)
      .values({ id: foreignProjectId, accountId: otherAccount, slug: foreignProjectId });
    expect(await validate(config, foreignProjectId)).toEqual({ refused: "connection_unbound" });
    expect(
      await validate({
        ...config,
        occurrenceIdSource: { kind: "template", value: "{payload.unknown}" },
      }),
    ).toEqual({ refused: "invalid_occurrence_id_source" });
    expect(
      await validate({
        ...config,
        occurrenceIdSource: { kind: "template", value: "{event.type}" },
      }),
    ).toEqual({ refused: "invalid_occurrence_id_source" });
    expect(await validate({ ...config, authHeaderName: "X-Hook-Secret" })).toEqual({
      ok: true,
      normalized: config,
      connectionKey: `subscription:${hook.subscriptionId}`,
    });
    expect(
      webhookConfigSchema.safeParse({ ...config, timestampHeaderName: "x-time" }).success,
    ).toBe(false);
    expect(
      webhookConfigSchema.safeParse({
        ...config,
        occurrenceIdSource: { kind: "header", value: "bad header" },
      }).success,
    ).toBe(false);
  });

  it("never reveals stored credentials twice and redacts non-config data", async () => {
    const hook = await seedWebhook();
    expect(hook.endpointId).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(Buffer.from(hook.secret, "base64url")).toHaveLength(32);
    const again = await db.transaction((tx) =>
      must(authority.onSubscriptionCreated?.bind(authority), "Create hook")(tx, {
        subscriptionId: hook.subscriptionId,
        config,
      }),
    );
    expect(again).toEqual({});
    expect(authority.redactConfig(config)).toEqual(config);
    expect(
      JSON.stringify(
        authority.redactConfig({ ...config, secret: hook.secret, secretCiphertext: "hidden" }),
      ),
    ).not.toContain(hook.secret);
    const stored = await subscription(hook.subscriptionId);
    expect(stored.secretRevision).toBe(1);
    expect(stored.secretCiphertext).toMatch(/^as1\./);
    expect(JSON.stringify(stored)).not.toContain(hook.secret);
    expect(() =>
      decryptWebhookSecret(randomUUID(), must(stored.secretCiphertext, "Ciphertext")),
    ).toThrow();
    expect(encryptWebhookSecret(hook.subscriptionId, hook.secret)).not.toBe(
      stored.secretCiphertext,
    );
  });

  it("locks the actual destination and refuses stale secretRevision, foreign projects and deletion", async () => {
    const hook = await seedWebhook();
    const frozen = { subscriptionId: hook.subscriptionId, secretRevision: 1 };
    const check = (pid: string, snap = frozen) =>
      db.transaction((tx) =>
        authority.lockForDestination(tx, {
          accountId,
          frozen: snap,
          projectId: pid,
          stage: "create",
        }),
      );
    expect(await check(projectId)).toEqual({ ok: true });
    expect(await check("foreign-project")).toEqual({ refused: "destination_access_revoked" });
    expect(await check(projectId, { ...frozen, secretRevision: 2 })).toEqual({
      refused: "destination_access_revoked",
    });
    expect(
      await db.transaction((tx) =>
        authority.testMatchAuthority(tx, {
          accountId,
          projectId,
          subscriptionId: hook.subscriptionId,
          config,
        }),
      ),
    ).toEqual({
      ok: true,
      accessTarget: {
        kind: "webhook_subscription",
        frozen: { subscriptionId: hook.subscriptionId, secretRevision: 1 },
      },
    });
    await db
      .update(projectLoops)
      .set({ deletedAt: new Date() })
      .where(eq(projectLoops.id, hook.loopId));
    expect(await check(projectId)).toEqual({ refused: "destination_access_revoked" });
    expect(
      await db.transaction((tx) =>
        authority.testMatchAuthority(tx, {
          accountId,
          projectId,
          subscriptionId: hook.subscriptionId,
          config,
        }),
      ),
    ).toEqual({ refused: "connection_unbound" });
  });
});

describe("inbound folded external preflight", () => {
  it("folds admission and processor observation into existing statements without ledger DML", async () => {
    const { instrumentPgliteStatements } = await import("../helpers/db");
    const { createSqlStatementCounter } = await import("../helpers/sql-budget");
    const hook = await seedWebhook();
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      counter.reset();
      const response = await handleInboundWebhook(request(hook.secret), hook.endpointId, db);
      expect(response.status).toBe(202);
      const admissionQueries = [...counter.queries];
      const ledgerQueries = admissionQueries.filter((entry) =>
        entry.sql.includes("external_failure_causes"),
      );
      expect(ledgerQueries).toHaveLength(1);
      expect(ledgerQueries[0]?.sql).toMatch(/insert into "integration_inbox_deliveries"/i);
      const delivery = must((await db.select().from(integrationInboxDeliveries))[0], "Delivery");
      counter.reset();
      await processIntegrationDelivery(db, delivery.id);
      expect(
        counter.queries.filter((entry) =>
          /(?:insert into|update|delete from) "external_failure_/i.test(entry.sql),
        ),
      ).toEqual([]);
      expect(
        counter.queries
          .filter((entry) => entry.sql.includes("external_failure_causes"))
          .every((entry) => entry.sql.includes("integration_inbox")),
      ).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("forge inbound provider statement budgets", () => {
  it("admits each reached PR/tag/permission operation in one read through the lazy client", async () => {
    const { instrumentPgliteStatements } = await import("../helpers/db");
    const { createSqlStatementCounter } = await import("../helpers/sql-budget");
    const { forgeAuthority, fakeForgeClient } = await import("../helpers/forge-routing");
    const { inboundForgeClient, ensureInboundFailureRegistry } =
      await import("@/server/integrations/routing/external-failure");
    ensureInboundFailureRegistry();
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      const factory = vi.fn(() => Promise.resolve(fakeForgeClient()));
      const frozen = { ...forgeAuthority(), accountId, config: { via: "pat" as const, projectId } };
      const client = inboundForgeClient(db, frozen, factory);
      const operations = [
        () => client.getPullRequestTarget({ number: 1 }),
        () => client.listOpenPullRequestsByHead({ headBranch: "topic" }),
        () => client.resolveTagCommit({ tag: "v1" }),
        () =>
          client.getCollaboratorPermission({
            expectedRepositoryId: "7",
            login: "alice",
            userId: "1",
          }),
        () => client.getMemberAccessLevel({ expectedRepositoryId: "7", userId: "1" }),
      ];
      for (const run of operations) {
        counter.reset();
        await run();
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          rollbacks: 0,
          savepoints: 0,
          releases: 0,
        });
      }
      expect(factory).toHaveBeenCalledOnce();
    } finally {
      restore();
    }
  });
});
