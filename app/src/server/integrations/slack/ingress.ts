import { slackRoutingClientFactory } from "./routing-provider";
import { replicaTransport } from "@/server/replica";
import type { ReplicaTransport } from "@/server/replica/transport";
import { isOwnSlackMessage } from "./echo";
import { isSlackBotMessage, toSlackMessage } from "./client";
import { handleSlackDmChildInteractivity } from "./dm-child-interactivity";
import { prepareInboxAdmissionAccount } from "@/server/integrations/routing/admission";
import { dispatchSlackAccountEvent } from "./account-event-registry";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { isJsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  admitInboxOccurrence,
  wakeIntegrationRouting,
  IntegrationAdmissionRefused,
} from "../routing/admission";
import { logRoutingDiagnostic } from "../routing/diagnostics";
import { normalizeSlackEvent, SLACK_ROUTED_STATE_EVENTS } from "./normalize";
import {
  asSlackAccountIntegration,
  type SlackAccountIntegrationRow,
  type AccountSlackClientFactory,
} from "./client";
import {
  isSlackNavigationPress,
  normalizeSlackPress,
  slackPressContext,
  slackDmChildPayload,
} from "./press-normalize";
import { processSlackPressInline, respondToSlackPress } from "./press-response";
import { dispatchSlackEntityDetails } from "./entity-details-registry";
import { loadSlackAccountIntegration, recordSlackInboundTelemetry } from "./provider-storage";

const SIGNATURE_WINDOW_SECONDS = 5 * 60;
const DEDUPE_TTL_MS = 25 * 60 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 50_000;
const SHARED_DEDUPE_PREFIX = "slack-dedupe:v1:";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 5_000;

export type SlackAfter = (work: () => void | Promise<void>) => void;

export interface SlackDedupeOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  /** Shares reservations across replicas while its Redis is ready; absent means per-process only. */
  transport?: () => ReplicaTransport;
}

export class SlackDedupeStore {
  private readonly entriesByIntegration = new Map<string, Map<string, number>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly transport: (() => ReplicaTransport) | undefined;
  constructor(options: SlackDedupeOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEDUPE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEDUPE_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
    this.transport = options.transport;
  }

  /**
   * Checks and reserves every key: first in this process's map, in one
   * synchronous turn, then in Redis with SET NX so one replica wins a
   * redelivery. While Redis is not ready or a command fails there is no
   * shared dedupe and the event is processed.
   *
   * This cache is best-effort. Task creation, agent spawn, and outbound
   * `chat.postMessage` must each carry a durable idempotency key derived from
   * `event_id` at the point of write; they must not rely on this store. A
   * delivery after the TTL or during a Redis outage can be processed again.
   */
  async reserve(integrationId: string, keys: readonly string[]): Promise<boolean> {
    const now = this.now();
    const entries = this.entriesByIntegration.get(integrationId) ?? new Map<string, number>();
    this.entriesByIntegration.set(integrationId, entries);
    this.prune(entries, now);
    if (keys.some((key) => (entries.get(key) ?? 0) > now)) return false;
    const expiresAt = now + this.ttlMs;
    for (const key of keys) entries.set(key, expiresAt);
    this.enforceCap(entries);
    return this.reserveShared(keys);
  }

  private async reserveShared(keys: readonly string[]): Promise<boolean> {
    const transport = this.transport?.();
    const io = transport?.io;
    if (!io || !transport.isReady) return true;
    try {
      const won = await Promise.all(
        keys.map((key) => io.compare(`${SHARED_DEDUPE_PREFIX}${key}`, null, "1", this.ttlMs)),
      );
      return won.every(Boolean);
    } catch {
      return true;
    }
  }

  has(integrationId: string, key: string): boolean {
    return (this.entriesByIntegration.get(integrationId)?.get(key) ?? 0) > this.now();
  }

  sizeFor(integrationId: string): number {
    const entries = this.entriesByIntegration.get(integrationId);
    if (!entries) return 0;
    this.prune(entries, this.now());
    return entries.size;
  }

  private prune(entries: Map<string, number>, now: number): void {
    // TTLs are inserted in non-decreasing order. Stop at the first live entry
    // instead of scanning the whole per-integration cap on every event.
    for (const [key, expiresAt] of entries) {
      if (expiresAt > now) break;
      entries.delete(key);
    }
  }

  private enforceCap(entries: Map<string, number>): void {
    while (entries.size > this.maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest == null) break;
      entries.delete(oldest);
    }
  }
}

const dedupe = new SlackDedupeStore({ transport: replicaTransport });

