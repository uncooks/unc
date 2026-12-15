import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  MILLISECOND_NOW,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { projectRepoSelection, type RepoProject } from "@/server/engine/repo";
import { WebhookRegistrationChangedError } from "@/server/git/errors";

export interface WebhookRegistrationFence {
  projectId: string;
  attemptId: string;
  expectedWebhookId: string | null;
  cleanup?: boolean;
  /** Event upgrades: the version this attempt installs; dispatch refuses once the project has it. */
  eventsVersion?: number;
}

/** How long a failed event upgrade gates another attempt at the same target, on every replica. */
export const UPGRADE_RETRY_MS = 60 * 60 * 1000;
const upgradeRetryCutoff = sql`clock_timestamp() - make_interval(secs => ${UPGRADE_RETRY_MS / 1000})`;

/**
 * Retired attempts keep their dispatch lease as hard-deletion evidence until
 * it expires; afterwards the next registration or upgrade drops them.
 */
export async function purgeRetiredWebhookRegistrations(db: AppDb | Tx, projectId: string) {
  await db.delete(projectWebhookRegistrations).where(
    and(
      isNull(projectWebhookRegistrations.remoteId),
      eq(projectWebhookRegistrations.projectId, projectId),
      eq(projectWebhookRegistrations.state, "retired"),
      or(
        isNull(projectWebhookRegistrations.providerDispatchLeaseUntil),
        lte(projectWebhookRegistrations.providerDispatchLeaseUntil, sql`clock_timestamp()`),
      ),
      // A recent failed upgrade is the cross-replica retry gate for its target.
      or(
        isNull(projectWebhookRegistrations.failedAt),
        lte(projectWebhookRegistrations.failedAt, upgradeRetryCutoff),
      ),
    ),
  );
}

/** Settled attempts are retired, never deleted, so a concurrent call's lease stays visible. */
export async function retireWebhookRegistration(db: AppDb | Tx, attemptId: string) {
  await db
    .update(projectWebhookRegistrations)
    .set({ state: "retired", updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, attemptId),
      ),
    );
}

/** A GitHub attempt for the project's current hook. Its fence admits only `registerWebhook`. */
export async function beginGithubWebhookRegistration(
  db: AppDb,
  project: typeof projects.$inferSelect,
) {
  if (!project.repoUrl) throw new WebhookRegistrationChangedError();
  const repoUrl = project.repoUrl;
  return db.transaction(async (tx) => {
    await purgeRetiredWebhookRegistrations(tx, project.id);
    // An unknown GitHub create cannot be recovered by id; retire it once its lease ran out.
    await tx
      .update(projectWebhookRegistrations)
      .set({ state: "retired", updatedAt: MILLISECOND_NOW })
      .where(
        and(
          isNull(projectWebhookRegistrations.remoteId),
          eq(projectWebhookRegistrations.projectId, project.id),
          eq(projectWebhookRegistrations.provider, "github"),
          eq(projectWebhookRegistrations.state, "unknown"),
          or(
            isNull(projectWebhookRegistrations.providerDispatchLeaseUntil),
            lte(projectWebhookRegistrations.providerDispatchLeaseUntil, sql`clock_timestamp()`),
          ),
        ),
      );
    const attemptId = randomUUID();
    await tx.insert(projectWebhookRegistrations).values({
      id: attemptId,
      projectId: project.id,
      repoUrl,
      provider: "github",
      expectedWebhookId: project.webhookId,
      state: "creating",
    });
    return attemptId;
  });
}

/**
 * Journal an event upgrade of the installed hook, or null when it must not be
 * sent: the hook already has `targetVersion`, another upgrade of the same hook
 * to that version is in flight, or one failed within `UPGRADE_RETRY_MS`. The
 * caller settles the attempt with `settleWebhookUpdate` or `failWebhookUpdate`.
 */
