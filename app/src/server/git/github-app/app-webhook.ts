import { checkRetainedAccess } from "../remote-connection";
import { isDeepStrictEqual } from "node:util";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isJsonObject, jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { GitWebhookBodyError, readGitWebhookBody } from "@/server/api/git-webhook-body";
import type { AppDb } from "@/server/db/client";
import { withDbRetry } from "@/server/db/retry";
import { withSpan } from "@/server/tracing";
import {
  allowsScalarDemand,
  finishWebhookDelivery,
  WebhookDeliveryConflictError,
  claimInTransaction,
  completedWebhookReplay,
  failWebhookDeliveryStandalone,
  type IncomingWebhookDelivery,
} from "../webhook-deliveries";
import type { GithubAppCredentials } from "./config";
import { readWebhookSigner } from "./config";
import {
  failUnexpectedInlineDelivery,
  finishWithoutEffect,
  GITHUB_APP_LIFECYCLE_EVENTS,
  processInstallationDelivery,
  type DeliveryOutcome,
} from "./installation-lifecycle";
import type { SyncInstallationInput } from "./installation-sync";
import {
  currentBinding,
  InstallationBindingChangedError,
  lockIngressBinding,
  type InstallationBinding,
} from "./installation-binding";
import { bumpInstallationReconcile } from "./reconcile-pending";
import { GITHUB_APP_ROUTED_EVENTS } from "./routed-events";
import type { RemoteHookInstallationEnvelope } from "../remote-hook-contracts";
import { getRepositoryRoot } from "@/server/trpc/repository-root";

export type VerifiedGithubAppInstallationDelivery = RemoteHookInstallationEnvelope & {
  deliveryId: string;
};

export type VerifiedGithubAppInstallationReceiver = (
  tx: import("@/server/task-state/tx").Tx,
  input: VerifiedGithubAppInstallationDelivery,
  binding: InstallationBinding,
  election: InstallationElection,
) => Promise<void>;

/** Remote ids the first attempt elected. A retry that elects others is refused: a larger or
 * smaller set can route the event differently, such as making an ambiguous project unique. */
export interface InstallationElection {
  remoteIds?: string[];
}

export interface GithubAppWebhookDeps {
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
 * Receipt replays may signal demand only for the admitting binding.
 */
export async function handleGithubAppWebhook(
  request: Request,
  deps: GithubAppWebhookDeps,
): Promise<Response> {
  let body: string;
  try {
    body = await readGitWebhookBody(request);
  } catch (error) {
    if (error instanceof GitWebhookBodyError) return reply(error.status, { error: error.message });
    throw error;
  }
  const credentials = await (deps.loadCredentials ?? (() => readWebhookSigner(deps.db)))();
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
        installationId !== null && isJsonObject(payload)
          ? {
              version: 1 as const,
              installationId: String(installationId),
              deliveryId,
              event,
              action: incoming.action,
              bodySha256: incoming.bodySha256,
              payload,
              receivedAt: new Date().toISOString(),
              appSlug: credentials.slug,
            }
          : null;
      const routed = verified && GITHUB_APP_ROUTED_EVENTS.has(event);
      const receiveInstallation =
        deps.receiveInstallation ??
        (routed ? getRepositoryRoot(deps.db).machine.installation : undefined);
      // A retry must not adopt an installation or attachments that changed during the wait.
      let observed: InstallationBinding | null | undefined;
      const election: InstallationElection = {};
      const admit = () =>
        deps.db.transaction(async (tx) => {
          const id = incoming.installationId;
          let binding: InstallationBinding | null = null;
          if (id) {
            try {
              if (observed === undefined) observed = await currentBinding(tx, id);
              binding = await lockIngressBinding(tx, id, !!routed, observed);
            } catch (error) {
              if (
                (error instanceof AccountDeletionStartedError ||
                  (routed && error instanceof InstallationBindingChangedError)) &&
                (await completedWebhookReplay(tx, incoming))
              )
                return { kind: "duplicate" as const, binding: null };
              throw error;
            }
          }
          // Signature verification precedes BEGIN. Pin the same issuer, including
          // its webhook key, until the receipt and every participant commit.
          const signer = deps.loadCredentials
            ? await deps.loadCredentials()
            : await readWebhookSigner(tx, true);
          if (!isDeepStrictEqual(credentials, signer)) {
            if (await completedWebhookReplay(tx, incoming))
              return { kind: "duplicate" as const, binding: null };
            return { kind: "stale_signer" as const, binding: null };
          }
          const result = await claimInTransaction(
            tx,
            incoming,
            binding,
            verified ? GITHUB_APP_ROUTED_EVENTS : undefined,
          );
          if (routed && result.kind === "claimed") {
            if (binding) {
              if (!receiveInstallation) throw Error("Installation receiver unavailable");
              await receiveInstallation(tx, verified, binding, election);
            }
            if (!(await finishWebhookDelivery(tx, result.receiptId, result.claimToken)))
              throw Error("Admission lost receipt");
          }
          if (id && allowsScalarDemand(result) && (binding || result.kind === "claimed"))
            await bumpInstallationReconcile(tx, id, {
              inlineReconcile: result.kind === "claimed" && inlineEvent,
            });
          if (routed) await checkRetainedAccess(tx);
          return { ...result, binding };
        });
      let claim;
      try {
        // Routed admission is DB-only, so each attempt can start over after a busy row.
        claim = await (routed
          ? withDbRetry(admit, { extraRetryableCodes: new Set(["55P03"]) })
          : admit());
      } catch (error) {
        if (error instanceof WebhookDeliveryConflictError)
          return reply(409, { status: "conflict" });
        if (!verified) throw error;
        console.warn("[remote-webhook] installation admission failed", {
          error: error instanceof Error ? error.name : "error",
        });
        return reply(500, { status: "failed" });
      }
      if (claim.kind === "stale_signer") return reply(401, { error: "invalid_signature" });
      span.setAttribute("github.claim", claim.kind);
      if (claim.kind === "duplicate") return reply(200, { status: "duplicate" });
      if (claim.kind === "in_progress") return reply(202, { status: "in_progress" });
      if (routed) return reply(200, { status: "admitted" });
      let outcome: DeliveryOutcome;
      try {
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
      } catch (error) {
        console.error("[github-app] webhook processing failed", {
          deliveryId,
          event,
          error: error instanceof Error ? error.name : "error",
        });
        if (inlineEvent && incoming.installationId) {
          if (!(await failUnexpectedInlineDelivery(deps.db, incoming.installationId, claim)))
            return reply(202, { status: "in_progress" });
        } else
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