async function refreshVerifiedIntegration(
  db: AppDb,
  expected: SlackAccountIntegrationRow,
): Promise<SlackAccountIntegrationRow | null> {
  const current = await resolveSlackIntegration(db, expected.id);
  return current &&
    current.accountId === expected.accountId &&
    current.lifecycleRevision === expected.lifecycleRevision &&
    current.accessRevision === expected.accessRevision &&
    current.externalWorkspaceId === expected.externalWorkspaceId &&
    current.appId === expected.appId
    ? current
    : null;
}

export async function resolveSlackIntegration(
  db: AppDb,
  integrationId: string,
  options: { allowInactive?: boolean } = {},
): Promise<SlackAccountIntegrationRow | null> {
  const runtime = await loadSlackAccountIntegration(db, integrationId);
  if (!runtime) return null;
  if (
    !options.allowInactive &&
    (runtime.disabledAt !== null ||
      runtime.healthCheckedAt === null ||
      runtime.healthError !== null)
  )
    return null;
  return asSlackAccountIntegration(runtime);
}

export function verifySlackSignature(args: {
  rawBody: string;
  timestamp: string | null;
  signature: string | null;
  signingSecret: string;
  nowSeconds?: number;
}): boolean {
  const timestamp = args.timestamp;
  const signature = args.signature;
  if (
    !timestamp ||
    !/^\d+$/.test(timestamp) ||
    !signature ||
    !/^v0=[a-f0-9]{64}$/.test(signature)
  ) {
    return false;
  }
  const timestampSeconds = Number(timestamp);
  const nowSeconds = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (
    !Number.isSafeInteger(timestampSeconds) ||
    Math.abs(nowSeconds - timestampSeconds) > SIGNATURE_WINDOW_SECONDS
  ) {
    return false;
  }
  const expected = `v0=${createHmac("sha256", args.signingSecret)
    .update(`v0:${timestamp}:${args.rawBody}`, "utf8")
    .digest("hex")}`;
  return timingSafeEqual(Buffer.from(expected, "ascii"), Buffer.from(signature, "ascii"));
}

function parseObject(raw: string): JsonObject | null {
  try {
    const value = JSON.parse(raw) as JsonValue;
    return isJsonObject(value) ? value : null;
  } catch {
    return null;
  }
}

function unauthorized(): Response {
  return new Response("unauthorized", { status: 401 });
}

class SlackBodyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readSlackBody(request: Request, expectedType: string): Promise<string> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== expectedType) throw new SlackBodyError(415, "unsupported media type");

  const declaredLength = request.headers.get("content-length");
  if (declaredLength != null) {
    if (!/^\d+$/.test(declaredLength)) throw new SlackBodyError(400, "invalid content length");
    if (Number(declaredLength) > MAX_BODY_BYTES) throw new SlackBodyError(413, "payload too large");
  }

  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline = Date.now() + BODY_READ_TIMEOUT_MS;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SlackBodyError(408, "request timeout");
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const read = await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            reject(new SlackBodyError(408, "request timeout"));
          }, remaining);
        }),
      ]).finally(() => {
        clearTimeout(timeout);
      });
      if (read.done) break;
      size += read.value.byteLength;
      if (size > MAX_BODY_BYTES) throw new SlackBodyError(413, "payload too large");
      chunks.push(read.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SlackBodyError(400, "invalid utf-8");
  }
}

function ok(body = ""): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export interface SlackCompletionObserver {
  before(): Promise<void>;
  complete(failed: boolean): void | Promise<void>;
}

function safeDetached(
  after: SlackAfter,
  _label: string,
  work: () => Promise<void>,
  observer?: SlackCompletionObserver,
): void {
  after(async () => {
    let failed = false;
    try {
      await observer?.before();
      await work();
    } catch {
      failed = true;
      logRoutingDiagnostic({
        stage: "processor",
        code: "unexpected_failure",
        reason: "ingress_failed",
      });
    } finally {
      await observer?.complete(failed);
    }
  });
}

function stringField(obj: JsonObject, key: string): string | null {
  return typeof obj[key] === "string" ? obj[key] : null;
}

function payloadWorkspace(payload: JsonObject): string | null {
  const direct = stringField(payload, "team_id");
  if (direct) return direct;
  const team = payload.team != null && isJsonObject(payload.team) ? payload.team : null;
  return team ? stringField(team, "id") : null;
}

function belongsToIntegration(
  payload: JsonObject,
  integration: SlackAccountIntegrationRow,
  opts: { requireWorkspace: boolean; requireAppId: boolean },
): boolean {
  const workspace = payloadWorkspace(payload);
  if (workspace == null) return !opts.requireWorkspace;
  if (workspace !== integration.externalWorkspaceId) return false;
  const appId = stringField(payload, "api_app_id");
  if (appId == null) return !opts.requireAppId;
  return integration.appId == null || appId === integration.appId;
}

