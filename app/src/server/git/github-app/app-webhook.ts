import { authenticatedWebhookRepository } from "../webhook-repository";
import { unboundTagKey } from "@/server/integrations/forge/tag-identity";
import {
  authenticatedTagEntry,
  failedIntakeBody,
  receiveAtEntry,
  type VerifiedListener,
} from "../verified-intake";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isJsonObject, jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { GitWebhookBodyError, readGitWebhookBody } from "@/server/api/git-webhook-body";
import type { AppDb } from "@/server/db/client";
import { withSpan } from "@/server/tracing";
import {
  claimWebhookDelivery,
  failWebhookDeliveryStandalone,
  type IncomingWebhookDelivery,
} from "../webhook-deliveries";
import type { GithubAppCredentials } from "./config";
import { loadGithubAppCredentials } from "./config";
import {
  finishWithoutEffect,
  GITHUB_APP_LIFECYCLE_EVENTS,
  processInstallationDelivery,
  type DeliveryOutcome,
} from "./installation-lifecycle";
import type { SyncInstallationInput } from "./installation-sync";
import { bumpInstallationReconcile } from "./reconcile-pending";
import { fanOutProjectWebhook, GITHUB_APP_ROUTED_EVENTS } from "./project-fanout";
import type { RemoteHookInstallationEnvelope } from "../remote-hook-contracts";

export type VerifiedGithubAppInstallationDelivery = RemoteHookInstallationEnvelope & {
  deliveryId: string;
};

/** Server-side injection for a fenced installation receiver. Unbound lifecycle events return null. */
export type VerifiedGithubAppInstallationReceiver = (
  db: AppDb,
  input: VerifiedGithubAppInstallationDelivery,
  options: { lifecycleBumped: boolean },
) => Promise<Response | null>;

export interface GithubAppWebhookDeps {
  listener?: VerifiedListener;
  db: AppDb;
  github?: SyncInstallationInput["github"];
  loadCredentials?: () => Promise<GithubAppCredentials | null>;
  syncHooks?: SyncInstallationInput["hooks"];
  receiveInstallation?: VerifiedGithubAppInstallationReceiver;
  /** Test seam for the 90 s sync budget. */
  deadlineMs?: number;
}

const HEADER_TOKEN = /^[A-Za-z0-9._-]{1,128}$/;

function reply(status: number, body: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function verifyGithubSignature(
  body: string,
  secret: string,
  header: string | null,
): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(body, "utf8").digest("hex"));
  const given = Buffer.from(header.slice(7));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function installationIdOf(payload: JsonValue): number | null {
  if (!isJsonObject(payload)) return null;
  const installation = payload.installation ?? null;
  if (!isJsonObject(installation)) return null;
  const id = installation.id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : null;
}

function actionOf(payload: JsonValue): string | null {
  if (!isJsonObject(payload)) return null;
  return typeof payload.action === "string" ? payload.action.slice(0, 128) : null;
}

/**
 * `POST /api/webhooks/github-app`. Logs and spans carry event, action, scope,
 * delivery id, installation id and outcome; never the body, signature or tokens.
 * A signed delivery naming an installation bumps its pending generation,
 * duplicates and live claims included. The optional remote adapter owns the
 * bump for deliveries it handles before a scalar claim.
 */
export async function handleGithubAppWebhook(
  request: Request,
  deps: GithubAppWebhookDeps,
): Promise<Response> {
  return receiveAtEntry(deps.listener, (receivedAt) => handleEntry(request, deps, receivedAt));
}

