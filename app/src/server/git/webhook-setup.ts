import { resolvedCredentialIdentity } from "./credential-identity";
import { selectedCredentialRelation } from "./connection-candidates";
import { repositoryScopeKeySql } from "./repository-scope-sql";
import { forgeDueCall } from "./forge-retry";
import {
  clearExternalFailureCauses,
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
  clearExternalFailureCause,
  withExternalCause,
} from "@/server/external-failure";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { ProjectDeletionStartedError } from "@/server/db/normal-work-authority";
import {
  withHandoffProjectLabelWrite,
  withHandoffHistoryRetry,
} from "@/server/engine/handoff-reference-history";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import {
  unknownWebhookRegistrations,
  recordRecoveredWebhook,
  restoreDeniedWebhook,
  claimWebhookRegistration,
  registrationFence,
  recordCreatedWebhook,
  failWebhookRegistration,
  failedWebhookRegistrations,
  cleanupRegistrationFence,
  completeRegistrationCleanup,
  beginGithubWebhookRegistration,
  beginWebhookUpdate,
  failWebhookUpdate,
  retireWebhookRegistration,
  settleWebhookUpdate,
  UPGRADE_RETRY_MS,
} from "@/server/git/webhook-registration";
import {
  deleteHookThroughCleanup,
  recordHookCleanupTarget,
  readHookCleanupOutcome,
  type HookCleanupTarget,
} from "@/server/git/hook-cleanup";
import { WebhookRegistrationChangedError, WebhookTargetChangedError } from "@/server/git/errors";
import { armProjectWebhookReconciles } from "@/server/git/gitlab-bot/webhook-reconcile";
import { publishNoticesToConnectedMembers } from "@/server/engine/user-signals";