/** Best-effort dedupe for callbacks that remain outside the durable inbox. */
function messageDedupeKey(
  integration: SlackAccountIntegrationRow,
  payload: JsonObject,
): string | null {
  const event = payload.event != null && isJsonObject(payload.event) ? payload.event : null;
  const eventType = event ? stringField(event, "type") : null;
  const channel = event ? stringField(event, "channel") : null;
  const ts = event ? stringField(event, "ts") : null;
  const workspace = stringField(payload, "team_id") ?? integration.externalWorkspaceId;
  return eventType && channel && ts
    ? `message:${integration.id}:${workspace}:${eventType}:${channel}:${ts}`
    : null;
}

/**
 * Slack's `event_time` is a top-level, whole-second Unix timestamp present on
 * every `event_callback` envelope regardless of inner event type — unlike the
 * inner `event.event_ts`, which is only parsed today for `message_changed`/
 * `message_deleted` (`message-revisions.ts`) and is absent on several
 * subscribed types (e.g. `team_join`). A missing or implausible value must
 * degrade to the ingress arrival clock, never throw — this feeds a best-effort
 * health signal, not a correctness-critical path.
 */
const EVENT_TIME_MIN_SECONDS = 946_684_800; // 2000-01-01 — anything before this is a misparse.
const EVENT_TIME_MAX_SECONDS = 4_102_444_800; // 2100-01-01 — generous upper bound.

function parseEventTime(payload: JsonObject, fallback: Date): Date {
  const raw = payload.event_time;
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < EVENT_TIME_MIN_SECONDS ||
    raw > EVENT_TIME_MAX_SECONDS
  ) {
    return fallback;
  }
  return new Date(raw * 1000);
}

/**
 * Durable, integration-scoped proof that Slack delivered a verified event —
 * independent of `auth.test`, which only proves the token works. Fenced and
 * monotonic: `lastInboundEventAt` never moves backwards, because Slack retries
 * can redeliver an older event after a newer one already landed. A zero-row
 * result under the monotonic half of this WHERE is a legitimate no-op (the
 * redelivered event is older than what is already recorded) — NOT evidence
 * the integration vanished, which is why the predicate is `id + accountId`
 * plus the monotonic guard rather than `id` alone.
 *
 * Also fenced to the `lifecycleRevision` captured when `integration` was
 * RESOLVED, at the top of `handleSlackEventsRequest` — before the ack, before
 * this runs detached. Any operation that can enable or disable a binding
 * (rotation, disconnect, uninstall/revoke) advances that revision. Without
 * this fence, a callback signed and verified against the OLD signing secret
 * but still in flight in the detached path could land AFTER a rotation and
 * write an observation that reads as proof the NEW credentials work — it
 * proves nothing about them. A zero-row result under this half is the same
 * kind of legitimate no-op as the monotonic guard above: the binding's
 * lifecycle moved on between resolution and this write, not that the
 * integration vanished.
 *
 * Called only after signature verification succeeds (an unauthenticated
 * request must never mutate binding state) and guarded independently by the
 * caller with `.catch(() => undefined)` — a failure here must never abort
 * routing of an already-verified, already-acked event.
 */
async function recordInboundEvent(
  db: AppDb,
  integration: SlackAccountIntegrationRow,
  payload: JsonObject,
  fallbackNow: Date,
): Promise<void> {
  const event = payload.event != null && isJsonObject(payload.event) ? payload.event : null;
  const eventType = event ? stringField(event, "type") : null;
  if (!eventType) return;
  const channelId = event ? stringField(event, "channel") : null;
  const at = parseEventTime(payload, fallbackNow);
  await recordSlackInboundTelemetry(
    db,
    {
      accountIntegrationId: integration.id,
      accountId: integration.accountId,
      lifecycleRevision: integration.lifecycleRevision,
      accessRevision: integration.accessRevision,
    },
    { at, eventType, channelId },
  );
}

export interface SlackIngressDeps {
  pressClientFactory?: AccountSlackClientFactory;
  pressBudgetMs?: number;
  interactivityCompletion?: SlackCompletionObserver;
  db: AppDb;
  after: SlackAfter;
  dedupe?: SlackDedupeStore;
  nowSeconds?: number;
}

