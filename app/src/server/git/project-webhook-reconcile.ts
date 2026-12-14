import { runForgeDueUnit, forgeDueCall } from "@/server/git/forge-retry";
import { eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects } from "@/server/db/schema";
import { RepoNotReadyError, type RepoProject } from "@/server/engine/repo";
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
import { projectHookMode, projectHookSelection } from "@/server/git/github-app/project-hook-mode";
import { publishProjectChanged } from "@/server/engine/user-signals";
import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import {
  captureWebhookSetupAttempt,
  classifyWebhookConnectionProblem,
  classifyWebhookSetupFailure,
  clearAppWebhookSetupFailure,
  recordWebhookSetupFailure,
  refineWebhookSetupAttempt,
} from "@/server/git/webhook-setup-failure";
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
 * does not match its selection is registered again with the selection.
 * An actionable hookless outcome is visible before a retry settles.
 */
async function reconcileProjectWebhookInner(
  db: AppDb,
  projectId: string,
  now?: Date,
): Promise<DueWorkOutcome> {
  const read = async () =>
    (
      await db
        .select(projectHookSelection())
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
    )[0];
  const first = await read();
  if (!first?.repoUrl) return { next: null };
  let project = first;
  let mode = (await projectHookMode(db, project)).mode;
  if (mode === "app") {
    await clearAppWebhookSetupFailure(db, projectId);
    return { next: null };
  }
  if (mode === "restore") return { next: null };
  let attempt = await captureWebhookSetupAttempt(db, project, "ordinary");
  const settleFailure = async (code: WebhookSetupFailureCode | null) => {
    if (!code) return;
    await recordWebhookSetupFailure(db, attempt, code);
    await publishProjectChanged(db, projectId);
  };
  const connectionFailure = async (snapshot: RepoProject) => {
    if (!snapshot.gitProvider || !snapshot.defaultBranch) return "connection_problem";
    const [connection] = await resolveProjectConnections(db, [snapshot]);
    return classifyWebhookConnectionProblem(connection?.problems ?? []);
  };
  try {
    if (project.gitProvider === "gitlab" && !project.forgeRepoId?.trim()) {
      if (await resolveBotForgeRepoId(db, { ...project, repoUrl: first.repoUrl })) {
        const repaired = await read();
        if (!repaired?.repoUrl) return { next: null };
        project = repaired;
        mode = (await projectHookMode(db, project)).mode;
        if (mode === "app") {
          await clearAppWebhookSetupFailure(db, projectId);
          return { next: null };
        }
        if (mode === "restore") return { next: null };
        attempt = await captureWebhookSetupAttempt(db, project, "ordinary");
      }
    }
    if (!project.connectionReady) {
      await settleFailure(await connectionFailure(project));
      return { next: null };
    }
    const selected = await resolveOptionalGitCredential(db, {
      projectId,
      op: "webhook_admin",
      actor: null,
    });
    if (isWebhookReconciled(project, selected)) {
      if (!project.webhookId) await settleFailure(selected ? "bot_denied" : "token_missing");
      return { next: null };
    }
    const outcome = await setupProjectWebhook(db, project, null, {
      ordinaryReconcile: true,
      onRepositoryResolved: refineWebhookSetupAttempt(attempt),
    });
    if (outcome === "registered") await publishProjectChanged(db, project.id);
    else await settleFailure(classifyWebhookSetupFailure(outcome));
    return { next: null };
  } catch (error) {
    const err = error as Error;
    const wait = await repositoryRuntimeWait(db, project.accountId, err, now);
    if (wait) return wait;
    let code = classifyWebhookSetupFailure(err);
    if (code === "runtime_unavailable" && !project.connectionReady)
      code = await connectionFailure(project);
    await settleFailure(code);
    if (err instanceof RepoNotReadyError) return { next: null };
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
