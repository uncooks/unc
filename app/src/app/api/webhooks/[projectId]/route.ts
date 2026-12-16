import { publicHttpResponse } from "@/server/public-error";
import { verifyGitlabWebhook } from "@/server/api/gitlab-webhook-signature";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { decryptAppSecret } from "@/server/app-secrets";
import { projectRepoSelection } from "@/server/engine/repo";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { withSpan } from "@/server/tracing";
import { createHash } from "node:crypto";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { GitWebhookBodyError, readGitWebhookBody } from "@/server/api/git-webhook-body";
import { ingestProjectWebhook } from "@/server/git/webhook-ingest";
import { projectHookMode } from "@/server/git/github-app/project-hook-mode";
import { upgradeProjectWebhookEvents, WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  return publicHttpResponse(async () => {
    const { projectId } = await params;
    const ghEvent = request.headers.get("x-github-event");
    const glEvent = request.headers.get("x-gitlab-event");
    const provider = ghEvent ? "github" : glEvent ? "gitlab" : null;
    const event = ghEvent ?? glEvent ?? "unknown";
    return withSpan(
      "webhook.inbound",
      { "project.id": projectId, "git.provider": provider ?? "unknown", "git.event": event },
      async (span) => {
        let rawBody: string;
        try {
          rawBody = await readGitWebhookBody(request);
        } catch (error) {
          if (!(error instanceof GitWebhookBodyError)) throw error;
          return NextResponse.json({ error: error.message }, { status: error.status });
        }
        const db = getDb();
        const [project] = await db
          .select({ ...projectRepoSelection(), gitUpgrade: projects.gitUpgrade })
          .from(projects)
          .where(eq(projects.id, projectId))
          .limit(1);
        if (project?.gitUpgrade)
          return NextResponse.json({ error: "upgrade held" }, { status: 503 });
        if (!project?.webhookSecret || !project.repoUrl || !project.gitProvider)
          return NextResponse.json({ error: "not found" }, { status: 404 });
        if (!provider) return NextResponse.json({ error: "unknown provider" }, { status: 400 });
        const secret = decryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: project.id },
          project.webhookSecret,
        );
        if (ghEvent) {
          const signature = request.headers.get("x-hub-signature-256");
          if (!signature) return NextResponse.json({ error: "missing signature" }, { status: 401 });
          if (!(await verifyGitHubSignature(rawBody, secret, signature)))
            return NextResponse.json({ error: "invalid signature" }, { status: 401 });
        } else if (!verifyGitlabWebhook(rawBody, secret, request.headers)) {
          return NextResponse.json({ error: "invalid token" }, { status: 401 });
        }
        let payload: JsonValue;
        try {
          payload = JSON.parse(rawBody) as JsonValue;
        } catch {
          return NextResponse.json({ error: "invalid webhook payload" }, { status: 400 });
        }
        if (!isJsonObject(payload))
          return NextResponse.json({ error: "invalid webhook payload" }, { status: 400 });
        const deliveryId =
          (provider === "github"
            ? request.headers.get("x-github-delivery")
            : (request.headers.get("webhook-id") ??
              request.headers.get("idempotency-key") ??
              request.headers.get("x-gitlab-event-uuid"))) ??
          createHash("sha256").update(`${provider}:${event}:`).update(rawBody).digest("hex");
        if (!event || event.length > 128 || !deliveryId || deliveryId.length > 1024)
          return NextResponse.json({ error: "invalid webhook headers" }, { status: 400 });
        // Hook administration runs before ingest opens its transaction.
        if (
          project.webhookId &&
          project.webhookEventsVersion < WEBHOOK_EVENTS_VERSION &&
          !project.webhookCutoverIntegrationId
        ) {
          try {
            if ((await projectHookMode(db, project)).mode !== "app")
              await upgradeProjectWebhookEvents(db, project);
          } catch (error) {
            console.warn("[webhook] project hook event upgrade failed", {
              projectId,
              error: error instanceof Error ? error.name : "error",
            });
          }
        }
        try {
          const result = await ingestProjectWebhook(db, {
            project: { ...project, repoUrl: project.repoUrl, gitProvider: project.gitProvider },
            route: "project",
            event,
            payload,
            deliveryId,
            payloadHash: createHash("sha256").update(rawBody).digest("hex"),
          });
          span.setAttribute("webhook.outcome", result.outcome);
          return NextResponse.json({ ok: true });
        } catch (error) {
          if (error instanceof WebhookDeliveryConflictError) {
            span.setAttribute("webhook.outcome", "conflict");
            return NextResponse.json({ error: error.message }, { status: 409 });
          }
          span.setAttribute("webhook.outcome", "failed");
          console.warn("[webhook] project ingest failed", {
            projectId,
            event,
            error: error instanceof Error ? error.name : "error",
          });
          return NextResponse.json({ error: "webhook ingest failed" }, { status: 500 });
        }
      },
    );
  }, "api/webhooks/[projectId]/route.ts");
}

async function verifyGitHubSignature(
  body: string,
  secret: string,
  signature: string,
): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const expected = `sha256=${hex}`;
  // Constant-time comparison
  if (expected.length !== signature.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) {
    mismatch |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return mismatch === 0;
}
