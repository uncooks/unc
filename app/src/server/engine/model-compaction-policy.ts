import type { Tx } from "@/server/task-state/tx";
import { eq, sql, type SQLWrapper } from "drizzle-orm";

import {
  DEFAULT_MODEL_COMPACTION_POLICY,
  type ResolvedModelCompactionPolicy,
} from "@/lib/model-compaction-policy";
import { modelMatchSpecificity } from "@/lib/agent-rules";
import type { AppDb } from "@/server/db/client";
import { projectModels } from "@/server/db/schema";

export async function resolveModelCompactionPolicy(
  db: AppDb | Tx,
  projectId: string,
  model: string,
): Promise<ResolvedModelCompactionPolicy> {
  const rows = await db
    .select({
      id: projectModels.id,
      modelMatch: projectModels.modelMatch,
      enabled: projectModels.enabled,
      autoCompactTokens: projectModels.autoCompactTokens,
      maxCompactions: projectModels.maxCompactions,
    })
    .from(projectModels)
    .where(eq(projectModels.projectId, projectId));
  return selectModelCompactionPolicy(rows, model);
}

export type ModelCompactionPolicyRow = Pick<
  typeof projectModels.$inferSelect,
  "id" | "modelMatch" | "enabled" | "autoCompactTokens" | "maxCompactions"
>;

/** Scalar preparation projection with the same model policy rows as the standalone reader. */
export function modelCompactionRowsSql(projectId: SQLWrapper | string) {
  return sql<ModelCompactionPolicyRow[]>`(SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', project_models.id, 'modelMatch', project_models.model_match,
    'enabled', project_models.enabled, 'autoCompactTokens', project_models.auto_compact_tokens,
    'maxCompactions', project_models.max_compactions)), '[]'::jsonb)
    FROM project_models WHERE project_models.project_id = ${projectId})`;
}

/** Same deterministic precedence for joined preparation reads and scalar callers. */
export function selectModelCompactionPolicy(
  rows: readonly ModelCompactionPolicyRow[],
  model: string,
): ResolvedModelCompactionPolicy {
  const row = rows
    .filter((candidate) => candidate.enabled)
    .map((candidate) => ({
      ...candidate,
      specificity: modelMatchSpecificity(model, candidate.modelMatch),
    }))
    .filter((candidate) => candidate.specificity >= 0)
    .sort(
      (a, b) =>
        b.specificity - a.specificity ||
        a.modelMatch.localeCompare(b.modelMatch) ||
        a.id.localeCompare(b.id),
    )[0];
  return row
    ? { autoCompactTokens: row.autoCompactTokens, maxCompactions: row.maxCompactions }
    : DEFAULT_MODEL_COMPACTION_POLICY;
}
