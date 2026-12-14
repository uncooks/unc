import { and, eq, isNotNull, sql } from "drizzle-orm";
import { NO_CREDENTIAL_PROBLEM, type ConnectionProblem } from "@/lib/connection-label";
import type { AppDb } from "@/server/db/client";
import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import { projects } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { publishNoticesToConnectedMembers } from "@/server/engine/user-signals";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { projectConnectionTargetSql } from "./connection";
import { selectedCredentialRelation } from "./connection-candidates";
import {
  GitProviderError,
  ProjectRepositoryMismatchError,
  RepositoryIdentityPreparationError,
  WebhookAdminUnavailableError,
  WebhookRegistrationChangedError,
  WebhookTargetChangedError,
} from "./errors";
import {
  lockWebhookRestoreClaim,
  projectHookMode,
  projectHookSelection,
  type WebhookRestoreClaim,
} from "./github-app/project-hook-mode";
import { RepoNotReadyError } from "./repo-not-ready";
import { isRuntimeAbsentError } from "./runtime-required";
import type { SetupWebhookOptions, WebhookSetupOutcome } from "./webhook-setup";

export function classifyWebhookConnectionProblem(
  problems: readonly ConnectionProblem[],
): WebhookSetupFailureCode {
  return problems.length && problems.every(({ code }) => code === NO_CREDENTIAL_PROBLEM)
    ? "token_missing"
    : "connection_problem";
}

export function classifyWebhookSetupFailure(
  error: Error | WebhookSetupOutcome,
): WebhookSetupFailureCode | null {
  if (
    error === "registered" ||
    error instanceof WebhookTargetChangedError ||
    error instanceof WebhookRegistrationChangedError ||
    error instanceof ProjectRepositoryMismatchError ||
    error instanceof UnsentDispatchContentionError ||
    error instanceof ExternalAdmissionSupersededError
  )
    return null;
  if (error instanceof RepositoryIdentityPreparationError) {
    if (error.preparationDisposition === "wait" && !isRuntimeAbsentError(error)) return null;
    if (error.cause instanceof Error) return classifyWebhookSetupFailure(error.cause);
  }
  if (error === "no_public_origin") return "public_origin";
  if (error === "bot_denied") return "bot_denied";
  if (error instanceof WebhookAdminUnavailableError) return "token_missing";
  if (error instanceof RepoNotReadyError) return classifyWebhookConnectionProblem(error.problems);
  if (error instanceof Error && isRuntimeAbsentError(error)) return "runtime_unavailable";
  if (error instanceof GitProviderError) {
    const status = error.wireDetail?.httpStatus ?? error.statusCode;
    if (
      status === 429 ||
      error.errorClass === "rate_limited" ||
      error.wireDetail?.providerClass === "rate_limited"
    )
      return "rate_limited";
    switch (status) {
      case 401:
        return "token_invalid";
      case 403:
        return "token_permission";
      case 404:
        return "repo_not_found";
      case 422:
        return "provider_rejected";
    }
  }
  return "unknown";
}

type SetupTarget = Pick<
  typeof projects.$inferSelect,
  | "id"
  | "accountId"
  | "repoUrl"
  | "gitProvider"
  | "forgeRepoId"
  | "forgeAutomationEpoch"
  | "webhookCutoverIntegrationId"
>;

function sameTarget(a: SetupTarget, b: SetupTarget) {
  return (
    a.accountId === b.accountId &&
    a.repoUrl === b.repoUrl &&
    a.gitProvider === b.gitProvider &&
    a.forgeRepoId === b.forgeRepoId &&
    a.forgeAutomationEpoch === b.forgeAutomationEpoch &&
    a.webhookCutoverIntegrationId === b.webhookCutoverIntegrationId
  );
}

function credentialRevisions() {
  const target = projectConnectionTargetSql();
  const selected = selectedCredentialRelation(target);
  const pat = selectedCredentialRelation(target, { forcePat: true });
  return {
    selected: sql<string>`(SELECT credential_fingerprint::text FROM (${selected}) selected)`,
    // GitHub hook admin uses a PAT; a denied GitLab bot can fall back to one.
    pat: sql<string>`(SELECT credential_fingerprint::text FROM (${pat}) fallback)`,
  };
}

type WebhookSetupAttemptOwner = "interactive" | "ordinary" | { restore: WebhookRestoreClaim };

interface WebhookSetupAttempt {
  target: SetupTarget;
  selected: string;
  pat: string;
  startedAt: string;
  owner: WebhookSetupAttemptOwner;
}