export { WebhookTargetChangedError } from "@/server/git/errors";
import {
  loadProjectHookMode,
  lockWebhookRestoreClaim,
  projectHookMode,
  type WebhookRestoreClaim,
} from "@/server/git/github-app/project-hook-mode";
import { armProjectHookReconcile } from "@/server/git/github-app/project-hook-demand";
import {
  gitTransportTokenBinding,
  sameGitTransportTokenOrigin,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { TRPCError } from "@trpc/server";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import { projectRepoSelection } from "@/server/engine/repo";

import {
  readProjectPat,
  resolveOptionalGitCredential,
  type GitActor,
  type ResolvedGitCredential,
} from "@/server/git/credentials";
import type { CoverageFence } from "@/lib/connection-label";
import { assertCoverageFence } from "@/server/git/connection";
import { deleteSecrets, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { getDb } from "@/server/db/client";
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
import { armProjectRetentionPolicyChange } from "@/server/scheduler/due-work-producers";
import crypto from "node:crypto";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { WebhookBotDenied } from "@/server/db/json-types";
import { MILLISECOND_NOW, projectWebhookRegistrations, projects } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { createGitProviderForProject } from "@/server/git/provider";
import { resolveExternalPublicOrigin } from "@/server/lib/external-origin";

type ProjectRow = typeof projects.$inferSelect & { hasGitToken: boolean };

/**
 * The event set `createWebhook` subscribes. Bump it whenever that set grows:
 * every hook stored with a lower version gets the new events on its next
 * verified delivery (`upgradeProjectWebhookEvents`).
 *
 * 1: GitLab `job_events`, GitHub `workflow_job` (live CI job progress).
 * 2: GitHub `pull_request_review_comment` (inline review comments).
 * 3: Forge routing events.
 * 4: GitHub check_suite/workflow_run and commit status settlement demand.
 */
export const WEBHOOK_EVENTS_VERSION = 4;

/** This process's own failed upgrades; a cheap pre-check before the shared gate in `beginWebhookUpdate`. */
const upgradeFailedAt = new Map<string, number>();

/**
 * Guard both webhook writers against the `(repoUrl, webhookId)` pair they read.
 * `webhook_id` is nullable, so the comparison must be NULL-safe.
 */
function stillMatches(project: Pick<ProjectRow, "id" | "repoUrl" | "webhookId">) {
  return and(
    eq(projects.id, project.id),
    sql`${projects.repoUrl} IS NOT DISTINCT FROM ${project.repoUrl}`,
    sql`${projects.webhookId} IS NOT DISTINCT FROM ${project.webhookId}`,
  );
}

/**
 * `repoUrl` is user-supplied and both parsers accept userinfo, so a stored URL
 * can carry a PAT (`https://x-access-token:<pat>@github.com/o/r`). Never log it
 * raw — keep only origin + path, and only when it parses.
 */
export function repoUrlForLog(repoUrl: string | null): string {
  if (!repoUrl) return "<no repo>";
  try {
    const url = new URL(repoUrl);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "<unparseable repo url>";
  }
}

/**
 * The single way this module reports a hook it failed to delete. Every delete
 * here is best-effort by design — we will not fail a user's repo change over an
 * unreachable provider — but "best-effort" has to mean *stated*, not silently
 * assumed to have worked. A hook we could not remove keeps delivering to us
 * from a repository the project no longer tracks, and once the row is cleared
 * nothing else in the system remembers it exists, so this log line is the only
 * record an operator can act on: it names the project, the hook id and the
 * repository (credentials stripped) needed to remove it by hand.
 *
 * The wording claims an UNCONFIRMED outcome, never a confirmed orphan: no
 * failed delete tells us whether the hook survived (a 500 may still have
 * removed it, and a GitLab 404 may mean the token simply cannot see the
 * project any more). A false alarm costs an operator a minute of looking; the
 * opposite error — a live hook on an untracked repository with nothing
 * recording it — is the state this reporting exists to eliminate.
 *
 * `console.error`, not `warn`: this is residue someone has to clean up.
 */
export function reportOrphanedWebhook(
  projectId: string,
  repoUrl: string | null,
  webhookId: string,
  err: Error,
): void {
  console.error(
    `[webhook] ORPHANED HOOK (UNCONFIRMED) — project ${projectId}: deleting hook ${webhookId} on ${repoUrlForLog(repoUrl)} did not confirm success, so it may still be active and delivering; check that repository's webhook settings and remove it if present:`,
    err,
  );
}

/**
 * Delete the hook named by `project.webhookId` using a provider client built
 * from THAT row — for a repo re-point the caller passes the pre-change
 * snapshot, so the delete lands on the repository that actually hosts the hook
 * rather than on the new one (where the id means nothing, or worse, means
 * somebody else's hook).
 *
 * Never throws: an unreachable old repo (revoked token, deleted repo,
 * 404/403) is something we record by clearing our own columns, not a reason
 * to refuse the repo change. The delete runs through the hook's cleanup row,
 * whose job retries it with the PAT. Callers clear `webhookId` /
 * `webhookSecret` regardless of the outcome.
 */
export async function unregisterProjectWebhook(
  project: ProjectRow,
  db: AppDb = getDb(),
  credential?: ResolvedGitCredential | null,
  actor: GitActor = null,
): Promise<void> {
  if (!project.webhookId || !project.gitProvider || !project.repoUrl) return;
  try {
    await deleteHookThroughCleanup(
      db,
      {
        accountId: project.accountId,
        projectId: project.id,
        repoUrl: project.repoUrl,
        provider: project.gitProvider,
        hookId: project.webhookId,
      },
      credential,
      actor,
    );
  } catch (err) {
    reportOrphanedWebhook(project.id, project.repoUrl, project.webhookId, err as Error);
  }
}

export interface SetupWebhookOptions {
  credential?: "pat";
  ordinaryReconcile?: boolean;
  onRepositoryResolved?: (repoId: string) => void;
  reconcile?: WebhookRestoreClaim;
}

/** `setupProjectWebhook` outcome. `bot_denied`: the selected bot got 403 and no PAT can register. */
export type WebhookSetupOutcome = "registered" | "no_public_origin" | "bot_denied";

/** The bot is below Maintainer: GitLab refuses hook administration. */
function isHookAdminDenied(error: Error): boolean {
  return (
    error instanceof GitProviderError &&
    error.errorClass !== "rate_limited" &&
    error.wireDetail?.providerClass !== "rate_limited" &&
    (error.errorClass === "forbidden" || error.statusCode === 403)
  );
}

class BotHookDenied extends Error {}

/** The selected credential is a bot recorded as denied at its current revision. */
export function selectedBotDenied(
  project: Pick<ProjectRow, "webhookBotDenied">,
  selected: ResolvedGitCredential | null,
): WebhookBotDenied | null {
  const fence = selected?.principal === "gitlab_bot" ? selected.coverageFence : null;
  const denied = project.webhookBotDenied;
  return fence &&
    denied?.integrationId === fence.integrationId &&
    denied.lifecycleRevision === fence.lifecycleRevision
    ? denied
    : null;
}

/** Registrar recorded for a credential: the coverage integration, null for the PAT. */
function registrarOf(credential: ResolvedGitCredential): string | null {
  return credential.principal === "pat" ? null : (credential.coverageFence?.integrationId ?? null);
}

/**
 * (Re-)register the project webhook with the git provider and persist the new
 * id + secret, the registrar, and the bot denial state. Deletes any prior
 * webhookId first.
 *
 * Returns `no_public_origin` (without throwing) when the public origin env is
 * not configured, so auto-callers at project creation no-op cleanly. Provider
 * errors propagate so manual UI flows can surface them.
 *
 * Replacing a hook sets `webhookReplacementPendingAt` before the delete. Only
 * a successful registration write clears it, so a creation that fails after
 * the delete stays visible to the hook reconcile.
 *
 * A selected GitLab bot that gets 403 on hook administration is recorded in
 * `webhookBotDenied` at its revision. The project PAT then registers the hook
 * when one exists; otherwise nothing else changes and `bot_denied` returns.
 *
 * The persist is compare-and-set on the `(repoUrl, webhookId)` this call read:
 * a `project.update` that re-points the repository concurrently must not have
 * its cleanup undone by a hook we created against the old repository. On a miss
 * the new hook is deleted again and {@link WebhookTargetChangedError} is thrown.
 */
export async function setupProjectWebhook(
  db: AppDb,
  project: ProjectRow,
  actor: GitActor = null,
  options: SetupWebhookOptions = {},
): Promise<WebhookSetupOutcome> {
  // Deliberately use the raw resolver, not
  // `resolveUsableExternalPublicOrigin`: a localhost dev or CI instance
  // registers a loopback webhook against a local git provider, and that must
  // keep working. Invalid configuration is surfaced as a typed outcome.
  let origin: string;
  try {
    origin = resolveExternalPublicOrigin();
  } catch {
    return "no_public_origin";
  }
  if (!origin) return "no_public_origin";
  const sampled = await loadProjectHookMode(db, project.id);
  if (sampled?.mode === "app" || (options.ordinaryReconcile && sampled?.mode === "restore"))
    throw new WebhookTargetChangedError();
  const webhookUrl = `${origin}/api/webhooks/${project.id}`;

  const selected =
    options.credential === "pat"
      ? await readProjectPat(db, project.id)
      : await resolveOptionalGitCredential(db, {
          projectId: project.id,
          op: "webhook_admin",
          actor,
        });
  let current = project;
  let denial = selectedBotDenied(project, selected);
  // Undefined resolves the selection per op, so minted tokens refresh as usual.
  let credential: ResolvedGitCredential | "pat" | undefined = options.credential;
  if (denial) {
    const pat = await readProjectPat(db, project.id);
    if (!pat) return "bot_denied";
    credential = pat;
  }
  const botFence = selected?.principal === "gitlab_bot" ? selected.coverageFence : null;
  try {
    await registerWith(db, {
      project,
      options,
      credential,
      asBot: !denial && botFence !== null,
      actor,
      webhookUrl,
      denial,
      onCurrent: (next) => {
        current = next;
      },
    });
    return "registered";
  } catch (error) {
    if (!(error instanceof BotHookDenied) || !botFence) throw error;
  }
  denial = { integrationId: botFence.integrationId, lifecycleRevision: botFence.lifecycleRevision };
  await db.update(projects).set({ webhookBotDenied: denial }).where(stillMatches(current));
  const pat = await readProjectPat(db, project.id);
  if (!pat) return "bot_denied";
  await registerWith(db, {
    project: current,
    options,
    credential: pat,
    asBot: false,
    actor,
    webhookUrl,
    denial,
    onCurrent: () => undefined,
  });
  return "registered";
}

async function registerWith(
  db: AppDb,
  input: {
    project: ProjectRow;
    /** Undefined resolves the selection per op. */
    credential: ResolvedGitCredential | "pat" | undefined;
    options: SetupWebhookOptions;
    /** The credential is a GitLab bot: a 403 on hook admin is a denial. */
    asBot: boolean;
    actor: GitActor;
    webhookUrl: string;
    denial: WebhookBotDenied | null;
    onCurrent: (project: ProjectRow) => void;
  },
): Promise<void> {
  const heldCredential =
    typeof input.credential === "object"
      ? (resolvedCredentialIdentity(input.credential) ?? undefined)
      : undefined;
  const servingProvider = await forgeDueCall(
    () =>
      createGitProviderForProject(db, {
        projectId: input.project.id,
        actor: input.actor,
        credential: input.credential,
      }),
    () => false,
    undefined,
    "registerWebhook",
    undefined,
    heldCredential,
  );
  const repo = servingProvider.repository;
  if (
    repo.repoUrl !== input.project.repoUrl ||
    repo.provider !== input.project.gitProvider ||
    repo.accountId !== input.project.accountId ||
    (input.project.forgeRepoId?.trim() && repo.forgeRepoId !== input.project.forgeRepoId)
  )
    throw new WebhookTargetChangedError();
  if (repo.forgeRepoId) input.options.onRepositoryResolved?.(repo.forgeRepoId);
  await servingProvider.admitRuntime();
  if (input.project.gitProvider === "gitlab") return registerOwnedGitlabWebhook(db, input);
  let project = input.project;
  const { options } = input;
  const secret = crypto.randomBytes(32).toString("hex");
  const createdCredential: { value: ResolvedGitCredential | null } = { value: null };
  const gitProvider = await forgeDueCall(
    () =>
      createGitProviderForProject(db, {
        projectId: project.id,
        actor: input.actor,
        credential: input.credential,
      }),
    () => false,
    undefined,
    "registerWebhook",
    undefined,
    heldCredential,
  );
  const repository = gitProvider.repository;
  if (repository.repoUrl !== project.repoUrl || repository.provider !== project.gitProvider)
    throw new WebhookTargetChangedError();
  const { asBot } = input;
  const target = (hookId: string): HookCleanupTarget => ({
    accountId: repository.accountId,
    projectId: project.id,
    repoUrl: repository.repoUrl,
    provider: repository.provider,
    hookId,
  });

  if (project.webhookId) {
    const replaced = project.webhookId;
    const [pending] = await db
      .update(projects)
      .set({
        webhookReplacementPendingAt: sql`coalesce(${projects.webhookReplacementPendingAt}, ${MILLISECOND_NOW})`,
      })
      .where(stillMatches(project))
      .returning();
    if (!pending) throw new WebhookTargetChangedError();
    let deleted = false;
    try {
      deleted =
        (await deleteHookThroughCleanup(
          db,
          target(replaced),
          input.credential,
          input.actor,
          {},
        )) === "deleted";
    } catch (err) {
      if (asBot && isHookAdminDenied(err as Error)) throw new BotHookDenied();
      // Same repo, so the prior hook stays behind alongside the new one and
      // double-delivers until someone removes it.
      reportOrphanedWebhook(project.id, project.repoUrl, replaced, err as Error);
    }
    // The compare-and-set keeps the hook id this call read, or the null the
    // confirmed cleanup wrote. A hook another setup registered meanwhile makes
    // the final write miss, so that hook stays tracked and ours is compensated.
    if (deleted) {
      const [cleared] = await db
        .update(projects)
        .set({ webhookId: null, webhookSecret: null, webhookIntegrationId: null })
        .where(
          and(
            eq(projects.id, project.id),
            sql`${projects.repoUrl} IS NOT DISTINCT FROM ${project.repoUrl}`,
            or(isNull(projects.webhookId), eq(projects.webhookId, replaced)),
          ),
        )
        .returning(projectRepoSelection());
      if (!cleared) throw new WebhookTargetChangedError();
      project = cleared;
      input.onCurrent(cleared);
    }
  }

  const attemptId = await beginGithubWebhookRegistration(db, project).catch((error: Error) => {
    if (error instanceof WebhookRegistrationChangedError) throw new WebhookTargetChangedError();
    throw error;
  });
  let result: { id: string };
  let createStarted = false;
  try {
    const creator = await forgeDueCall(
      async () =>
        createGitProviderForProject(db, {
          projectId: project.id,
          actor: input.actor,
          credential: input.credential,
          webhookFence: await registrationFence(db, project, attemptId),
          onCredentialUsed: (op, credential) => {
            if (op.type === "registerWebhook") createdCredential.value = credential;
          },
        }),
      () => false,
      undefined,
      "registerWebhook",
      undefined,
      heldCredential,
    );
    createStarted = true;
    result = await forgeDueCall(
      () =>
        creator.createWebhook({
          webhookUrl: input.webhookUrl,
          secret,
        }),
      () => true,
      undefined,
      "registerWebhook",
      undefined,
      heldCredential,
    );
  } catch (err) {
    const error = err as Error;
    if (
      createStarted &&
      !(error instanceof WebhookRegistrationChangedError) &&
      !(error instanceof RuntimeRequiredError) &&
      // Deletion refuses the call before it is sent.
      !(error instanceof ProjectDeletionStartedError) &&
      !(error instanceof AccountDeletionStartedError) &&
      (!(error instanceof GitProviderError) ||
        ["ambiguous", "transient", "deadline"].includes(error.errorClass ?? ""))
    ) {
      await failWebhookRegistration(db, attemptId, true);
      reportOrphanedWebhook(
        project.id,
        project.repoUrl,
        `unknown, registration attempt ${attemptId}`,
        error,
      );
    } else await retireWebhookRegistration(db, attemptId);
    if (error instanceof WebhookRegistrationChangedError) throw new WebhookTargetChangedError();
    if (asBot && isHookAdminDenied(error)) throw new BotHookDenied();
    throw error;
  }
  const created = result;
  const registrar = createdCredential.value ? registrarOf(createdCredential.value) : null;

  const compensate = async () => {
    try {
      await deleteHookThroughCleanup(
        db,
        target(created.id),
        createdCredential.value,
        input.actor,
        {},
      );
    } catch (err) {
      reportOrphanedWebhook(project.id, repository.repoUrl, created.id, err as Error);
    }
    await retireWebhookRegistration(db, attemptId);
  };
  const written = await recordCreatedWebhook(db, attemptId, created.id)
    .then(() =>
      writeRegisteredWebhook(
        db,
        project,
        options,
        created,
        secret,
        registrar,
        input.denial,
        attemptId,
      ),
    )
    .catch(async (error: Error) => {
      await compensate();
      if (error instanceof WebhookRegistrationChangedError) throw new WebhookTargetChangedError();
      throw error;
    });

  if (written.length === 0) {
    await compensate();
    throw new WebhookTargetChangedError();
  }
}

async function registerOwnedGitlabWebhook(db: AppDb, input: Parameters<typeof registerWith>[1]) {
  const heldCredential =
    typeof input.credential === "object"
      ? (resolvedCredentialIdentity(input.credential) ?? undefined)
      : undefined;
  const claimed = await claimWebhookRegistration(db, input.project).catch((error: Error) => {
    if (error instanceof WebhookRegistrationChangedError) throw new WebhookTargetChangedError();
    throw error;
  });
  input.onCurrent(claimed.project);
  if (claimed.kind === "reuse") return;
  const { project, attemptId } = claimed;
  const repoUrl = project.repoUrl;
  if (!repoUrl) throw new WebhookTargetChangedError();
  let hookId: string | undefined;
  let createStarted = false;
  let secret = crypto.randomBytes(32).toString("hex");
  const signingSecret = `whsec_${crypto.randomBytes(32).toString("base64")}`;
  const createdCredential: { value: ResolvedGitCredential | null } = { value: null };
  const cleanup = async (
    ownedAttempt: string,
    ownedId: string,
    frozen: ResolvedGitCredential | null,
    retired = false,
  ) => {
    const fence = await cleanupRegistrationFence(db, project.id, ownedAttempt, ownedId);
    if (!fence) return false;
    const target: HookCleanupTarget = {
      accountId: project.accountId,
      projectId: project.id,
      repoUrl,
      provider: "gitlab",
      hookId: ownedId,
    };
    // Only a provider-confirmed delete settles the attempt; a cancelled or
    // abandoned target is re-armed, and another caller's live claim is left to it.
    if ((await readHookCleanupOutcome(db, target)) !== "deleted") {
      const outcome = await deleteHookThroughCleanup(
        db,
        target,
        frozen ?? input.credential,
        input.actor,
        {
          webhookFence: fence,

          allowCredentialFallback: input.asBot && input.project.hasGitToken,
        },
      );
      if (outcome === "in_progress") return true;
    }
    if (retired) {
      await db
        .update(projects)
        .set({ webhookSecret: null, webhookIntegrationId: null })
        .where(
          and(
            stillMatches(project),
            sql`${projects.webhookSecret} IS NOT DISTINCT FROM ${project.webhookSecret}`,
          ),
        );
    }
    await completeRegistrationCleanup(db, ownedAttempt);
    return true;
  };
  try {
    for (const unknown of await unknownWebhookRegistrations(db, project)) {
      await registrationFence(db, project, attemptId);
      try {
        const recovery = await forgeDueCall(
          async () =>
            createGitProviderForProject(db, {
              projectId: project.id,
              actor: input.actor,
              credential: input.credential,
              webhookFence: {
                projectId: project.id,
                attemptId: unknown.id,
                expectedWebhookId: project.webhookId,
              },
            }),
          () => false,
          undefined,
          "findWebhookRegistration",
          undefined,
          heldCredential,
        );
        const found = await forgeDueCall(
          () =>
            recovery.findWebhookRegistration({
              registrationId: unknown.id,
              webhookUrl: input.webhookUrl,
            }),
          () => true,
          undefined,
          "findWebhookRegistration",
          undefined,
          heldCredential,
        );
        if (found.id) await recordRecoveredWebhook(db, unknown.id, found.id);
      } catch (error) {
        if (error instanceof WebhookRegistrationChangedError) throw error;
        if (!(error instanceof RuntimeRequiredError))
          reportOrphanedWebhook(
            project.id,
            unknown.repoUrl,
            `unknown, registration attempt ${unknown.id}`,
            error as Error,
          );
      }
    }
    let precedingDeletionAttempted = false;
    for (const failed of await failedWebhookRegistrations(db, project)) {
      if (!failed.webhookId) continue;
      await registrationFence(db, project, attemptId);
      const mayRestorePreceding =
        !precedingDeletionAttempted || failed.webhookId === input.project.webhookId;
      if (failed.webhookId === input.project.webhookId) precedingDeletionAttempted = true;
      try {
        if (
          !(await cleanup(
            failed.id,
            failed.webhookId,
            null,
            failed.expectedWebhookId === failed.webhookId,
          ))
        )
          throw new WebhookRegistrationChangedError();
      } catch (error) {
        if (error instanceof WebhookRegistrationChangedError) throw error;
        if (input.asBot && isHookAdminDenied(error as Error)) {
          if (mayRestorePreceding) {
            const restored = await restoreDeniedWebhook(db, input.project, attemptId);
            if (restored) input.onCurrent(restored);
          }
          throw new BotHookDenied();
        }
        reportOrphanedWebhook(project.id, failed.repoUrl, failed.webhookId, error as Error);
      }
    }
    const provider = await forgeDueCall(
      async () =>
        createGitProviderForProject(db, {
          projectId: project.id,
          actor: input.actor,
          credential: input.credential,
          webhookFence: await registrationFence(db, project, attemptId),
          onCredentialUsed: (op, credential) => {
            if (op.type === "registerWebhook") createdCredential.value = credential;
          },
        }),
      () => false,
      undefined,
      "registerWebhook",
      undefined,
      heldCredential,
    );
    createStarted = true;
    const created = await forgeDueCall(
      () =>
        provider.createWebhook({
          webhookUrl: input.webhookUrl,
          secret,
          signingSecret,
          deferActivation: true,
          registrationId: attemptId,
        }),
      () => true,
      undefined,
      "registerWebhook",
      undefined,
      heldCredential,
    );
    hookId = created.id;
    await recordCreatedWebhook(db, attemptId, hookId);
    if (created.signed) secret = signingSecret;
    if (created.pendingActivation) {
      await registrationFence(db, project, attemptId);
      await forgeDueCall(
        () =>
          provider.updateWebhookEvents({
            webhookId: created.id,
            webhookUrl: input.webhookUrl,
            secret,
            disabled: true,
          }),
        () => true,
        undefined,
        "updateWebhookEvents",
        undefined,
        heldCredential,
      );
      await registrationFence(db, project, attemptId);
      await forgeDueCall(
        () =>
          provider.updateWebhookEvents({
            webhookId: created.id,
            webhookUrl: input.webhookUrl,
            secret,
          }),
        () => true,
        undefined,
        "updateWebhookEvents",
        undefined,
        heldCredential,
      );
    }
    const registrar = createdCredential.value ? registrarOf(createdCredential.value) : null;
    const written = await writeRegisteredWebhook(
      db,
      project,
      input.options,
      created,
      secret,
      registrar,
      input.denial,
      attemptId,
    );
    if (!written.length) throw new WebhookRegistrationChangedError();
  } catch (error) {
    if (hookId) {
      await failWebhookRegistration(db, attemptId, false);
      try {
        await cleanup(attemptId, hookId, createdCredential.value);
      } catch (cleanupError) {
        reportOrphanedWebhook(project.id, project.repoUrl, hookId, cleanupError as Error);
      }
    } else if (
      createStarted &&
      !(error instanceof WebhookRegistrationChangedError) &&
      (!(error instanceof GitProviderError) ||
        ["ambiguous", "transient", "deadline"].includes(error.errorClass ?? ""))
    ) {
      await failWebhookRegistration(db, attemptId, true);
      reportOrphanedWebhook(
        project.id,
        project.repoUrl,
        `unknown, registration attempt ${attemptId}`,
        error as Error,
      );
    } else {
      await completeRegistrationCleanup(db, attemptId);
    }
    const [current] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, project.id));
    if (
      current &&
      current.repoUrl === project.repoUrl &&
      current.gitProvider === "gitlab" &&
      current.webhookId &&
      current.webhookSecret &&
      current.webhookId !== project.webhookId &&
      !(error instanceof BotHookDenied && current.webhookId === input.project.webhookId)
    ) {
      input.onCurrent(current);
      return;
    }
    if (error instanceof WebhookRegistrationChangedError) throw new WebhookTargetChangedError();
    if (input.asBot && isHookAdminDenied(error as Error)) throw new BotHookDenied();
    throw error;
  }
}

