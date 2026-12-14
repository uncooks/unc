import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { publishProviderTerminalResult } from "@/server/engine/results/provider-terminal";
import { loadGithubAppCredentials } from "./github-app/config";
import {
  publishCommittedTaskMutation,
  productionTaskEntityMutationBoundary,
} from "@/server/engine/user-signals";
import type { CoverageFence } from "@/lib/connection-label";
import type { JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { WebhookRetryRepoSnapshot, WebhookRetryRoute } from "@/server/db/json-types";
import { type GitProvider, projects, webhookDeliveries } from "@/server/db/schema";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import {
  ForgeIngressChangedError,
  lockForgeIngress,
  prepareForgeIngress,
  type PreparedForgeIngress,
} from "@/server/integrations/forge/ingress";
import {
  emptyWebhookCoreResult,
  type WebhookCoreResult,
} from "@/server/integrations/forge/state-result";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
  wakeIntegrationRouting,
} from "@/server/integrations/routing/admission";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import type { Tx } from "@/server/task-state/tx";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { retryColumns, WebhookDeliveryConflictError } from "./webhook-deliveries";

export interface ProjectWebhookSnapshot extends WebhookRetryRepoSnapshot {
  id: string;
  accountId: string;
  gitProvider: GitProvider;
}
export interface ProjectWebhookIngestInput {
  project: ProjectWebhookSnapshot;
  route: WebhookRetryRoute;
  fence?: CoverageFence | null;
  event: string;
  payload: JsonObject;
  deliveryId: string;
  payloadHash: string;
  appSlug?: string;
}
export interface ProjectWebhookIngestResult extends WebhookCoreResult {
  outcome: "done" | "duplicate" | "in_progress" | "rejected";
}

export interface PreparedProjectWebhook {
  forge: PreparedForgeIngress;
}

/** HTTP transport admits inbox work only; authoritative cores run from the fact processor. */
export async function ingestInTransaction(
  tx: Tx,
  input: ProjectWebhookIngestInput,
  prepared: PreparedProjectWebhook,
): Promise<ProjectWebhookIngestResult> {
  for (const accountId of [
    ...new Set([
      input.project.accountId,
      ...prepared.forge.occurrences.map((row) => row.accountId),
    ]),
  ].sort())
    await prepareInboxAdmissionAccount(tx, accountId);
  const { project, allowed, projectFence } = await lockForgeIngress(tx, input, prepared.forge);
  if (!project) return { ...emptyWebhookCoreResult(), outcome: "rejected" };
  if (!allowed) {
    await retireFailedTransport(tx, input);
    return { ...emptyWebhookCoreResult(), outcome: "rejected" };
  }
  let inserted = false;
  for (const occurrence of prepared.forge.occurrences) {
    const admitted = await admitInboxOccurrence(tx, occurrence, { projectFence });
    if (admitted.conflict) throw new WebhookDeliveryConflictError();
    inserted ||= !admitted.duplicate;
  }
  await retireFailedTransport(tx, input);
  return {
    ...emptyWebhookCoreResult(),
    outcome: inserted || !prepared.forge.occurrences.length ? "done" : "duplicate",
  };
}

/** Complete existing pre-admission recovery rows without creating or claiming legacy core receipts. */
async function retireFailedTransport(tx: Tx, input: ProjectWebhookIngestInput): Promise<void> {
  await tx
    .update(webhookDeliveries)
    .set({
      status: "done",
      claimToken: null,
      leaseUntil: null,
      retryPayload: null,
      retryEvent: null,
      retryRoute: null,
      retryProvider: null,
      retryRepoSnapshot: null,
      retryFence: null,
      completedAt: new Date(),
      lastError: null,
      retryAttempts: 0,
      retryFirstFailedAt: null,
      nextAttemptAt: null,
      retryGaveUpAt: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(webhookDeliveries.scope, "project"),
        eq(webhookDeliveries.projectId, input.project.id),
        eq(webhookDeliveries.deliveryId, input.deliveryId),
        eq(webhookDeliveries.bodySha256, input.payloadHash),
        eq(webhookDeliveries.status, "failed"),
      ),
    );
}