export async function beginWebhookUpdate(
  db: AppDb,
  project: typeof projects.$inferSelect,
  targetVersion: number,
): Promise<WebhookRegistrationFence | null> {
  const { webhookId, repoUrl, gitProvider } = project;
  if (!webhookId || !repoUrl || !gitProvider) throw new WebhookRegistrationChangedError();
  // Attempt-row cleanup runs before, never under, the project lock (claim order).
  await purgeRetiredWebhookRegistrations(db, project.id);
  // All replicas restart together on deploy, so another version's or an old in-flight row is abandoned.
  await db
    .update(projectWebhookRegistrations)
    .set({ state: "retired", updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.projectId, project.id),
        eq(projectWebhookRegistrations.purpose, "update"),
        eq(projectWebhookRegistrations.state, "ready"),
        or(
          lte(projectWebhookRegistrations.createdAt, upgradeRetryCutoff),
          isNull(projectWebhookRegistrations.targetEventsVersion),
          ne(projectWebhookRegistrations.targetEventsVersion, targetVersion),
        ),
      ),
    );
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({
        webhookId: projects.webhookId,
        repoUrl: projects.repoUrl,
        gitProvider: projects.gitProvider,
        webhookEventsVersion: projects.webhookEventsVersion,
      })
      .from(projects)
      .where(eq(projects.id, project.id))
      .for("no key update");
    if (
      !current ||
      current.webhookId !== webhookId ||
      current.repoUrl !== repoUrl ||
      current.gitProvider !== gitProvider ||
      current.webhookEventsVersion >= targetVersion
    )
      return null;
    const [blocking] = await tx
      .select({ id: projectWebhookRegistrations.id })
      .from(projectWebhookRegistrations)
      .where(
        and(
          isNull(projectWebhookRegistrations.remoteId),
          eq(projectWebhookRegistrations.projectId, project.id),
          eq(projectWebhookRegistrations.purpose, "update"),
          eq(projectWebhookRegistrations.webhookId, webhookId),
          eq(projectWebhookRegistrations.targetEventsVersion, targetVersion),
          or(
            eq(projectWebhookRegistrations.state, "ready"),
            and(
              eq(projectWebhookRegistrations.state, "retired"),
              eq(projectWebhookRegistrations.repoUrl, repoUrl),
              eq(projectWebhookRegistrations.provider, gitProvider),
              sql`${projectWebhookRegistrations.failedAt} > ${upgradeRetryCutoff}`,
            ),
          ),
        ),
      )
      .limit(1);
    if (blocking) return null;
    const attemptId = randomUUID();
    await tx.insert(projectWebhookRegistrations).values({
      id: attemptId,
      projectId: project.id,
      repoUrl,
      provider: gitProvider,
      purpose: "update",
      expectedWebhookId: webhookId,
      webhookId,
      targetEventsVersion: targetVersion,
      state: "ready",
    });
    return {
      projectId: project.id,
      attemptId,
      expectedWebhookId: webhookId,
      eventsVersion: targetVersion,
    };
  });
}

/**
 * A confirmed upgrade: records the fence's version and retires the attempt in
 * one transaction, so no replica sees the attempt gone without the version.
 * The version is written while the project still names the upgraded hook on
 * the same repository, or while a GitLab replacement has detached that hook
 * (its `failed` attempt names it), so a restore after a denied delete keeps it.
 */
export async function settleWebhookUpdate(
  db: AppDb,
  project: Pick<RepoProject, "id" | "repoUrl">,
  fence: WebhookRegistrationFence,
) {
  const webhookId = fence.expectedWebhookId;
  const version = fence.eventsVersion;
  await db.transaction(async (tx) => {
    // Lock first: the next statement's snapshot then includes a detach committed while waiting.
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, project.id))
      .for("no key update");
    if (webhookId && version !== undefined) {
      const sameRepo = sql`${projects.repoUrl} IS NOT DISTINCT FROM ${project.repoUrl}`;
      await tx
        .update(projects)
        .set({ webhookEventsVersion: version })
        .where(
          and(
            eq(projects.id, project.id),
            sameRepo,
            or(
              eq(projects.webhookId, webhookId),
              and(
                isNull(projects.webhookId),
                sql`EXISTS (SELECT 1 FROM ${projectWebhookRegistrations}
                  WHERE ${projectWebhookRegistrations.projectId} = ${project.id}
                    AND ${projectWebhookRegistrations.remoteId} IS NULL
                    AND ${projectWebhookRegistrations.repoUrl} = ${project.repoUrl}
                    AND ${projectWebhookRegistrations.webhookId} = ${webhookId}
                    AND ${projectWebhookRegistrations.state} = 'failed')`,
              ),
            ),
          ),
        );
    }
    await retireWebhookRegistration(tx, fence.attemptId);
  });
}

/** A failed or unconfirmed upgrade: retired, and its target waits `UPGRADE_RETRY_MS` on every replica. */
export async function failWebhookUpdate(db: AppDb | Tx, attemptId: string) {
  await db
    .update(projectWebhookRegistrations)
    .set({ state: "retired", failedAt: sql`clock_timestamp()`, updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, attemptId),
      ),
    );
}

