/**
 * HTTP plumbing for the Slack review capability API. The embed page runs in a
 * sandboxed, opaque-origin frame, so the API answers `Origin: null` without
 * credentials. Nothing here reads cookies, the session, or the auth module:
 * the bearer token is the only authority.
 */
import { ResultDocumentPublicationError } from "@/server/engine/results/document-publication-error";
import { NextResponse } from "next/server";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { getDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { BoundedBodyError, readBoundedRequestBody } from "@/server/api/bounded-body";
import {
  SlackReviewCapabilityError,
  decideWithSlackReviewCapability,
  readSlackReviewCapabilityView,
  slackReviewDecisionRequestSchema,
  slackReviewPublicationRequestSchema,
  actWithSlackReviewPublicationCapability,
  verifySlackReviewCapability,
} from "./review-capability";

export const SLACK_REVIEW_DECISION_MAX_BYTES = 4 * 1024 * 1024;
export const SLACK_REVIEW_DECISION_TIMEOUT_MS = 5_000;

const PREFLIGHT_MAX_AGE_SECONDS = "600";

type ApiErrorCode =
  | "invalid_request"
  | "capability_invalid"
  | "request_timeout"
  | "payload_too_large"
  | "conflict"
  | "acceptance_refused"
  | "processing"
  | "internal";

const ERROR_STATUS: Record<ApiErrorCode, number> = {
  invalid_request: 400,
  capability_invalid: 401,
  request_timeout: 408,
  payload_too_large: 413,
  conflict: 409,
  acceptance_refused: 409,
  processing: 503,
  internal: 500,
};

/** Headers every capability API response carries, including errors and preflight. */
function decorate(request: Request, response: NextResponse): NextResponse {
  const headers = response.headers;
  headers.set("Vary", "Origin");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  if (request.headers.get("origin") === "null") {
    headers.set("Access-Control-Allow-Origin", "null");
  }
  return response;
}

function json(request: Request, body: object, status = 200): NextResponse {
  return decorate(request, NextResponse.json(body, { status }));
}

function apiError(request: Request, code: ApiErrorCode, message?: string): NextResponse {
  const response = json(
    request,
    message === undefined ? { error: code } : { error: code, message },
    ERROR_STATUS[code],
  );
  if (code === "processing") response.headers.set("Retry-After", "1");
  return response;
}

/** Answer a CORS preflight. No credentials and no database work. */
export function slackReviewPreflight(request: Request): NextResponse {
  const response = decorate(request, new NextResponse(null, { status: 204 }));
  response.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.headers.set("Access-Control-Allow-Headers", "authorization, content-type");
  response.headers.set("Access-Control-Max-Age", PREFLIGHT_MAX_AGE_SECONDS);
  return response;
}

/** The bearer token, or null. The value never reaches a log or a response. */
function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header === null ? null : /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1] ?? null;
}

/**
 * Run a handler body and map its failure to a response. Logs carry only the
 * error class name, so neither the token nor request text reaches them.
 */
async function respond(
  request: Request,
  route: string,
  body: () => Promise<NextResponse>,
): Promise<NextResponse> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof SlackReviewCapabilityError) {
      return error.code === "capability_invalid"
        ? apiError(request, "capability_invalid")
        : apiError(request, error.code, error.message);
    }
    if (error instanceof ResultDocumentPublicationError)
      return apiError(request, "conflict", error.message);
    if (error instanceof BoundedBodyError) {
      if (error.reason === "too_large") return apiError(request, "payload_too_large");
      if (error.reason === "timeout") return apiError(request, "request_timeout");
      return apiError(request, "invalid_request");
    }
    console.error(
      `[slack-review] ${route} failed: ${error instanceof Error ? error.name : typeof error}`,
    );
    return apiError(request, "internal");
  }
}

export async function handleSlackReviewView(request: Request): Promise<NextResponse> {
  const token = bearerToken(request);
  if (token === null) return apiError(request, "capability_invalid");
  return respond(request, "view", async () => {
    await ensureE2ePgliteBeforeDb();
    return json(request, await readSlackReviewCapabilityView(getDb(), token));
  });
}

export async function handleSlackReviewDecision(request: Request): Promise<NextResponse> {
  const token = bearerToken(request);
  if (token === null) return apiError(request, "capability_invalid");
  return respond(request, "decision", async () => {
    await ensureE2ePgliteBeforeDb();
    // Refuse a dead handle before reading its body; the decision verifies again.
    await verifySlackReviewCapability(getDb(), token);
    const text = await readBoundedRequestBody(request, {
      maxBytes: SLACK_REVIEW_DECISION_MAX_BYTES,
      timeoutMs: SLACK_REVIEW_DECISION_TIMEOUT_MS,
    });
    let raw: JsonValue;
    try {
      raw = JSON.parse(text) as JsonValue;
    } catch {
      return apiError(request, "invalid_request", "Body must be JSON");
    }
    const parsed = slackReviewDecisionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(request, "invalid_request", "Body does not match the decision schema");
    }
    return json(request, await decideWithSlackReviewCapability(getDb(), token, parsed.data));
  });
}

/** Strict capability-authenticated prepare/control/restrictive revoke/frozen retry endpoint. */
export async function handleSlackReviewPublication(request: Request): Promise<NextResponse> {
  const token = bearerToken(request);
  if (token === null) return apiError(request, "capability_invalid");
  return respond(request, "publication", async () => {
    await ensureE2ePgliteBeforeDb();
    await verifySlackReviewCapability(getDb(), token);
    const text = await readBoundedRequestBody(request, {
      maxBytes: 4096,
      timeoutMs: SLACK_REVIEW_DECISION_TIMEOUT_MS,
    });
    let raw: JsonValue;
    try {
      raw = jsonValueSchema.parse(JSON.parse(text));
    } catch {
      return apiError(request, "invalid_request", "Body must be JSON");
    }
    const parsed = slackReviewPublicationRequestSchema.safeParse(raw);
    if (!parsed.success)
      return apiError(request, "invalid_request", "Body does not match the publication schema");
    return json(
      request,
      await actWithSlackReviewPublicationCapability(getDb(), token, parsed.data),
    );
  });
}
