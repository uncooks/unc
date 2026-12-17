import {
  authenticatedTagEntry,
  failedIntakeBody,
  receiveAtEntry,
  type VerifiedListener,
} from "./verified-intake";
import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { isJsonObject, jsonValueSchema, type JsonObject } from "@/lib/json-value";
import { GitWebhookBodyError, readGitWebhookBody } from "@/server/api/git-webhook-body";
import { verifyGitlabWebhook } from "@/server/api/gitlab-webhook-signature";
import { decryptAppSecret } from "@/server/app-secrets";
import type { AppDb } from "@/server/db/client";
import { accounts, projects, type GitProvider } from "@/server/db/schema";
import { verifyGithubSignature } from "./github-app/app-webhook";
import { originalWebhookRemote } from "./legacy-authority";
import { readProjectRemote } from "./project-remotes";
import { canonicalRepoUrl } from "./repo-url";
import {
  type RemoteHookConsumer,
  type RemoteHookDeliveryApi,
  type RemoteHookRetryEnvelope,
  remoteHookRetryEnvelopeSchema,
} from "./remote-hook-contracts";
import { WebhookDeliveryConflictError } from "./webhook-deliveries";
import { WEBHOOK_EVENTS_VERSION } from "./webhook-setup";

type Route = { projectId: string } & ({ kind: "legacy" } | { kind: "remote"; remoteId: string });

export interface RemoteWebhookReceiverDeps {
  listener?: VerifiedListener;
  db: AppDb;
  delivery: RemoteHookDeliveryApi;
  consumer: RemoteHookConsumer;
  upgrade(db: AppDb, input: RemoteHookRetryEnvelope): Promise<void>;
}

export function remoteWebhookResponse(status: number, outcome: string): Response {
  return Response.json({ status: outcome }, { status, headers: { "cache-control": "no-store" } });
}

function repositoryId(value: JsonObject[string] | undefined): string | null {
  const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) ? id : null;
}

export function authenticatedWebhookRepository(
  provider: GitProvider,
  payload: JsonObject,
): { id: string; origin: string } | null {
  const primary = (provider === "github" ? payload.repository : payload.project) ?? null;
  const repo = isJsonObject(primary) ? primary : {};
  const repository = payload.repository ?? null;
  const legacy = isJsonObject(repository) ? repository : {};
  const value = provider === "github" ? repo.id : (repo.id ?? payload.project_id);
  const id = repositoryId(value);
  if (!id) return null;
  if (
    provider === "gitlab" &&
    payload.project_id !== undefined &&
    repositoryId(payload.project_id) !== id
  )
    return null;
  const url =
    provider === "github"
      ? (repo.html_url ?? repo.clone_url)
      : (repo.web_url ?? repo.git_http_url ?? legacy.homepage ?? legacy.git_http_url);
  if (typeof url !== "string") return null;
  try {
    return { id, origin: new URL(canonicalRepoUrl(url)).origin };
  } catch {
    return null;
  }
}

function callbackPath(route: Route) {
  const path = `/api/webhooks/${encodeURIComponent(route.projectId)}`;
  return route.kind === "legacy" ? path : `${path}/${encodeURIComponent(route.remoteId)}`;
}

function matchesCallback(requestUrl: string, callbackUrl: string, route: Route) {
  try {
    const actual = new URL(requestUrl);
    const expected = new URL(callbackUrl);
    // The proxy can rewrite the request's host. Use the stored callback URL as
    // authority; the mounted route and incoming path still have to match it.
    return (
      callbackPath(route) === expected.pathname &&
      actual.pathname === expected.pathname &&
      actual.search === expected.search
    );
  } catch {
    return false;
  }
}

/** Post-fence handler only. No fallback to a project's default or scalar hook secret. */
export async function receiveRemoteWebhook(
  request: Request,
  route: Route,
  deps: RemoteWebhookReceiverDeps,
): Promise<Response> {
  return receiveAtEntry(deps.listener, (receivedAt) =>
    handleEntry(request, route, deps, receivedAt),
  );
}

