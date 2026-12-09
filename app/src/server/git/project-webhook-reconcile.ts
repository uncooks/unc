import { runForgeDueUnit, forgeDueCall } from "@/server/git/forge-retry";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { projectRepoSelection, RepoNotReadyError, type RepoProject } from "@/server/engine/repo";
import { resolveOptionalGitCredential, type ResolvedGitCredential } from "@/server/git/credentials";
import { resolveProjectConnections, type ConnectionProjectInput } from "@/server/git/connection";
import { isTransientProviderError } from "@/server/external-failure/classify";
import { armProjectWebhookReconciles } from "@/server/git/gitlab-bot/webhook-reconcile";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import { ensureProjectRepositoryId } from "@/server/git/probe-repository";
import {
  selectedBotDenied,
  setupProjectWebhook,
  WebhookTargetChangedError,
} from "@/server/git/webhook-setup";
import { resolveExternalPublicOrigin } from "@/server/lib/external-origin";
import type { DueWorkOutcome } from "@/server/scheduler/due-work";
import { repositoryRuntimeWait } from "@/server/runtime/repository-reach";

/** Events one consumer pass claims. */
export const GITLAB_BOT_CHANGE_BATCH = 50;

/**
 * Whether the project's hook matches its current credential selection.
 *
 * - With a hook: no replacement pending, and the registrar equals the selected
 *   credential, or the selected bot is denied at its current revision.
 * - Without a hook: reconciled only when nothing can register. That is no
 *   selection, or a denied bot with no project PAT.
 */
export function isWebhookReconciled(
  project: Pick<
    RepoProject,
    | "webhookId"
    | "webhookIntegrationId"
    | "webhookReplacementPendingAt"
    | "webhookBotDenied"
    | "hasGitToken"
  >,
  selected: ResolvedGitCredential | null,
): boolean {
  const denied = selectedBotDenied(project, selected) !== null;
  if (project.webhookId === null) return !selected || (denied && !project.hasGitToken);
  if (project.webhookReplacementPendingAt !== null) return false;
  if (denied) return true;
  const selectedRegistrar =
    !selected || selected.principal === "pat"
      ? null
      : (selected.coverageFence?.integrationId ?? null);
  return project.webhookIntegrationId === selectedRegistrar;
}

/**
 * A GitLab bot that starts covering a stored project resolves its GitLab
 * project id with a host lookup on a connected runtime and writes it while the
 * row still names the same repository and no id. Until then the project is
 * not ready (`gitlab_bot_repository_unresolved`). Root preparation enforces
 * the shared identity-repair cause and serving-runtime admission. False when
 * no bot is the selected candidate or the row moved on.
 */
export async function resolveBotForgeRepoId(
  db: AppDb,
  project: ConnectionProjectInput & { repoUrl: string },
): Promise<boolean> {
  const [connection] = await resolveProjectConnections(db, [project]);
  const candidate = connection?.candidate;
  if (candidate?.kind !== "gitlab_bot") return false;
  return Boolean(
    await forgeDueCall(
      () => ensureProjectRepositoryId(db, project),
      () => false,
      undefined,
      "registerWebhook",
    ),
  );
}

/**
 * One run of the hook reconcile for a claimed project. A bot-covered project
 * without a GitLab project id resolves it first. A ready project whose hook
 * does not match its selection is registered again with the selection. Not
 * ready, no public origin, or nothing to do makes no hook call.
 */
async function reconcileProjectWebhookInner(
  db: AppDb,
  projectId: string,
  now?: Date,
): Promise<DueWorkOutcome> {
  const read = async () =>
    (
      await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
    )[0];
  let project = await read();
  if (!project?.repoUrl || !project.gitProvider) return { next: null };
  try {
    if (project.gitProvider === "gitlab" && !project.forgeRepoId?.trim()) {
      if (await resolveBotForgeRepoId(db, { ...project, repoUrl: project.repoUrl }))
        project = await read();
    }
    if (!project?.connectionReady) return { next: null };
    if (!resolveExternalPublicOrigin()) return { next: null };
    const selected = await resolveOptionalGitCredential(db, {
      projectId,
      op: "webhook_admin",
      actor: null,
    });
    if (isWebhookReconciled(project, selected)) return { next: null };
    const snapshot = project;
    await setupProjectWebhook(db, snapshot);
    return { next: null };
  } catch (error) {
    const err = error as Error;
    if (err instanceof RepoNotReadyError) return { next: null };
    const wait = await repositoryRuntimeWait(db, project?.accountId, err, now);
    if (wait) return wait;
    if (err instanceof WebhookTargetChangedError || isRuntimeRequiredError(err))
      return { retryable: err.name, error: err };
    if (isTransientProviderError(err)) return { retryable: "transient", error: err };
    console.warn(`[webhook] hook reconcile for project ${projectId} failed:`, err);
    return { retryable: "provider", error: err };
  }
}

/**
 * Claims pending gitlab_bot change events, marks them consumed, and arms a hook
 * reconcile for every GitLab project of their accounts that has a hook, a
 * pending replacement, a bot denial or no GitLab project id, all in one
 * transaction. Events of other
 * providers stay for their own consumers. Returns the number consumed.
 */
export function claimGitlabBotChangesSql(limit: number) {
  return sql`
      WITH claimed AS (
        SELECT ctid AS row_ctid FROM integration_change_events
        WHERE provider = 'gitlab_bot' AND consumed_at IS NULL
        ORDER BY id
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE integration_change_events e
      SET consumed_at = date_trunc('milliseconds', now())
      WHERE e.ctid = ANY(ARRAY(SELECT row_ctid FROM claimed))
      RETURNING e.account_id
    `;
}

export async function consumeGitlabBotChanges(
  db: AppDb,
  limit = GITLAB_BOT_CHANGE_BATCH,
): Promise<number> {
  return db.transaction(async (tx) => {
    const claimed = await tx.execute<{ account_id: string }>(claimGitlabBotChangesSql(limit));
    const accountIds = [...new Set(claimed.rows.map((row) => row.account_id))];
    if (accountIds.length === 0) return 0;
    const demand = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(
        sql`${projects.accountId} IN (${sql.join(
          accountIds.map((id) => sql`${id}`),
          sql`, `,
        )})
          AND ${projects.gitProvider} = 'gitlab'
          AND (${projects.webhookId} IS NOT NULL
            OR ${projects.webhookReplacementPendingAt} IS NOT NULL
            OR ${projects.webhookBotDenied} IS NOT NULL
            OR ${projects.forgeRepoId} IS NULL)`,
      );
    await armProjectWebhookReconciles(
      tx,
      demand.map((row) => row.id),
    );
    return claimed.rows.length;
  });
}

export async function reconcileProjectWebhook(
  db: AppDb,
  projectId: string,
  now?: Date,
): Promise<DueWorkOutcome> {
  return runForgeDueUnit(
    db,
    "project_webhook_reconciles",
    projectId,
    () => reconcileProjectWebhookInner(db, projectId, now),
    now,
  );
}
