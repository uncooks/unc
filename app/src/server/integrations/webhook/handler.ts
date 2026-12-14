import { prepareInboxAdmissionAccount } from "@/server/integrations/routing/admission";
import { assertJsonbSafe } from "../routing/jsonb-safe";
import { logRoutingDiagnostic } from "../routing/diagnostics";
import { and, eq, isNull } from "drizzle-orm";
import { jsonValueSchema } from "@/lib/json-value";
import { BoundedBodyError, readBoundedRequestBody } from "@/server/api/bounded-body";
import { getDb, type AppDb } from "@/server/db/client";
import { projectSubscriptions, projectLoops } from "@/server/db/schema";
import {
  admitInboxOccurrence,
  IntegrationAdmissionRefused,
  wakeIntegrationRouting,
} from "../routing/admission";
import { authenticateWebhook, performWebhookDummyHmac, webhookConfigSchema } from "./auth";
import { consumeWebhookToken } from "./rate-limit";
import { decryptWebhookSecret } from "./secrets";
import { normalizeWebhookOccurrence } from "./provider";

export const INBOUND_WEBHOOK_MAX_BYTES = 256 * 1024;

function reply(status: number, body: Record<string, string | boolean>): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...(status === 429 ? { "retry-after": "1" } : {}) },
  });
}

/** Check bounds before recursive JSON validation, without interpreting string contents. */
function parseWebhookPayload(rawBody: string) {
  let depth = 0;
  let keys = 0;
  let quoted = false;
  let escaped = false;
  for (const char of rawBody) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      if (++depth > 32) throw new Error("JSON too deep");
    } else if (char === "}" || char === "]") depth--;
    else if (char === ":" && ++keys > 10_000) throw new Error("Too many JSON keys");
  }
  const payload = jsonValueSchema.parse(JSON.parse(rawBody));
  assertJsonbSafe(payload);
  return payload;
}

/** Authentication precedes every durable write; routing and backlog admission belong to core. */
async function admitInboundWebhook(
  request: Request,
  endpointId: string,
  db: AppDb,
): Promise<Response> {
  const receivedAt = new Date();
  performWebhookDummyHmac();
  const [row] = await db
    .select({ subscription: projectSubscriptions })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectSubscriptions.endpointId, endpointId),
        eq(projectSubscriptions.provider, "webhook"),
        eq(projectSubscriptions.authorityKind, "webhook_subscription"),
        isNull(projectLoops.deletedAt),
      ),
    )
    .limit(1);
  const subscription = row?.subscription;
  if (!subscription?.secretCiphertext) return reply(404, { error: "not_found" });
  if (!consumeWebhookToken(endpointId)) return reply(429, { error: "rate_limited" });
  let rawBody: string;
  try {
    rawBody = await readBoundedRequestBody(request, {
      maxBytes: INBOUND_WEBHOOK_MAX_BYTES,
      timeoutMs: 10_000,
    });
  } catch (error) {
    if (error instanceof BoundedBodyError)
      return reply(error.reason === "too_large" ? 413 : 400, { error: "invalid_body" });
    throw error;
  }
  const parsedConfig = webhookConfigSchema.safeParse(subscription.authorityConfig);
  if (!parsedConfig.success) return reply(404, { error: "not_found" });
  const secret = decryptWebhookSecret(subscription.id, subscription.secretCiphertext);
  if (!authenticateWebhook(request, rawBody, parsedConfig.data, secret, receivedAt.getTime()))
    return reply(401, { error: "unauthorized" });
  let occurrence;
  try {
    occurrence = normalizeWebhookOccurrence({
      subscription,
      config: parsedConfig.data,
      headers: request.headers,
      rawBody,
      payload: parseWebhookPayload(rawBody),
      receivedAt,
    });
  } catch {
    return reply(400, { error: "invalid_payload" });
  }
  try {
    const result = await db.transaction(async (tx) => {
      await prepareInboxAdmissionAccount(tx, occurrence.accountId);
      return admitInboxOccurrence(tx, occurrence);
    });
    if (result.conflict) return reply(409, { error: "occurrence_conflict" });
    wakeIntegrationRouting(db);
    return reply(202, { occurrenceId: occurrence.occurrenceId, duplicate: result.duplicate });
  } catch (error) {
    if (error instanceof IntegrationAdmissionRefused) {
      if (error.reason === "backlog_full") return reply(429, { error: "backlog_full" });
      return reply(404, { error: "not_found" });
    }
    throw error;
  }
}

/** Contain every unexpected ingress failure before framework logging can inspect it. */
export async function handleInboundWebhook(
  request: Request,
  endpointId: string,
  db?: AppDb,
): Promise<Response> {
  try {
    return await admitInboundWebhook(request, endpointId, db ?? getDb());
  } catch {
    logRoutingDiagnostic({
      stage: "webhook",
      code: "unexpected_failure",
      reason: "ingress_failed",
    });
    return reply(500, { error: "internal_error" });
  }
}
