import { assertCardRegistrationOpen } from "@/server/task-state/card-cursor-intents";
import { readInstallationAuthority } from "@/server/integrations/slack/deletion-authority";
import { isDeepStrictEqual } from "node:util";
import { eq, sql } from "drizzle-orm";
import {
  accounts,
  accountIntegrations,
  projectIntegrations,
  projectLinks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { registerRootFinalCheck } from "@/server/scheduler/dispatch-collection";
import { HardDeletePreparationChanged } from "@/server/engine/hard-delete";

export interface RetentionLinkAuthority {
  id: string;
  accountId: string;
  sourceProjectId: string;
  targetProjectId: string;
}
interface AccountAuthority {
  id: string;
  deletionStartedAt: Date | null;
}
export const bindingAuthorityColumns = {
  id: projectIntegrations.id,
  accountId: projectIntegrations.accountId,
  projectId: projectIntegrations.projectId,
  accountIntegrationId: projectIntegrations.accountIntegrationId,
  bindingRevision: projectIntegrations.bindingRevision,
  disabledAt: projectIntegrations.disabledAt,
};
export interface RetentionAggregateEvidence {
  accounts?: AccountAuthority[];
  installations?: NonNullable<Awaited<ReturnType<typeof readInstallationAuthority>>>[];
  bindings?: Pick<
    typeof projectIntegrations.$inferSelect,
    "id" | "accountId" | "projectId" | "accountIntegrationId" | "bindingRevision" | "disabledAt"
  >[];
  links?: RetentionLinkAuthority[];
}
const evidence = new WeakMap<Tx, RetentionAggregateEvidence[]>();

function assertSame(actual: object | null | undefined, captured: object): void {
  if (!isDeepStrictEqual(actual, captured)) throw new HardDeletePreparationChanged();
}
function sorted<T extends { id: string }>(rows: T[]): T[] {
  // Repeated captures must agree, including captures made before the body's writes.
  const byId = new Map<string, T>();
  for (const row of rows) {
    const prior = byId.get(row.id);
    if (prior) assertSame(row, prior);
    byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * KEY SHARE protects existence during work; only this root-tail phase freezes authority.
 * Projects are not frozen here. Retention holds the project KEY SHARE before
 * its task locks, which a deletion start waits for (FOR UPDATE), decides
 * nothing from the Canvas deletion fence, and reads the policy after its
 * member locks, which a policy writer also takes.
 */
export function registerRetentionAggregateEvidence(
  tx: Tx,
  captured: RetentionAggregateEvidence,
): void {
  assertCardRegistrationOpen(tx);
  const existing = evidence.get(tx);
  if (existing) {
    existing.push(captured);
    return;
  }
  const all = [captured];
  evidence.set(tx, all);
  registerRootFinalCheck(tx, async (root) => {
    await root.execute(sql`SELECT set_config('lock_timeout', '2000', true)`);
    for (const row of sorted(all.flatMap((entry) => entry.accounts ?? []))) {
      const [current] = await root
        .select({ id: accounts.id, deletionStartedAt: accounts.deletionStartedAt })
        .from(accounts)
        .where(eq(accounts.id, row.id))
        .for("share");
      assertSame(current, row);
    }
    for (const row of sorted(all.flatMap((entry) => entry.installations ?? []))) {
      await root
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, row.id))
        .for("share");
      assertSame(await readInstallationAuthority(root, row.id), row);
    }
    for (const row of sorted(all.flatMap((entry) => entry.bindings ?? []))) {
      const [current] = await root
        .select(bindingAuthorityColumns)
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, row.id))
        .for("share");
      assertSame(current, row);
    }
    for (const row of sorted(all.flatMap((entry) => entry.links ?? []))) {
      const [current] = await root
        .select({
          id: projectLinks.id,
          accountId: projectLinks.accountId,
          sourceProjectId: projectLinks.sourceProjectId,
          targetProjectId: projectLinks.targetProjectId,
        })
        .from(projectLinks)
        .where(eq(projectLinks.id, row.id))
        .for("share");
      assertSame(current, row);
    }
  });
}