async function handleEntry(request: Request, deps: GithubAppWebhookDeps, receivedAt: Date) {
  let body: string;
  try {
    body = await readGitWebhookBody(request);
  } catch (error) {
    failedIntakeBody();
    if (error instanceof GitWebhookBodyError) return reply(error.status, { error: error.message });
    throw error;
  }
  const credentials = await (deps.loadCredentials ?? (() => loadGithubAppCredentials(deps.db)))();
  if (!credentials?.webhookSecret) return reply(503, { error: "github_app_not_configured" });
  if (
    !verifyGithubSignature(
      body,
      credentials.webhookSecret,
      request.headers.get("x-hub-signature-256"),
    )
  ) {
    return reply(401, { error: "invalid_signature" });
  }
  const deliveryId = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!deliveryId || !HEADER_TOKEN.test(deliveryId) || !event || !HEADER_TOKEN.test(event)) {
    return reply(400, { error: "missing_delivery_headers" });
  }
  let payload: JsonValue;
  try {
    payload = jsonValueSchema.parse(JSON.parse(body));
  } catch {
    return reply(400, { error: "invalid_json" });
  }
  const installationId = installationIdOf(payload);
  const incoming: IncomingWebhookDelivery = {
    scope: installationId === null ? "app" : "installation",
    installationId: installationId === null ? null : String(installationId),
    projectId: null,
    deliveryId,
    bodySha256: createHash("sha256").update(body, "utf8").digest("hex"),
    event,
    action: actionOf(payload),
  };
  return withSpan(
    "github_app.webhook",
    {
      "github.event": event,
      "github.action": incoming.action ?? "",
      "github.delivery_id": deliveryId,
      "github.scope": incoming.scope,
      "github.installation_id": incoming.installationId ?? "",
    },
    async (span) => {
      const inlineEvent = GITHUB_APP_LIFECYCLE_EVENTS.has(event);
      const verified =
        deps.receiveInstallation && installationId !== null && isJsonObject(payload)
          ? {
              version: 1 as const,
              installationId: String(installationId),
              deliveryId,
              event,
              action: incoming.action,
              bodySha256: incoming.bodySha256,
              payload,
              receivedAt: receivedAt.toISOString(),
              appSlug: credentials.slug,
            }
          : null;
      if (verified) {
        if (
          event === "release" ||
          (event === "push" &&
            typeof verified.payload.ref === "string" &&
            verified.payload.ref.startsWith("refs/tags/"))
        ) {
          const repo = authenticatedWebhookRepository("github", verified.payload);
          authenticatedTagEntry(
            repo
              ? {
                  unbound: unboundTagKey({
                    provider: "github",
                    origin: repo.origin,
                    forgeRepoId: repo.id,
                  }),
                }
              : true,
          );
        }
        const remote = await deps.receiveInstallation?.(deps.db, verified, {
          lifecycleBumped: false,
        });
        if (remote) return remote;
        if (GITHUB_APP_ROUTED_EVENTS.has(event)) return reply(503, { status: "unavailable" });
      }
      const claim = await claimWebhookDelivery(
        deps.db,
        incoming,
        installationId === null
          ? {}
          : {
              inClaim: (tx, result) =>
                bumpInstallationReconcile(tx, String(installationId), {
                  inlineReconcile: result.kind === "claimed" && inlineEvent,
                }),
            },
      );
      span.setAttribute("github.claim", claim.kind);
      if (claim.kind === "duplicate") return reply(200, { status: "duplicate" });
      if (claim.kind === "in_progress") {
        // A remote first bind may commit between the receiver's probe and the
        // scalar claim. The scalar claim cannot mutate a bound parent.
        if (verified) {
          const remote = await deps.receiveInstallation?.(deps.db, verified, {
            lifecycleBumped: true,
          });
          if (remote) return remote;
        }
        return reply(202, { status: "in_progress" });
      }
      let outcome: DeliveryOutcome;
      try {
        if (
          installationId !== null &&
          GITHUB_APP_ROUTED_EVENTS.has(event) &&
          isJsonObject(payload)
        ) {
          await fanOutProjectWebhook(deps.db, {
            installationId,
            event,
            payload,
            deliveryId,
            payloadHash: incoming.bodySha256,
            appSlug: credentials.slug,
          });
          outcome = await finishWithoutEffect(deps.db, claim.receiptId, claim.claimToken);
        } else {
          outcome =
            installationId === null
              ? await finishWithoutEffect(deps.db, claim.receiptId, claim.claimToken)
              : await processInstallationDelivery(deps.db, {
                  claim,
                  installationId,
                  event,
                  github: deps.github ?? {},
                  syncHooks: deps.syncHooks,
                  deadlineMs: deps.deadlineMs,
                });
        }
      } catch (error) {
        console.error("[github-app] webhook processing failed", {
          deliveryId,
          event,
          error: error instanceof Error ? error.name : "error",
        });
        await failWebhookDeliveryStandalone(
          deps.db,
          claim.receiptId,
          claim.claimToken,
          "unexpected_error",
        );
        span.setAttribute("github.outcome", "failed");
        return reply(500, { status: "failed" });
      }
      span.setAttribute("github.outcome", outcome);
      console.info("[github-app] webhook", {
        deliveryId,
        event,
        action: incoming.action,
        scope: incoming.scope,
        installationId: incoming.installationId,
        outcome,
      });
      if (outcome === "done") return reply(200, { status: "done" });
      if (outcome === "lost_claim") return reply(202, { status: "in_progress" });
      return reply(500, { status: "failed" });
    },
  );
}
