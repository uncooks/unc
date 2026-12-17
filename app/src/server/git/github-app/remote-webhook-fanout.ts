import { journaled } from "../verified-intake";
import { tagRepoKey } from "@/server/integrations/forge/tag-identity";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { accountIntegrations, projectGitRemotes, webhookDeliveries } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { CoverageChangedError } from "../coverage-changed-error";
import { lockRemoteCoverage, requireRemoteSelection } from "../remote-connection";
import type {
  RemoteHookAdmissionOutcome,
  RemoteHookConsumer,
  RemoteHookRetryEnvelope,
} from "../remote-hook-contracts";
import { authenticatedWebhookRepository, remoteWebhookResponse } from "../remote-webhook-receiver";
import { WebhookDeliveryConflictError } from "../webhook-deliveries";
import type {
  VerifiedGithubAppInstallationDelivery,
  VerifiedGithubAppInstallationReceiver,
} from "./app-webhook";
import { GITHUB_APP_ROUTED_EVENTS } from "./project-fanout";
import { bumpInstallationReconcile } from "./reconcile-pending";

export interface RemoteGithubAppFanoutDeps {
  fanout(
    db: AppDb,
    input: VerifiedGithubAppInstallationDelivery,
    initialTargets: (tx: Tx) => Promise<readonly RemoteHookRetryEnvelope[]>,
    consumer: RemoteHookConsumer,
  ): Promise<RemoteHookAdmissionOutcome>;
  consumer: RemoteHookConsumer;
}

async function initialRecipients(
  tx: Tx,
  input: VerifiedGithubAppInstallationDelivery,
): Promise<RemoteHookRetryEnvelope[]> {
  const { installationId, ...envelope } = input;
  const repository = authenticatedWebhookRepository("github", input.payload);
  if (!repository) return [];
  const [installation] = await tx
    .select({
      id: accountIntegrations.id,
      accountId: accountIntegrations.accountId,
    })
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.provider, "github_app"),
        eq(accountIntegrations.externalId, input.installationId),
      ),
    );
  if (!installation) return [];
  // The installation id discovers the account, not its targets. Enumerate only
  // after taking the same prefix that protects target creation and retirement.
  const account = await lockAccountDeletionAuthority(tx, installation.accountId, "update");
  if (account.deletionStartedAt) return [];
  await lockRemoteCoverage(tx, installation.accountId);
  const candidates = await tx
    .select({
      remoteId: projectGitRemotes.id,
      projectId: projectGitRemotes.projectId,
    })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.state, "attached"),
        eq(projectGitRemotes.accountId, installation.accountId),
        eq(projectGitRemotes.gitProvider, "github"),
        eq(projectGitRemotes.origin, repository.origin),
        eq(projectGitRemotes.forgeRepoId, repository.id),
      ),
    )
    .orderBy(asc(projectGitRemotes.projectId), asc(projectGitRemotes.id));
  const targets: RemoteHookRetryEnvelope[] = [];
  for (const candidate of candidates) {
    const ref = { ...candidate, accountId: installation.accountId };
    try {
      const { anchor } = await requireRemoteSelection(tx, ref);
      if (
        anchor.kind !== "github_app" ||
        anchor.integrationId !== installation.id ||
        anchor.installationId !== input.installationId ||
        anchor.provider !== "github" ||
        anchor.forgeRepoId !== repository.id ||
        new URL(anchor.repoUrl).origin !== repository.origin
      )
        continue;
      targets.push({
        ...envelope,
        target: {
          ...ref,
          provider: "github",
          origin: repository.origin,
          forgeRepoId: repository.id,
          repoUrl: anchor.repoUrl,
        },
        source: {
          kind: "installation",
          integrationId: anchor.integrationId,
          installationId,
          lifecycleRevision: anchor.lifecycleRevision,
          accessRevision: anchor.accessRevision,
        },
      });
    } catch (error) {
      if (!(error instanceof CoverageChangedError)) throw error;
    }
  }
  if (
    !targets.length &&
    input.event === "push" &&
    typeof input.payload.ref === "string" &&
    input.payload.ref.startsWith("refs/tags/")
  ) {
    // Only first admission has this locked installation context. No target
    // means no observation, not a break in service for other repositories.
    const [bound] = await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, installation.id),
          eq(accountIntegrations.accountId, installation.accountId),
          eq(accountIntegrations.provider, "github_app"),
          eq(accountIntegrations.externalId, installationId),
        ),
      )
      .for("share");
    if (bound)
      await journaled(
        tx,
        tagRepoKey({
          accountId: installation.accountId,
          provider: "github",
          origin: repository.origin,
          forgeRepoId: repository.id,
        }),
      );
  }
  return targets;
}

async function hasBoundReceipt(db: AppDb, input: VerifiedGithubAppInstallationDelivery) {
  const [row] = await db
    .select({ id: webhookDeliveries.id })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.scope, "installation"),
        eq(webhookDeliveries.installationId, input.installationId),
        eq(webhookDeliveries.deliveryId, input.deliveryId),
        isNotNull(webhookDeliveries.installationFanout),
      ),
    );
  return row !== undefined;
}

/** Compose only after cutover, with the receipt owner's first-bind and replay implementation. */
export function createRemoteGithubAppInstallationReceiver(
  deps: RemoteGithubAppFanoutDeps,
): VerifiedGithubAppInstallationReceiver {
  return async (db, input, { lifecycleBumped }) => {
    const routed = GITHUB_APP_ROUTED_EVENTS.has(input.event);
    try {
      // The event header is unsigned. A changed header must not redirect an
      // already-bound installation receipt to an inline lifecycle operation.
      if (!routed && !(await hasBoundReceipt(db, input))) return null;
      if (!lifecycleBumped)
        await db.transaction((tx) =>
          bumpInstallationReconcile(tx, input.installationId, { inlineReconcile: false }),
        );
      const outcome = await deps.fanout(
        db,
        input,
        (tx) => (routed ? initialRecipients(tx, input) : Promise.resolve([])),
        deps.consumer,
      );
      return remoteWebhookResponse(
        outcome === "in_progress" ? 202 : outcome === "rejected" ? 404 : 200,
        outcome,
      );
    } catch (error) {
      if (error instanceof WebhookDeliveryConflictError)
        return remoteWebhookResponse(409, "conflict");
      console.warn("[remote-webhook] installation admission failed", {
        installationId: input.installationId,
        error: error instanceof Error ? error.name : "error",
      });
      return remoteWebhookResponse(500, "failed");
    }
  };
}