export async function claimWebhookRegistration(db: AppDb, captured: typeof projects.$inferSelect) {
  return db.transaction(async (tx) => {
    await purgeRetiredWebhookRegistrations(tx, captured.id);
    const [current] = await tx
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, captured.id))
      .for("no key update");
    if (
      !current?.repoUrl ||
      current.repoUrl !== captured.repoUrl ||
      current.gitProvider !== "gitlab" ||
      current.accountId !== captured.accountId
    )
      throw new WebhookRegistrationChangedError();
    if (current.webhookId !== captured.webhookId) {
      if (current.webhookId && current.webhookSecret)
        return { kind: "reuse" as const, project: current };
      throw new WebhookRegistrationChangedError();
    }
    let project = current;
    if (current.webhookId) {
      await tx.insert(projectWebhookRegistrations).values({
        id: randomUUID(),
        projectId: current.id,
        repoUrl: current.repoUrl,
        provider: "gitlab",
        expectedWebhookId: current.webhookId,
        webhookId: current.webhookId,
        state: "failed",
      });
      const [cleared] = await tx
        .update(projects)
        .set({
          webhookId: null,
          webhookReplacementPendingAt: MILLISECOND_NOW,
        })
        .where(eq(projects.id, current.id))
        .returning(projectRepoSelection());
      if (!cleared) throw new WebhookRegistrationChangedError();
      project = cleared;
    }
    const attemptId = randomUUID();
    await tx.insert(projectWebhookRegistrations).values({
      id: attemptId,
      projectId: project.id,
      repoUrl: current.repoUrl,
      provider: "gitlab",
      expectedWebhookId: project.webhookId,
      state: "creating",
    });
    return { kind: "create" as const, project, attemptId };
  });
}

export async function registrationFence(
  db: AppDb,
  project: typeof projects.$inferSelect,
  attemptId: string,
) {
  const [current] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, project.id));
  if (
    !current ||
    current.accountId !== project.accountId ||
    current.repoUrl !== project.repoUrl ||
    current.gitProvider !== project.gitProvider ||
    current.webhookId !== project.webhookId
  )
    throw new WebhookRegistrationChangedError();
  return { projectId: project.id, attemptId, expectedWebhookId: current.webhookId };
}

/** The returned id is durable before configuration can enable subscriptions. */
export async function recordCreatedWebhook(db: AppDb, attemptId: string, webhookId: string) {
  const [recorded] = await db
    .update(projectWebhookRegistrations)
    .set({ webhookId, state: "ready", updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, attemptId),
        eq(projectWebhookRegistrations.state, "creating"),
      ),
    )
    .returning({ id: projectWebhookRegistrations.id });
  if (!recorded) throw new WebhookRegistrationChangedError();
}

export async function failWebhookRegistration(db: AppDb, attemptId: string, unknown: boolean) {
  await db
    .update(projectWebhookRegistrations)
    .set({ state: unknown ? "unknown" : "failed", updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, attemptId),
      ),
    );
}

export async function unknownWebhookRegistrations(
  db: AppDb,
  project: typeof projects.$inferSelect,
) {
  if (!project.repoUrl) return [];
  return db
    .select()
    .from(projectWebhookRegistrations)
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.projectId, project.id),
        eq(projectWebhookRegistrations.repoUrl, project.repoUrl),
        eq(projectWebhookRegistrations.provider, "gitlab"),
        eq(projectWebhookRegistrations.purpose, "register"),
        eq(projectWebhookRegistrations.state, "unknown"),
      ),
    )
    .limit(20);
}

export async function recordRecoveredWebhook(db: AppDb, attemptId: string, webhookId: string) {
  await db
    .update(projectWebhookRegistrations)
    .set({ webhookId, state: "failed", updatedAt: MILLISECOND_NOW })
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, attemptId),
        eq(projectWebhookRegistrations.state, "unknown"),
      ),
    );
}

export async function failedWebhookRegistrations(db: AppDb, project: typeof projects.$inferSelect) {
  if (!project.repoUrl) return [];
  return db
    .select()
    .from(projectWebhookRegistrations)
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.projectId, project.id),
        eq(projectWebhookRegistrations.repoUrl, project.repoUrl),
        eq(projectWebhookRegistrations.provider, "gitlab"),
        eq(projectWebhookRegistrations.purpose, "register"),
        eq(projectWebhookRegistrations.state, "failed"),
        isNotNull(projectWebhookRegistrations.webhookId),
      ),
    );
}

export async function cleanupRegistrationFence(
  db: AppDb,
  projectId: string,
  attemptId: string,
  webhookId: string,
) {
  const [current] = await db
    .select({ webhookId: projects.webhookId })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!current || current.webhookId === webhookId) return null;
  return { projectId, attemptId, expectedWebhookId: current.webhookId, cleanup: true };
}

export async function completeRegistrationCleanup(db: AppDb, attemptId: string) {
  await retireWebhookRegistration(db, attemptId);
}