async function writeRegisteredWebhook(
  db: AppDb,
  project: ProjectRow,
  options: SetupWebhookOptions,
  result: { id: string },
  secret: string,
  registrar: string | null,
  denial: WebhookBotDenied | null,
  attemptId?: string,
) {
  const beforeLock = await loadProjectHookMode(db, project.id);
  const { written, clearedFailure } = await db.transaction(async (tx) => {
    if (beforeLock?.mode === "app") await assertCoverageFence(tx, beforeLock.connection.fence);
    const [current] = await tx
      .select({
        ...projectRepoSelection(),
        webhookCutoverIntegrationId: projects.webhookCutoverIntegrationId,
      })
      .from(projects)
      .where(eq(projects.id, project.id))
      .for("no key update");
    if (!current) return { written: [], clearedFailure: false };
    const desired = await projectHookMode(tx, current);
    if (desired.mode === "app" || (options.ordinaryReconcile && desired.mode === "restore"))
      return { written: [], clearedFailure: false };
    if (options.reconcile) {
      const witness = options.reconcile;
      if (
        current.webhookCutoverIntegrationId !== witness.cutoverIntegrationId ||
        desired.mode !== "restore"
      )
        return { written: [], clearedFailure: false };
      if (!(await lockWebhookRestoreClaim(tx, project.id, witness)))
        return { written: [], clearedFailure: false };
    }
    if (attemptId) {
      const [attempt] = await tx
        .select()
        .from(projectWebhookRegistrations)
        .where(eq(projectWebhookRegistrations.id, attemptId))
        .for("update");
      if (
        attempt?.state !== "ready" ||
        attempt.webhookId !== result.id ||
        attempt.projectId !== project.id ||
        attempt.repoUrl !== project.repoUrl
      )
        return { written: [], clearedFailure: false };
    }
    const written = await tx
      .update(projects)
      .set({
        webhookSecret: encryptAppSecret(
          { table: "projects", column: "webhook_secret_ciphertext", rowId: project.id },
          secret,
        ),
        webhookId: result.id,
        webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
        webhookIntegrationId: registrar,
        webhookReplacementPendingAt: null,
        webhookBotDenied: registrar === null ? denial : null,
        webhookSetupFailure: null,
        webhookCutoverIntegrationId:
          desired.mode === "restore" ? null : current.webhookCutoverIntegrationId,
      })
      .where(
        and(
          stillMatches(project),
          eq(projects.accountId, project.accountId),
          sql`${projects.gitProvider} IS NOT DISTINCT FROM ${project.gitProvider}`,
        ),
      )
      .returning({ id: projects.id });
    if (written.length && attemptId) await retireWebhookRegistration(tx, attemptId);
    return { written, clearedFailure: written.length > 0 && current.webhookSetupFailure !== null };
  });
  if (clearedFailure) await publishNoticesToConnectedMembers(db, project.accountId);
  return written;
}

