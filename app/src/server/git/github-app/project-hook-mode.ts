import { and, eq, sql, type SQL } from "drizzle-orm";
import { projectHookReconciles, projects } from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  resolveTargetConnection,
  candidatesRelation,
  type ProjectConnection,
} from "@/server/git/connection";
import { projectRepoSelection, type RepoProject } from "@/server/engine/repo";

type HookProject = RepoProject & { webhookCutoverIntegrationId: string | null };

export type ProjectHookMode =
  | { mode: "app"; connection: ProjectConnection }
  | { mode: "restore"; connection: ProjectConnection }
  | { mode: "waiting" | "none"; connection: ProjectConnection | null };

/** Hook mode follows the selected credential and the persistent cutover marker. */
export async function projectHookMode(
  db: AppDbOrTx,
  project: HookProject,
): Promise<ProjectHookMode> {
  if (!project.repoUrl || !project.gitProvider || !project.defaultBranch)
    return { mode: project.webhookCutoverIntegrationId ? "waiting" : "none", connection: null };
  const { connection } = await resolveTargetConnection(
    db,
    {
      projectId: project.id,
      accountId: project.accountId,
      provider: project.gitProvider,
      repoUrl: project.repoUrl,
      forgeRepoId: project.forgeRepoId,
    },
    { hasPat: project.hasGitToken },
  );
  if (connection.kind === "github_app") return { mode: "app", connection };
  if (project.webhookCutoverIntegrationId && connection.kind === "pat")
    return { mode: "restore", connection };
  return { mode: project.webhookCutoverIntegrationId ? "waiting" : "none", connection };
}

export const projectHookSelection = () => ({
  ...projectRepoSelection(),
  webhookCutoverIntegrationId: projects.webhookCutoverIntegrationId,
});

export async function loadProjectHookMode(db: AppDbOrTx, projectId: string) {
  const [project] = await db
    .select(projectHookSelection())
    .from(projects)
    .where(eq(projects.id, projectId));
  return project ? projectHookMode(db, project) : null;
}

/** DB-only App cutovers do not request a serving repository runtime. */
export function projectHookRestoreSql(mode: "exact" | "candidate" = "exact"): SQL {
  const candidates = candidatesRelation({
    projectId: sql`reach_hp.id`,
    accountId: sql`reach_hp.account_id`,
    provider: sql`reach_hp.git_provider`,
    repoUrl: sql`reach_hp.repo_url`,
    forgeRepoId: sql`reach_hp.forge_repo_id`,
  });
  return sql`(reach_hp.webhook_cutover_integration_id IS NOT NULL
    AND reach_hp.git_provider = 'github' AND reach_hp.repo_url IS NOT NULL AND reach_hp.default_branch IS NOT NULL
    ${mode === "candidate" ? sql`` : sql`AND NOT EXISTS (SELECT 1 FROM (${candidates}) reach_hc WHERE reach_hc.kind = 'github_app')`})`;
}

export interface WebhookRestoreClaim {
  claimToken: string;
  demandGeneration: number;
  cutoverIntegrationId: string | null;
  now?: Date;
}

/** Lock the restore demand after the project row, so an expired/superseded owner can't settle it. */
export async function lockWebhookRestoreClaim(
  tx: AppDbOrTx,
  projectId: string,
  witness: WebhookRestoreClaim,
): Promise<boolean> {
  const at = await dueWorkTime(tx, witness.now);
  const [claim] = await tx
    .select({ id: projectHookReconciles.projectId })
    .from(projectHookReconciles)
    .where(
      and(
        eq(projectHookReconciles.projectId, projectId),
        eq(projectHookReconciles.claimToken, witness.claimToken),
        eq(projectHookReconciles.demandGeneration, witness.demandGeneration),
        sql`${projectHookReconciles.claimUntil} > greatest(clock_timestamp(), ${at}::timestamptz)`,
      ),
    )
    .for("update");
  return Boolean(claim);
}