/** Called inside the existing synchronous provider dispatch transaction. */
export async function assertWebhookRegistrationFence(
  tx: import("@/server/runtime/session-authority").AppDbOrTx,
  fence: WebhookRegistrationFence,
  repository: { accountId: string; repoUrl: string },
  op: import("@/server/runtime/protocol").ProviderOperation,
) {
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, fence.projectId))
    .for("share");
  const [attempt] = await tx
    .select()
    .from(projectWebhookRegistrations)
    .where(
      and(
        isNull(projectWebhookRegistrations.remoteId),
        eq(projectWebhookRegistrations.id, fence.attemptId),
      ),
    )
    .for("share");
  if (
    !project ||
    !attempt ||
    project.accountId !== repository.accountId ||
    project.webhookId !== fence.expectedWebhookId ||
    (!fence.cleanup &&
      (project.repoUrl !== repository.repoUrl || project.gitProvider !== attempt.provider))
  )
    throw new WebhookRegistrationChangedError();
  if (attempt.projectId !== project.id || attempt.repoUrl !== repository.repoUrl)
    throw new WebhookRegistrationChangedError();
  if (!fence.cleanup && attempt.expectedWebhookId !== fence.expectedWebhookId)
    throw new WebhookRegistrationChangedError();
  if (attempt.purpose === "update") {
    // The installed hook, the operation's hook and the journaled hook are one hook.
    if (
      fence.cleanup ||
      op.type !== "updateWebhookEvents" ||
      attempt.state !== "ready" ||
      attempt.webhookId !== op.webhookId ||
      project.webhookId !== op.webhookId ||
      (fence.eventsVersion !== undefined && project.webhookEventsVersion >= fence.eventsVersion)
    )
      throw new WebhookRegistrationChangedError();
  } else if (op.type === "findWebhookRegistration") {
    if (attempt.state !== "unknown" || op.registrationId !== attempt.id)
      throw new WebhookRegistrationChangedError();
  } else if (op.type === "registerWebhook") {
    if (fence.cleanup || attempt.state !== "creating" || attempt.webhookId !== null)
      throw new WebhookRegistrationChangedError();
  } else if (op.type === "deleteWebhook" || op.type === "updateWebhookEvents") {
    if (
      attempt.webhookId !== op.webhookId ||
      project.webhookId === op.webhookId ||
      (op.type === "deleteWebhook"
        ? !fence.cleanup || attempt.state !== "failed"
        : attempt.state !== "ready")
    )
      throw new WebhookRegistrationChangedError();
  } else throw new WebhookRegistrationChangedError();
}

/** A definitive admin denial leaves the preceding remote hook unchanged. */
export async function restoreDeniedWebhook(
  db: AppDb,
  captured: typeof projects.$inferSelect,
  attemptId: string,
) {
  const { webhookId, webhookSecret, repoUrl } = captured;
  if (!webhookId || !webhookSecret || !repoUrl) return null;
  return db.transaction(async (tx) => {
    const account = await lockAccountDeletionAuthority(tx, captured.accountId);
    if (account.deletionStartedAt !== null) return null;
    const [current] = await tx
      .select({ ...projectRepoSelection(), deletionStartedAt: projects.canvasDeletionStartedAt })
      .from(projects)
      .where(eq(projects.id, captured.id))
      .for("no key update");
    if (
      current?.deletionStartedAt !== null ||
      current.accountId !== captured.accountId ||
      current.gitProvider !== captured.gitProvider ||
      current.repoUrl !== repoUrl ||
      current.webhookId !== null
    )
      return null;
    const [owned] = await tx
      .select()
      .from(projectWebhookRegistrations)
      .where(
        and(
          isNull(projectWebhookRegistrations.remoteId),
          eq(projectWebhookRegistrations.projectId, captured.id),
          eq(projectWebhookRegistrations.repoUrl, repoUrl),
          eq(projectWebhookRegistrations.webhookId, webhookId),
          eq(projectWebhookRegistrations.state, "failed"),
        ),
      )
      .for("update");
    if (!owned) return null;
    const [restored] = await tx
      .update(projects)
      .set({
        webhookId: captured.webhookId,
        webhookSecret: captured.webhookSecret,
        webhookIntegrationId: captured.webhookIntegrationId,
        webhookReplacementPendingAt: captured.webhookReplacementPendingAt,
      })
      .where(eq(projects.id, captured.id))
      .returning(projectRepoSelection());
    await retireWebhookRegistration(tx, owned.id);
    await retireWebhookRegistration(tx, attemptId);
    // The restored hook is live again: its cleanup must never run.
    await tx
      .update(projectHookCleanups)
      .set({
        completedAt: MILLISECOND_NOW,
        outcome: "cancelled",
        claimToken: null,
        claimUntil: null,
        dueAt: null,
        retryNotBefore: null,
        updatedAt: MILLISECOND_NOW,
      })
      .where(
        and(
          isNull(projectHookCleanups.remoteId),
          eq(projectHookCleanups.projectId, captured.id),
          eq(projectHookCleanups.repoUrl, repoUrl),
          eq(projectHookCleanups.hookId, webhookId),
          isNull(projectHookCleanups.deletionRequestId),
        ),
      );
    return restored ?? null;
  });
}