/**
 * Subscribe the project's existing hook to the events added since it was
 * registered, then record `WEBHOOK_EVENTS_VERSION`. Called by the webhook
 * route after a verified delivery. Admission (`beginWebhookUpdate`) sends one
 * upgrade per hook and version across replicas; a failure, including an
 * unconfirmed send, is retried by a delivery at least an hour later, so a token
 * without hook scope costs at most one provider call per hour. Never throws.
 * The version write is compare-and-set on `(repoUrl, webhookId)`, so a hook
 * re-registered meanwhile keeps the version its registration wrote.
 */
export async function upgradeProjectWebhookEvents(
  db: AppDb,
  project: ProjectRow,
  now: number = Date.now(),
): Promise<void> {
  if (!project.webhookId || project.webhookEventsVersion >= WEBHOOK_EVENTS_VERSION) return;
  const webhookId = project.webhookId;
  const failedAt = upgradeFailedAt.get(project.id);
  if (failedAt !== undefined && now - failedAt < UPGRADE_RETRY_MS) return;
  const origin = resolveExternalPublicOrigin();
  if (!origin) return;
  const credential = selectedCredentialRelation(
    {
      projectId: sql`p.id`,
      accountId: sql`p.account_id`,
      provider: sql`p.git_provider`,
      repoUrl: sql`p.repo_url`,
      forgeRepoId: sql`p.forge_repo_id`,
    },
    { forcePat: sql`p.git_provider = 'github'` },
  );
  const admission = await externalCauseGate(
    db,
    {
      sql: sql`SELECT p.account_id, p.git_provider AS system,
    ${repositoryScopeKeySql({ provider: sql`p.git_provider`, repoUrl: sql`p.repo_url`, repoId: sql`p.forge_repo_id` })} AS scope_key,
    'forge_webhook_admin:updateWebhookEvents'::text AS work_kind, selected.credential_key
    FROM projects p CROSS JOIN LATERAL (${credential}) selected
    WHERE p.id = ${project.id} AND p.repo_url = ${project.repoUrl} AND p.git_provider = ${project.gitProvider}`,
    },
    { projectId: project.id },
  );
  if (admission.blocked) return;
  try {
    if (project.gitProvider === "gitlab" && !project.webhookSecret)
      throw new Error("GitLab webhook secret is missing");
    const secret =
      project.gitProvider === "gitlab" && project.webhookSecret
        ? decryptAppSecret(
            { table: "projects", column: "webhook_secret_ciphertext", rowId: project.id },
            project.webhookSecret,
          )
        : "";
    const fence = await beginWebhookUpdate(db, project, WEBHOOK_EVENTS_VERSION);
    if (!fence) return;
    try {
      const update = async () => {
        const gitProvider = await createGitProviderForProject(db, {
          projectId: project.id,
          actor: null,
          webhookFence: fence,
        });
        await gitProvider.updateWebhookEvents({
          webhookId,
          webhookUrl: `${origin}/api/webhooks/${project.id}`,
          secret,
        });
      };
      await withExternalCause(admission, update);
    } catch (err) {
      // Possibly sent: the target waits an hour on every replica, never resent sooner.
      await failWebhookUpdate(db, fence.attemptId);
      throw err;
    }
    await settleWebhookUpdate(db, project, fence);
    upgradeFailedAt.delete(project.id);
    if (admission.observedFailure) await clearExternalFailureCause(db, admission);
  } catch (err) {
    if (err instanceof Error)
      await recordExternalFailure(db, externalFailureReport(admission, err));
    upgradeFailedAt.set(project.id, now);
    console.warn(
      `[webhook] adding events to hook ${project.webhookId} of project ${project.id} on ${repoUrlForLog(project.repoUrl)} failed; next try in an hour:`,
      err,
    );
  }
}