async function handleEntry(
  request: Request,
  route: Route,
  deps: RemoteWebhookReceiverDeps,
  receivedAt: Date,
) {
  let body: string;
  try {
    body = await readGitWebhookBody(request);
  } catch (error) {
    failedIntakeBody();
    if (error instanceof GitWebhookBodyError)
      return remoteWebhookResponse(error.status, error.message);
    throw error;
  }
  const githubEvent = request.headers.get("x-github-event");
  const gitlabEvent = request.headers.get("x-gitlab-event");
  const event = githubEvent ?? gitlabEvent;
  if (Boolean(githubEvent) === Boolean(gitlabEvent) || !event || event.length > 128)
    return remoteWebhookResponse(400, "invalid_event");
  const provider: GitProvider = githubEvent ? "github" : "gitlab";
  const { db } = deps;
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(projects.id, route.projectId),
        isNull(projects.gitUpgrade),
        isNull(projects.canvasDeletionStartedAt),
        isNull(accounts.deletionStartedAt),
      ),
    );
  if (!project) return remoteWebhookResponse(404, "not_found");
  const owner = { projectId: route.projectId, accountId: project.accountId };
  const remote =
    route.kind === "legacy"
      ? await originalWebhookRemote(db, owner)
      : await readProjectRemote(db, { ...owner, id: route.remoteId });
  if (
    remote?.state !== "attached" ||
    !remote.webhookSecret ||
    !remote.webhookInstalledGeneration ||
    !remote.webhookCallbackUrl ||
    !remote.webhookId ||
    !remote.forgeRepoId ||
    remote.gitProvider !== provider ||
    !matchesCallback(request.url, remote.webhookCallbackUrl, route)
  )
    return remoteWebhookResponse(404, "not_found");

  const secret = decryptAppSecret(
    { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: remote.id },
    remote.webhookSecret,
  );
  const valid =
    provider === "github"
      ? verifyGithubSignature(body, secret, request.headers.get("x-hub-signature-256"))
      : verifyGitlabWebhook(body, secret, request.headers, receivedAt.getTime());
  if (!valid) return remoteWebhookResponse(401, "invalid_signature");

  let payload: JsonObject;
  try {
    const parsed = jsonValueSchema.parse(JSON.parse(body));
    if (!isJsonObject(parsed)) return remoteWebhookResponse(400, "invalid_payload");
    payload = parsed;
  } catch {
    return remoteWebhookResponse(400, "invalid_payload");
  }
  const repository = authenticatedWebhookRepository(provider, payload);
  if (!repository || repository.id !== remote.forgeRepoId || repository.origin !== remote.origin)
    return remoteWebhookResponse(404, "repository_mismatch");

  const id =
    provider === "github"
      ? request.headers.get("x-github-delivery")
      : (request.headers.get("webhook-id") ??
        request.headers.get("idempotency-key") ??
        request.headers.get("x-gitlab-event-uuid"));
  const input = remoteHookRetryEnvelopeSchema.safeParse({
    version: 1,
    ...(provider === "gitlab" && secret.startsWith("whsec_") ? { signedGitlabMessage: true } : {}),
    deliveryId:
      id ?? createHash("sha256").update(`${provider}:${event}:`).update(body).digest("hex"),
    event,
    action: typeof payload.action === "string" ? payload.action.slice(0, 128) : null,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    receivedAt: receivedAt.toISOString(),
    payload,
    target: {
      ...owner,
      remoteId: remote.id,
      provider,
      origin: remote.origin,
      repoUrl: remote.repoUrl,
      forgeRepoId: repository.id,
    },
    source: {
      kind: "direct",
      callback: { route: route.kind, url: remote.webhookCallbackUrl },
      hookId: remote.webhookId,
      installedGeneration: remote.webhookInstalledGeneration,
    },
  });
  if (!input.success) return remoteWebhookResponse(400, "invalid_delivery");

  if (
    input.data.event === "release" ||
    input.data.event === "Release Hook" ||
    (typeof payload.ref === "string" && payload.ref.startsWith("refs/tags/"))
  )
    authenticatedTagEntry();
  if (remote.webhookEventsVersion < WEBHOOK_EVENTS_VERSION && !remote.webhookCutoverIntegrationId) {
    try {
      await deps.upgrade(db, input.data);
    } catch (error) {
      console.warn("[remote-webhook] event upgrade failed", {
        remoteId: remote.id,
        error: error instanceof Error ? error.name : "error",
      });
    }
  }
  try {
    const outcome = await deps.delivery.ingest(db, input.data, deps.consumer);
    return remoteWebhookResponse(
      outcome === "in_progress" ? 202 : outcome === "rejected" ? 404 : 200,
      outcome,
    );
  } catch (error) {
    if (error instanceof WebhookDeliveryConflictError)
      return remoteWebhookResponse(409, "conflict");
    console.warn("[remote-webhook] admission failed", {
      remoteId: remote.id,
      error: error instanceof Error ? error.name : "error",
    });
    return remoteWebhookResponse(500, "failed");
  }
}
