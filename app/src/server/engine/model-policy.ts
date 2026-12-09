import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";

import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { projectModels, projects } from "@/server/db/schema";
import { ProjectConfigError } from "@/server/engine/project-config-error";
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";

/**
 * Project model policy (Settings → Models): per-model compaction overrides
 * (`project_models`) and the session policy on the project row (auto-resume
 * after a quota reset, validator context limit). Shared by the tRPC routers and
 * the manager MCP tools; callers validate input shape and publish after commit
 * (`projectModelChanged` for overrides, `projectChanged` for session policy).
 */

export type ProjectModelRow = typeof projectModels.$inferSelect;

export interface ProjectModelFields {
  modelMatch: string;
  autoCompactTokens: number;
  maxCompactions: number;
}

export interface ProjectModelPatch {
  modelMatch?: string;
  autoCompactTokens?: number;
  maxCompactions?: number;
  enabled?: boolean;
}

function notFound(): ProjectConfigError {
  return new ProjectConfigError("not_found", "Model not found");
}

function alreadyConfigured(modelMatch: string): ProjectConfigError {
  return new ProjectConfigError(
    "conflict",
    modelMatch === ""
      ? 'The "All models" policy is already configured in this project'
      : `Model "${modelMatch}" is already configured in this project`,
  );
}

/** Runs a write in a savepoint so a unique violation leaves a caller's transaction usable. */
async function uniqueMatch<T>(db: AppDb, modelMatch: string, write: (db: AppDb) => Promise<T>) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- A savepoint exposes the same query surface as the root handle.
    return await db.transaction((tx) => write(tx as unknown as AppDb));
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error)) throw alreadyConfigured(modelMatch);
    throw error;
  }
}

export async function listProjectModels(db: AppDb, projectId: string): Promise<ProjectModelRow[]> {
  return db
    .select()
    .from(projectModels)
    .where(eq(projectModels.projectId, projectId))
    .orderBy(asc(projectModels.modelMatch), asc(projectModels.id));
}

/** The override whose model match is exactly `modelMatch` (`""` is the all-models entry). */
export async function findProjectModelByMatch(
  db: AppDb,
  projectId: string,
  modelMatch: string,
): Promise<ProjectModelRow> {
  const [row] = await db
    .select()
    .from(projectModels)
    .where(and(eq(projectModels.projectId, projectId), eq(projectModels.modelMatch, modelMatch)))
    .limit(1);
  if (!row) throw notFound();
  return row;
}

export async function createProjectModel(
  db: AppDb,
  projectId: string,
  fields: ProjectModelFields,
): Promise<ProjectModelRow> {
  return uniqueMatch(db, fields.modelMatch, async (writer) => {
    const [created] = await writer
      .insert(projectModels)
      .values({ id: crypto.randomUUID(), projectId, enabled: true, ...fields })
      .returning();
    if (!created) throw new Error("Model insert returned no row");
    return created;
  });
}

/** Applies only the fields that differ; an unchanged patch returns the row as is. */
export async function updateProjectModel(
  db: AppDb,
  projectId: string,
  id: string,
  patch: ProjectModelPatch,
): Promise<ProjectModelRow> {
  const [existing] = await db
    .select()
    .from(projectModels)
    .where(and(eq(projectModels.projectId, projectId), eq(projectModels.id, id)))
    .limit(1);
  if (!existing) throw notFound();
  const changes: ProjectModelPatch = {};
  for (const key of ["modelMatch", "autoCompactTokens", "maxCompactions", "enabled"] as const) {
    if (patch[key] !== undefined && patch[key] !== existing[key]) {
      Object.assign(changes, { [key]: patch[key] });
    }
  }
  if (Object.keys(changes).length === 0) return existing;
  return uniqueMatch(db, changes.modelMatch ?? existing.modelMatch, async (writer) => {
    const [updated] = await writer
      .update(projectModels)
      .set({ ...changes, updatedAt: new Date() })
      .where(and(eq(projectModels.projectId, projectId), eq(projectModels.id, id)))
      .returning();
    if (!updated) throw notFound();
    return updated;
  });
}

export async function deleteProjectModel(db: AppDb, projectId: string, id: string): Promise<void> {
  const deleted = await db
    .delete(projectModels)
    .where(and(eq(projectModels.projectId, projectId), eq(projectModels.id, id)))
    .returning();
  if (deleted.length === 0) throw notFound();
}

export interface ProjectSessionPolicy {
  autoResumeOnQuota: boolean;
  validatorMaxTodos: number;
}

export async function getProjectSessionPolicy(
  db: AppDb,
  projectId: string,
): Promise<ProjectSessionPolicy> {
  const [row] = await db
    .select({
      autoResumeOnQuota: projects.autoResumeOnQuota,
      validatorMaxTodos: projects.validatorMaxTodos,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!row) throw new ProjectConfigError("not_found", "Project not found");
  return row;
}

/**
 * Write the session policy. An auto-resume change goes through
 * `mutateProjectQuotaPolicy`, which locks the project before a page of its
 * tasks and republishes their cards, the same path as `project.update`.
 */
export async function updateProjectSessionPolicy(
  db: AppDb,
  projectId: string,
  patch: Partial<ProjectSessionPolicy>,
): Promise<void> {
  await mutateProjectQuotaPolicy(db, projectId, patch.autoResumeOnQuota, async (tx) => {
    const set: Partial<typeof projects.$inferInsert> = {};
    if (patch.autoResumeOnQuota !== undefined) set.autoResumeOnQuota = patch.autoResumeOnQuota;
    if (patch.validatorMaxTodos !== undefined) set.validatorMaxTodos = patch.validatorMaxTodos;
    if (Object.keys(set).length === 0) return;
    await tx.update(projects).set(set).where(eq(projects.id, projectId));
  });
}
