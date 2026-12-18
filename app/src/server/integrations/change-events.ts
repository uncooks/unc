import { z } from "zod";
import { patAttachmentEntrySql, remoteCandidateJoins } from "@/server/git/remote-automation-winner";
import { taskRepositoryExecutionEnabled } from "@/server/git/task-repository";
import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { IntegrationChangeKind } from "@/server/db/json-types";
import { integrationChangeEvents, type IntegrationProvider } from "@/server/db/schema";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/** The PAT id is already public to account members through the token list. */
export function deferRepositoryCoverageChanged(accountId: string, patId?: string) {
  deferPublication("repository coverage", async (db) => {
    const { publishUserSignal } = await import("@/server/ui/user-hub");
    await publishUserSignal(db, accountId, {
      type: "repositoryCoverageChanged",
      accountId,
      ...(patId ? { patId } : {}),
    });
  });
}

export interface IntegrationChange {
  accountId: string;
  integrationId: string;
  provider: IntegrationProvider;
  kind: IntegrationChangeKind;
  lifecycleRevision: number;
  accessRevision: number | null;
}

/**
 * Records one eligibility change in the writer's transaction. Consumers read
 * pending rows in id order; the revisions say which state the change produced.
 */
export async function emitIntegrationChange(tx: Tx, change: IntegrationChange): Promise<void> {
  await tx.insert(integrationChangeEvents).values(change);
  // The consumer backs off while idle; resume it once this change commits.
  if (change.provider === "gitlab_bot") wakeDueWorkJobs(["gitlab-bot-change-consumer"]);
  if (
    change.provider === "github_app" ||
    change.provider === "gitlab_bot" ||
    change.provider === "git_pat"
  ) {
    wakeDueWorkJobs(["remote-hook-change-consumer"]);
    deferRepositoryCoverageChanged(
      change.accountId,
      change.provider === "git_pat" ? change.integrationId : undefined,
    );
  }
}

/** One pending change of a provider, so its consumer's idle poll opens no transaction. */
export function pendingIntegrationChangeQuery(db: AppDb, provider: IntegrationProvider) {
  return db
    .select({ id: integrationChangeEvents.id })
    .from(integrationChangeEvents)
    .where(
      and(
        eq(integrationChangeEvents.provider, provider),
        isNull(integrationChangeEvents.consumedAt),
      ),
    )
    .limit(1);
}

// A revoked attachment cannot be recovered from current coverage. Keep the
// symmetric difference on the original event, independent of cursor retries.
const prefix = "access_changed:v1:";
export function changedRemotes(kind: IntegrationChangeKind) {
  return kind.startsWith(prefix)
    ? z.array(z.string().min(1)).parse(JSON.parse(kind.slice(prefix.length)))
    : undefined;
}

export async function captureGrantChange(tx: Tx, account: string, integration: string) {
  if (!taskRepositoryExecutionEnabled()) return () => Promise.resolve("access_changed" as const);
  const eligible = async () => {
    const rows = await tx.execute<{ remote_id: string }>(sql`
      select distinct t.remote_id from (
        select account_id,project_id,id remote_id,repo_url,origin,git_provider provider,
          repo_url_key url_key,forge_repo_id
        from project_git_remotes where account_id=${account} and state='attached' and forge_repo_id is not null
      ) t ${remoteCandidateJoins(integration)} where c.integration_id=${integration}
        and (c.kind<>'pat' or exists (
          select from jsonb_array_elements(i.coverage) entry where ${patAttachmentEntrySql}
        ))`);
    return new Set(rows.rows.map((r) => r.remote_id));
  };
  const previous = await eligible();
  return async (): Promise<IntegrationChangeKind> => {
    const ids = new Set(previous);
    for (const id of await eligible()) if (!ids.delete(id)) ids.add(id);
    return `${prefix}${JSON.stringify([...ids].sort())}`;
  };
}
