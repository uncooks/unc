import { appEpoch, type InstallationBinding } from "./installation-binding";
import { and, eq } from "drizzle-orm";
import type { JsonObject } from "@/lib/json-value";
import { isJsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, projects } from "@/server/db/schema";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectConnections } from "../connection";
import { ingestProjectWebhook, type ProjectWebhookIngestInput } from "../webhook-ingest";

export const GITHUB_APP_ROUTED_EVENTS: ReadonlySet<string> = new Set([
  "pull_request",
  "issue_comment",
  "check_run",
  "workflow_job",
  "push",
  "pull_request_review",
  "pull_request_review_comment",
  "issues",
  "release",
  "create",
  "deployment",
  "deployment_status",
  "status",
  "check_suite",
  "workflow_run",
]);
export const APP_WEBHOOK_FANOUT_CONCURRENCY = 4;

/** Selection is advisory. Ingest rechecks the connection and repo under locks. */
export async function fanOutProjectWebhook(
  db: AppDb,
  input: {
    installationId: number;
    binding: InstallationBinding;
    event: string;
    payload: JsonObject;
    deliveryId: string;
    payloadHash: string;
    appSlug: string;
  },
): Promise<void> {
  const repository = input.payload.repository ?? null;
  if (!isJsonObject(repository)) return;
  const repoId = repository.id;
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0) return;
  const [installation] = await db
    .select({
      id: accountIntegrations.id,
      accountId: accountIntegrations.accountId,
      revision: accountIntegrations.lifecycleRevision,
    })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.provider, "github_app"),
        eq(accountIntegrations.accountId, input.binding.accountId),
        eq(accountIntegrations.id, input.binding.integrationId),
        eq(appEpoch, input.binding.epoch),
        eq(accountIntegrations.externalId, String(input.installationId)),
      ),
    )
    .limit(1);
  if (!installation) return;
  const candidates = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(and(eq(projects.accountId, installation.accountId), eq(projects.gitProvider, "github")))
    .orderBy(projects.id);
  const connections = await resolveProjectConnections(db, candidates);
  const targets: ProjectWebhookIngestInput[] = [];
  candidates.forEach((project, index) => {
    const connection = connections[index];
    if (
      !project.repoUrl ||
      connection?.kind !== "github_app" ||
      connection.integrationId !== installation.id ||
      connection.forgeRepoId !== String(repoId) ||
      // Rebind advances lifecycleRevision even when grants are identical.
      // Ingest and failure replay check this exact revision under the integration lock.
      connection.fence?.lifecycleRevision !== installation.revision
    )
      return;
    targets.push({
      project: {
        id: project.id,
        accountId: project.accountId,
        gitProvider: "github",
        repoUrl: project.repoUrl,
        forgeRepoId: project.forgeRepoId,
        candidateRepoId: connection.forgeRepoId,
      },
      route: "app",
      fence: connection.fence,
      event: input.event,
      payload: input.payload,
      deliveryId: input.deliveryId,
      payloadHash: input.payloadHash,
      appSlug: input.appSlug,
    });
  });
  let cursor = 0;
  const failedTargets: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(APP_WEBHOOK_FANOUT_CONCURRENCY, targets.length) }, async () => {
      for (;;) {
        const target = targets[cursor++];
        if (!target) return;
        try {
          const result = await ingestProjectWebhook(db, target);
          if (result.outcome === "in_progress") failedTargets.push(target.project.id);
        } catch (error) {
          failedTargets.push(target.project.id);
          console.warn("[github-app] project webhook failed", {
            projectId: target.project.id,
            deliveryId: input.deliveryId,
            event: input.event,
            error: error instanceof Error ? error.name : "error",
          });
        }
      }
    }),
  );
  if (failedTargets.length > 0) throw new Error("GitHub App project fan-out incomplete");
}