async function handleSlackEventsRequestInternal(
  request: Request,
  integrationId: string,
  deps: SlackIngressDeps,
): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await readSlackBody(request, "application/json");
  } catch (error) {
    if (error instanceof SlackBodyError)
      return new Response(error.message, { status: error.status });
    throw error;
  }
  const integration = await resolveSlackIntegration(deps.db, integrationId, {
    allowInactive: true,
  });
  if (
    !integration ||
    !verifySlackSignature({
      rawBody,
      timestamp: request.headers.get("x-slack-request-timestamp"),
      signature: request.headers.get("x-slack-signature"),
      signingSecret: integration.signingSecret,
      nowSeconds: deps.nowSeconds,
    })
  )
    return unauthorized();

  const payload = parseObject(rawBody);
  if (!payload) return ok();
  const type = stringField(payload, "type");
  if (
    !belongsToIntegration(payload, integration, {
      requireWorkspace: type === "event_callback" || type === "app_rate_limited",
      requireAppId: type === "event_callback" || type === "app_rate_limited",
    })
  )
    return ok();
  const event = payload.event != null && isJsonObject(payload.event) ? payload.event : null;
  const isState =
    type === "app_rate_limited" ||
    (typeof event?.type === "string" && SLACK_ROUTED_STATE_EVENTS.has(event.type));
  if (
    !isState &&
    (integration.disabledAt !== null ||
      integration.healthCheckedAt === null ||
      integration.healthError !== null)
  )
    return unauthorized();
  if (type === "url_verification") return ok(stringField(payload, "challenge") ?? "");
  if (type !== "event_callback" && type !== "app_rate_limited") return ok();

  // `link_shared` is durable demand: ACK only after its inbox admission commits.
  if (
    isState ||
    event?.type === "message" ||
    event?.type === "app_mention" ||
    event?.type === "link_shared"
  ) {
    try {
      await admitSlackRoutingEvent(
        deps.db,
        integration,
        payload,
        new Date((deps.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000),
      );
    } catch (error) {
      if (error instanceof IntegrationAdmissionRefused) {
        if (error.reason === "backlog_full") return new Response("retry", { status: 429 });
        return ok();
      }
      throw error;
    }
    safeDetached(deps.after, "inbound telemetry", async () => {
      const fallbackNow = new Date((deps.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000);
      await recordInboundEvent(deps.db, integration, payload, fallbackNow);
    });
    return ok();
  }
  safeDetached(deps.after, "event processor", async () => {
    const current = await refreshVerifiedIntegration(deps.db, integration);
    if (!current) return;
    const eventId = stringField(payload, "event_id");
    if (!eventId) return;
    const keys = [`event:${current.id}:${eventId}`];
    const messageKey = messageDedupeKey(current, payload);
    if (messageKey) keys.push(messageKey);
    if (!(await (deps.dedupe ?? dedupe).reserve(current.id, keys))) return;
    // Telemetry cannot abort an already verified retained callback.
    const fallbackNow = new Date((deps.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000);
    await recordInboundEvent(deps.db, current, payload, fallbackNow).catch(() => undefined);
    const retainedEvent =
      payload.event != null && isJsonObject(payload.event) ? payload.event : null;
    if (retainedEvent?.type === "entity_details_requested") {
      await dispatchSlackEntityDetails(deps.db, current, retainedEvent, deps.pressClientFactory);
      return;
    }
    if (
      retainedEvent &&
      (await dispatchSlackAccountEvent(deps.db, current, retainedEvent, {
        ...(deps.pressClientFactory ? { clientFactory: deps.pressClientFactory } : {}),
        now: () => fallbackNow,
      }))
    )
      return;
  });
  return ok();
}

const botPrincipals = new Map<string, { userId: string | undefined; expiresAt: number }>();

/** Commit authenticated provider events through the durable core admission boundary. */
export async function admitSlackRoutingEvent(
  db: AppDb,
  integration: SlackAccountIntegrationRow,
  payload: JsonObject,
  receivedAt?: Date,
): Promise<void> {
  const initial = normalizeSlackEvent({ integration, payload, receivedAt });
  if (!initial) return;
  const event = payload.event != null && isJsonObject(payload.event) ? payload.event : {};
  // Admission uses only installation-owned identity; credential discovery belongs to workers.
  const selfIdentity = {
    botId: integration.botId,
    botUserId: integration.botUserId,
    appId: integration.appId,
  };
  let botPrincipalUserId: string | undefined;
  if (initial.eventClass !== "provider_state_fact" && !initial.envelope.ignoredReason) {
    const raw =
      event.subtype === "message_deleted"
        ? event.previous_message
        : event.subtype === "message_changed"
          ? event.message
          : event;
    const message = raw != null && isJsonObject(raw) ? raw : {};
    if (
      // Without a stored bot id an unidentified persona could be our own echo.
      integration.botId &&
      isSlackBotMessage(toSlackMessage(message)) &&
      !isOwnSlackMessage(toSlackMessage(message), selfIdentity)
    ) {
      if (typeof message.user === "string" && message.user) botPrincipalUserId = message.user;
      else if (typeof message.bot_id === "string") {
        const key = JSON.stringify([
          integration.id,
          integration.lifecycleRevision,
          integration.externalWorkspaceId,
          message.bot_id,
        ]);
        const cached = botPrincipals.get(key);
        if (cached && cached.expiresAt > Date.now()) botPrincipalUserId = cached.userId;
        else {
          try {
            const bot = await slackRoutingClientFactory(integration).botsInfo(message.bot_id, {
              signal: AbortSignal.timeout(1_000),
            });
            if (bot.id !== message.bot_id) throw new Error("slack_bot_identity_mismatch");
            botPrincipalUserId = bot.user_id?.length ? bot.user_id : undefined;
          } catch {
            // Unresolved foreign/classic bots remain passive, never blocking authenticated input.
          }
          if (botPrincipals.size >= 50_000) {
            const oldest = botPrincipals.keys().next().value;
            if (oldest) botPrincipals.delete(oldest);
          }
          botPrincipals.set(key, {
            userId: botPrincipalUserId,
            expiresAt: Date.now() + 60 * 60_000,
          });
        }
      }
    }
  }
  const occurrence = normalizeSlackEvent({
    integration,
    payload,
    receivedAt,
    selfIdentity,
    botPrincipalUserId,
  });
  if (!occurrence) return;
  const admitted = await db.transaction(async (tx) => {
    await prepareInboxAdmissionAccount(tx, occurrence.accountId);
    return admitInboxOccurrence(tx, occurrence);
  });
  if (admitted.conflict) throw new IntegrationAdmissionRefused("payload_conflict");
  wakeIntegrationRouting(db);
}

/** Prevent framework diagnostics from inspecting provider payloads or thrown values. */
export async function handleSlackEventsRequest(
  request: Request,
  integrationId: string,
  deps: SlackIngressDeps,
): Promise<Response> {
  try {
    return await handleSlackEventsRequestInternal(request, integrationId, deps);
  } catch {
    logRoutingDiagnostic({
      stage: "processor",
      code: "unexpected_failure",
      reason: "ingress_failed",
    });
    return new Response("retry", { status: 500 });
  }
}

export async function handleSlackInteractivityRequest(
  request: Request,
  integrationId: string,
  deps: SlackIngressDeps,
): Promise<Response> {
  let rawBody: string;
  try {
    rawBody = await readSlackBody(request, "application/x-www-form-urlencoded");
  } catch (error) {
    if (error instanceof SlackBodyError)
      return new Response(error.message, { status: error.status });
    throw error;
  }
  const integration = await resolveSlackIntegration(deps.db, integrationId);
  if (
    !integration ||
    !verifySlackSignature({
      rawBody,
      timestamp: request.headers.get("x-slack-request-timestamp"),
      signature: request.headers.get("x-slack-signature"),
      signingSecret: integration.signingSecret,
      nowSeconds: deps.nowSeconds,
    })
  )
    return unauthorized();

  const encodedPayload = new URLSearchParams(rawBody).get("payload");
  const payload = encodedPayload ? parseObject(encodedPayload) : null;
  if (!payload) return ok();
  if (!belongsToIntegration(payload, integration, { requireWorkspace: true, requireAppId: true })) {
    return ok();
  }
  const press = normalizeSlackPress(integration, payload);
  if (!press) {
    if (isSlackNavigationPress(payload)) return ok();
    const child = slackDmChildPayload(payload);
    if (child) {
      safeDetached(
        deps.after,
        "identity onboarding",
        async () => {
          const current = await refreshVerifiedIntegration(deps.db, integration);
          if (current)
            await handleSlackDmChildInteractivity(
              { db: deps.db, accountClientFactory: deps.pressClientFactory },
              { integration: current, payload: child },
            );
        },
        deps.interactivityCompletion,
      );
      return ok();
    }
    const transient = slackPressContext(payload);
    if (transient)
      await respondToSlackPress(
        integration,
        transient,
        { decision: "refused", reason: "invalid_capability" },
        { clientFactory: deps.pressClientFactory },
      );
    return ok();
  }
  await processSlackPressInline(deps.db, integration, press, {
    clientFactory: deps.pressClientFactory,
    budgetMs: deps.pressBudgetMs,
    after: (work) => {
      safeDetached(deps.after, "capability completion", work, deps.interactivityCompletion);
    },
  });
  return ok();
}
