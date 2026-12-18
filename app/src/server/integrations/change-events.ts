import { deferPublication } from "@/server/task-state/effects/deferred-dispatch";
import { and, eq, isNull } from "drizzle-orm";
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