export async function captureWebhookSetupAttempt(
  db: AppDb,
  target: SetupTarget,
  owner: WebhookSetupAttemptOwner = "interactive",
): Promise<WebhookSetupAttempt | null> {
  if (!target.repoUrl) return null;
  const [snapshot] = await db
    .select({
      id: projects.id,
      accountId: projects.accountId,
      repoUrl: projects.repoUrl,
      gitProvider: projects.gitProvider,
      forgeRepoId: projects.forgeRepoId,
      forgeAutomationEpoch: projects.forgeAutomationEpoch,
      webhookCutoverIntegrationId: projects.webhookCutoverIntegrationId,
      ...credentialRevisions(),
      // Retain database precision so attempt ordering is stable across replicas.
      startedAt: sql<string>`to_char(statement_timestamp() AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(projects)
    .where(eq(projects.id, target.id));
  if (!snapshot || !sameTarget(snapshot, target)) return null;
  return {
    target,
    selected: snapshot.selected,
    pat: snapshot.pat,
    startedAt: snapshot.startedAt,
    owner,
  };
}

/**
 * A provider's guarded repository preparation can fill a missing repository
 * id. Refine the target to that id, retaining its original credential and
 * generation witnesses.
 */
export function refineWebhookSetupAttempt(attempt: WebhookSetupAttempt | null) {
  return (repoId: string) => {
    if (attempt && !attempt.target.forgeRepoId?.trim())
      attempt.target = { ...attempt.target, forgeRepoId: repoId };
  };
}

export async function recordWebhookSetupFailure(
  db: AppDb,
  attempt: WebhookSetupAttempt | null,
  code: WebhookSetupFailureCode | null,
): Promise<void> {
  if (!attempt || !code) return;
  const { target } = attempt;
  const changed = await db.transaction(async (tx) => {
    const [current] = await tx
      .select(projectHookSelection())
      .from(projects)
      .where(and(eq(projects.id, target.id), projectAccessSql(projects.id)))
      .for("no key update");
    if (!current?.repoUrl || current.webhookId !== null || !sameTarget(current, target))
      return false;
    const mode = await projectHookMode(tx, current);
    if (mode.mode === "app") return false;
    const { owner } = attempt;
    if (owner === "ordinary" && mode.mode === "restore") return false;
    if (
      typeof owner === "object" &&
      (mode.mode !== "restore" || !(await lockWebhookRestoreClaim(tx, current.id, owner.restore)))
    )
      return false;
    const credential = credentialRevisions();
    const written = await tx
      .update(projects)
      .set({
        webhookSetupFailure: { code, at: attempt.startedAt },
      })
      .where(
        and(
          eq(projects.id, target.id),
          sql`${credential.selected} = ${attempt.selected}`,
          sql`${credential.pat} = ${attempt.pat}`,
          sql`(${projects.webhookSetupFailure} IS NULL OR
          (${projects.webhookSetupFailure}->>'at')::timestamptz < ${attempt.startedAt}::timestamptz)`,
        ),
      )
      .returning({ id: projects.id });
    return written.length !== 0;
  });
  if (changed) await publishNoticesToConnectedMembers(db, target.accountId);
}

export async function clearAppWebhookSetupFailure(db: AppDb, projectId: string): Promise<void> {
  const accountId = await db.transaction(async (tx) => {
    const [project] = await tx
      .select(projectHookSelection())
      .from(projects)
      .where(and(eq(projects.id, projectId), isNotNull(projects.webhookSetupFailure)))
      .for("no key update");
    if (!project || (await projectHookMode(tx, project)).mode !== "app") return null;
    await tx.update(projects).set({ webhookSetupFailure: null }).where(eq(projects.id, projectId));
    return project.accountId;
  });
  if (accountId) await publishNoticesToConnectedMembers(db, accountId);
}

/** Preserve the result/error of an interactive registration. */
export async function withWebhookSetupFailure(
  db: AppDb,
  target: SetupTarget,
  run: (options: SetupWebhookOptions) => Promise<WebhookSetupOutcome>,
): Promise<WebhookSetupOutcome> {
  const attempt = await captureWebhookSetupAttempt(db, target);
  const record = (result: Error | WebhookSetupOutcome) =>
    recordWebhookSetupFailure(db, attempt, classifyWebhookSetupFailure(result)).catch((error) => {
      console.error("[webhook] could not save registration failure for project", target.id, error);
    });
  try {
    const result = await run({ onRepositoryResolved: refineWebhookSetupAttempt(attempt) });
    await record(result);
    return result;
  } catch (error) {
    await record(error as Error);
    throw error;
  }
}