/** Persist only verified input; a concurrent claim or completion always wins. */
export async function recordFailedProjectWebhook(
  db: AppDb,
  input: ProjectWebhookIngestInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, input.project.id))
      .for("key share")
      .limit(1);
    if (!project) return;
    const now = new Date();
    const retry = {
      retryPayload: input.payload,
      retryEvent: input.event,
      retryRoute: input.route,
      retryProvider: input.project.gitProvider,
      retryRepoSnapshot: {
        repoUrl: input.project.repoUrl,
        forgeRepoId: input.project.forgeRepoId,
        ...(input.project.candidateRepoId
          ? { candidateRepoId: input.project.candidateRepoId }
          : {}),
      },
      retryFence: input.fence ?? null,
    };
    const inserted = await tx
      .insert(webhookDeliveries)
      .values({
        id: ulid(),
        scope: "project",
        projectId: project.id,
        installationId: null,
        deliveryId: input.deliveryId,
        bodySha256: input.payloadHash,
        event: input.event,
        action: typeof input.payload.action === "string" ? input.payload.action : null,
        status: "failed",
        lastError: "project_ingest_failed",
        ...retry,
        ...retryColumns(
          { retryAttempts: 0, retryFirstFailedAt: null, deliveryId: input.deliveryId },
          "project_ingest_failed",
          now,
        ),
      })
      .onConflictDoNothing()
      .returning();
    if (inserted.length) return;
    const [row] = await tx
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.scope, "project"),
          eq(webhookDeliveries.projectId, project.id),
          eq(webhookDeliveries.deliveryId, input.deliveryId),
        ),
      )
      .for("update")
      .limit(1);
    if (row?.status !== "failed" || row.bodySha256 !== input.payloadHash) return;
    await tx
      .update(webhookDeliveries)
      .set({
        ...retry,
        ...retryColumns(row, "project_ingest_failed", now),
        lastError: "project_ingest_failed",
        recoveryClaimToken: null,
        recoveryClaimUntil: null,
        updatedAt: now,
      })
      .where(eq(webhookDeliveries.id, row.id));
  });
}

export async function publishProjectWebhookResult(
  db: AppDb,
  result: WebhookCoreResult,
): Promise<void> {
  for (const terminal of result.publications.terminalResults) {
    await publishProviderTerminalResult(db, terminal.input, terminal.result);
  }
  for (const event of result.publications.events) await publishInsertedTaskEvent(db, event);
  // Per-check settlements list their task once each; one refresh per task observes them all.
  for (const taskId of new Set(result.publications.taskIds)) {
    const boundary = productionTaskEntityMutationBoundary(db);
    const settlement = await boundary.settleForPublication(
      db.transaction((tx) =>
        boundary.captureCommittedBatchInTransaction(tx, [
          { taskId, sources: ["tasks", "reducer"] },
        ]),
      ),
      [taskId],
    );
    // Artifact (PR/CI) state changes only the task card: list
    // membership moves through the task's own lifecycle publications.
    await publishCommittedTaskMutation(db, {
      taskId,
      settlement,
      signals: [{ tag: "taskChanged" }],
    });
  }
  if (result.effectIds.length)
    await runEffectSweep(db, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: result.effectIds });
}

export async function ingestProjectWebhook(
  db: AppDb,
  input: ProjectWebhookIngestInput,
): Promise<ProjectWebhookIngestResult> {
  let effective = input;
  let result: ProjectWebhookIngestResult;
  try {
    const appSlug =
      input.appSlug ??
      (["issue_comment", "pull_request_review_comment"].includes(input.event) &&
      input.project.gitProvider === "github"
        ? (await loadGithubAppCredentials(db))?.slug
        : undefined);
    if (appSlug) effective = { ...input, appSlug };
    let committed: ProjectWebhookIngestResult | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const prepared: PreparedProjectWebhook = {
        forge: await prepareForgeIngress(db, effective),
      };
      try {
        committed = await db.transaction((tx) => ingestInTransaction(tx, effective, prepared));
        break;
      } catch (error) {
        if (!(error instanceof ForgeIngressChangedError) || attempt === 2) throw error;
      }
    }
    if (!committed) throw new ForgeIngressChangedError();
    result = committed;
  } catch (error) {
    if (!(error instanceof WebhookDeliveryConflictError))
      await recordFailedProjectWebhook(db, effective);
    throw error;
  }
  wakeIntegrationRouting(db);

  return result;
}