/**
 * Apply `patch` to a project that is being re-pointed at a different
 * repository, clearing the webhook columns in the same statement, then
 * best-effort unregister the hook that lived on the OLD repository.
 *
 * Order matters twice over:
 * - the row is written FIRST, so a write that fails for an unrelated reason
 *   (a slug collision in the same call) leaves the old repo's hook intact and
 *   the row still describing it — never a row claiming a hook we already
 *   deleted;
 * - the delete uses the pre-change snapshot, so it targets the old repository,
 *   and a failure there cannot resurrect the cleared identifiers.
 *
 * The write is compare-and-set against the snapshot, which is also the race
 * cleanup: if a concurrent {@link setupProjectWebhook} persisted a hook on the
 * old repo in between, the guard misses, the re-read snapshot carries that new
 * hook id (still with the old repoUrl), and the retry unregisters it.
 *
 * `onCommitted` runs immediately after the successful write and BEFORE the
 * provider round-trip: the caller fences agents still holding old-repo
 * worktrees there, and a slow or hanging `deleteWebhook` must not stretch the
 * window in which they can push into the repository we just switched to.
 */
export async function repointProjectRepository(
  db: AppDb,
  snapshot: ProjectRow,
  patch: Partial<typeof projects.$inferInsert>,
  onCommitted: () => Promise<void>,
  token?: SealedSecretInput,
  actor: GitActor = null,
  /**
   * The coverage revisions the new repository was validated under; null when a
   * PAT validated it. Checked first in the write transaction, before the
   * project lock (integration, then project).
   */
  coverageFence: CoverageFence | null = null,
): Promise<"ok" | "gone" | "conflict"> {
  let current: ProjectRow = snapshot;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Old-hook cleanup is best-effort: a repository that lost its credential
    // still repoints, and its hook is reported as orphaned after commit.
    const previousCredential = current.webhookId
      ? await resolveOptionalGitCredential(db, {
          projectId: current.id,
          op: "webhook_admin",
          actor,
        }).catch(() => null)
      : null;
    const written = await withHandoffHistoryRetry(() =>
      mutateProjectQuotaPolicy(
        db,
        current.id,
        patch.autoResumeOnQuota,
        async (tx) => {
          const target = gitTransportTokenBinding(patch.repoUrl ?? current.repoUrl ?? "");
          const crossOrigin =
            current.repoUrl !== null &&
            !sameGitTransportTokenOrigin(current.repoUrl, patch.repoUrl ?? current.repoUrl);
          // A covered cross-origin repoint without a new token drops the PAT of
          // the old origin, and its owner identity with it.
          const dropStalePat = !token && crossOrigin && coverageFence !== null;
          const rows = await withHandoffProjectLabelWrite(
            tx,
            current.id,
            patch.slug,
            () =>
              tx
                .update(projects)
                .set({
                  ...patch,
                  ...(dropStalePat ? { gitTokenLogin: null, gitTokenEmail: null } : {}),
                  webhookId: null,
                  webhookSecret: null,
                  webhookEventsVersion: 0,
                  webhookIntegrationId: null,
                  webhookReplacementPendingAt: null,
                  webhookBotDenied: null,
                  webhookSetupFailure: null,
                })
                .where(stillMatches(current))
                .returning({ id: projects.id }),
            (rows) => rows.length > 0,
          );
          if (rows.length > 0) {
            if (current.webhookId && current.repoUrl && current.gitProvider)
              await recordHookCleanupTarget(tx, {
                accountId: current.accountId,
                projectId: current.id,
                repoUrl: current.repoUrl,
                provider: current.gitProvider,
                hookId: current.webhookId,
              });
            if (!token && crossOrigin && coverageFence === null)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Re-enter the repository token when changing its origin",
              });
            if (token) {
              requireSecretBinding(token.envelope, target);
              await putSealedSecret(tx, {
                accountId: current.accountId,
                scope: "project",
                scopeId: current.id,
                name: SECRET_NAMES.gitToken,
                ...token,
              });
            } else if (dropStalePat) {
              await deleteSecrets(tx, "project", current.id, [SECRET_NAMES.gitToken]);
            } else if (coverageFence === null) {
              const stored = await readProjectPat(tx, current.id);
              if (!stored)
                throw new TRPCError({ code: "BAD_REQUEST", message: "Repository token required" });
              requireSecretBinding(stored.envelope, target);
            }

            await clearExternalFailureCauses(
              tx,
              { accountId: current.accountId, projectId: current.id },
              "repository_saved",
            );
            await armProjectHookReconcile(tx, [current.id]);
            await armProjectWebhookReconciles(tx, [current.id]);
            await armProjectRetentionPolicyChange(tx, current.id, {
              taskData: patch.taskDataRetentionDays !== undefined,
              conversation: patch.conversationRetentionOverrideDays !== undefined,
            });
          }
          return rows;
        },
        { beforeProjectLock: (tx) => assertCoverageFence(tx, coverageFence) },
      ),
    );
    if (written.length > 0) {
      await onCommitted();
      await publishNoticesToConnectedMembers(db, current.accountId);
      if (current.webhookId && !previousCredential)
        reportOrphanedWebhook(
          current.id,
          current.repoUrl,
          current.webhookId,
          new Error("no credential reaches the old repository"),
        );
      await unregisterProjectWebhook(current, db, previousCredential, actor);
      return "ok";
    }
    const rows = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, snapshot.id))
      .limit(1);
    const fresh = rows[0];
    if (!fresh) return "gone";
    current = fresh;
  }
  return "conflict";
}
