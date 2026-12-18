import { isDeepStrictEqual } from "node:util";
import { CoverageChangedError } from "./coverage-changed-error";
import { and, asc, eq, isNull, inArray, sql } from "drizzle-orm";
import {
  projectGitRemotes as remotes,
  projects,
  accountIntegrations,
  accountIntegrationProjects as grants,
} from "@/server/db/schema";
import { matchesAutomationWinnerSql } from "./remote-automation-winner";
import { automationReaderBatch, lockProjectCoverage } from "./remote-connection";
import type { RemoteHookAdmittedDelivery } from "./remote-hook-contracts";
import type { Tx } from "@/server/task-state/tx";
import type { RemoteHookTarget } from "./remote-hook-contracts";
export async function hookWinners(
  tx: Tx,
  target: Pick<RemoteHookTarget, "accountId" | "provider" | "origin" | "forgeRepoId">,
  integrationId: string,
) {
  const candidates = (
    selected: boolean,
    pins?: Map<string, RemoteHookAdmittedDelivery["automation"]>,
  ) =>
    tx
      .select({
        accountId: remotes.accountId,
        projectId: remotes.projectId,
        remoteId: remotes.id,
        provider: remotes.gitProvider,
        origin: remotes.origin,
        repoUrl: remotes.repoUrl,
        forgeRepoId: remotes.forgeRepoId,
        defaultBranch: remotes.defaultBranch,
        slug: projects.slug,
        forgeAutomation: remotes.forgeAutomation,
        activationEpoch: remotes.forgeAutomationEpoch,
      })
      .from(remotes)
      .innerJoin(
        projects,
        and(eq(projects.id, remotes.projectId), eq(projects.accountId, remotes.accountId)),
      )
      .where(
        and(
          selected
            ? inArray(
                remotes.projectId,
                tx
                  .select({ id: grants.projectId })
                  .from(grants)
                  .where(eq(grants.accountIntegrationId, integrationId)),
              )
            : undefined,
          pins ? inArray(remotes.id, [...pins.keys()]) : undefined,
          pins
            ? sql`exists (
              select from (select ${remotes.id} remote_id, ${remotes.projectId} project_id,
                ${remotes.accountId} account_id, ${remotes.gitProvider} provider,
                ${remotes.repoUrl} repo_url, ${remotes.repoUrlKey} url_key,
                ${remotes.origin} origin, ${remotes.forgeRepoId} forge_repo_id) t
              where ${matchesAutomationWinnerSql(sql`(${JSON.stringify(Object.fromEntries(pins))}::jsonb -> t.remote_id)`)})`
            : undefined,
          eq(remotes.state, "attached"),
          eq(remotes.accountId, target.accountId),
          eq(remotes.gitProvider, target.provider),
          eq(remotes.origin, target.origin),
          eq(remotes.forgeRepoId, target.forgeRepoId),
          isNull(projects.canvasDeletionStartedAt),
        ),
      )
      .orderBy(asc(remotes.projectId), asc(remotes.id));

  // A single attachment needs only the ranker's point grant probes. For
  // shared repositories intersect Selected grants before ranking competitors.
  let rows = await candidates(false).limit(2);
  if (rows.length === 2) {
    const [source] = await tx
      .select({ mode: accountIntegrations.accessMode })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integrationId));
    if (!source) throw new CoverageChangedError();
    rows = await candidates(source.mode === "selected_projects");
  }
  const readers = await automationReaderBatch(
    tx,
    rows.map(({ accountId, projectId, remoteId }) => ({ accountId, projectId, remoteId })),
  );
  const matches = rows.flatMap((row, i) => {
    const anchor = readers[i]?.anchor;
    return anchor?.integrationId === integrationId ? [{ row, anchor }] : [];
  });
  return {
    matches,
    lock: async (winners: typeof matches) => {
      if (!winners.length) return;
      await lockProjectCoverage(
        tx,
        target.accountId,
        winners.map((m) => m.row.projectId),
      );
      const pins = new Map(winners.map((m) => [m.row.remoteId, m.anchor]));
      const locked = await candidates(false, pins).for("share", { noWait: true });
      if (
        !isDeepStrictEqual(
          locked,
          winners.map((m) => m.row),
        )
      )
        throw new CoverageChangedError();
    },
  };
}
