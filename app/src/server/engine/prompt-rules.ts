import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";

import { ORDERED_PROJECT_ITEM_POSITION_MAX } from "@/lib/agent-rules";
import type { AppDb } from "@/server/db/client";
import { agentRules } from "@/server/db/schema";
import { ProjectConfigError } from "@/server/engine/project-config-error";

/**
 * Project prompt rules (`agent_rules`): ordered text injected into matching
 * agents' prompts. Shared by the `rules` tRPC router and the manager MCP tools;
 * callers validate input shape and publish `promptRuleChanged` after commit.
 */

export type PromptRuleRow = typeof agentRules.$inferSelect;

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export interface PromptRuleFields {
  name: string;
  content: string;
  modelMatch: string;
  audienceMask: number;
}

export interface PromptRulePatch {
  name?: string;
  content?: string;
  modelMatch?: string;
  audienceMask?: number;
  enabled?: boolean;
}

function notFound(): ProjectConfigError {
  return new ProjectConfigError("not_found", "Prompt rule not found");
}

export async function listPromptRules(db: AppDb, projectId: string): Promise<PromptRuleRow[]> {
  return db
    .select()
    .from(agentRules)
    .where(eq(agentRules.projectId, projectId))
    .orderBy(asc(agentRules.position), asc(agentRules.id));
}

async function nextPromptRulePosition(tx: Tx, projectId: string): Promise<number> {
  const rows = await tx
    .select({ id: agentRules.id, position: agentRules.position })
    .from(agentRules)
    .where(eq(agentRules.projectId, projectId))
    .orderBy(asc(agentRules.position), asc(agentRules.id))
    .for("update");
  const last = rows.at(-1)?.position;
  if (last == null) return 0;
  if (last < ORDERED_PROJECT_ITEM_POSITION_MAX) return last + 1;
  for (const [position, row] of rows.entries()) {
    await tx
      .update(agentRules)
      .set({ position })
      .where(and(eq(agentRules.projectId, projectId), eq(agentRules.id, row.id)));
  }
  return rows.length;
}

/** Appends after the last rule, enabled unless `enabled: false`. */
export async function createPromptRule(
  db: AppDb,
  projectId: string,
  fields: PromptRuleFields & { enabled?: boolean },
): Promise<PromptRuleRow> {
  return db.transaction(async (tx) => {
    const position = await nextPromptRulePosition(tx, projectId);
    const [created] = await tx
      .insert(agentRules)
      .values({
        id: crypto.randomUUID(),
        projectId,
        position,
        name: fields.name,
        content: fields.content,
        modelMatch: fields.modelMatch,
        audienceMask: fields.audienceMask,
        enabled: fields.enabled ?? true,
      })
      .returning();
    if (!created) throw new Error("Prompt rule insert returned no row");
    return created;
  });
}

/** Applies only the fields that differ; an unchanged patch returns the row as is. */
export async function updatePromptRule(
  db: AppDb,
  projectId: string,
  id: string,
  patch: PromptRulePatch,
): Promise<PromptRuleRow> {
  const [existing] = await db
    .select()
    .from(agentRules)
    .where(and(eq(agentRules.projectId, projectId), eq(agentRules.id, id)))
    .limit(1);
  if (!existing) throw notFound();
  const changes: PromptRulePatch = {};
  if (patch.name !== undefined && patch.name !== existing.name) changes.name = patch.name;
  if (patch.content !== undefined && patch.content !== existing.content) {
    changes.content = patch.content;
  }
  if (patch.modelMatch !== undefined && patch.modelMatch !== existing.modelMatch) {
    changes.modelMatch = patch.modelMatch;
  }
  if (patch.audienceMask !== undefined && patch.audienceMask !== existing.audienceMask) {
    changes.audienceMask = patch.audienceMask;
  }
  if (patch.enabled !== undefined && patch.enabled !== existing.enabled) {
    changes.enabled = patch.enabled;
  }
  if (Object.keys(changes).length === 0) return existing;
  const [updated] = await db
    .update(agentRules)
    .set({ ...changes, updatedAt: new Date() })
    .where(and(eq(agentRules.projectId, projectId), eq(agentRules.id, id)))
    .returning();
  if (!updated) throw notFound();
  return updated;
}

/** Returns the deleted rule's name. */
export async function deletePromptRule(db: AppDb, projectId: string, id: string): Promise<string> {
  const [deleted] = await db
    .delete(agentRules)
    .where(and(eq(agentRules.projectId, projectId), eq(agentRules.id, id)))
    .returning();
  if (!deleted) throw notFound();
  return deleted.name;
}

/** `orderedIds` must name every rule of the project exactly once. */
export async function reorderPromptRules(
  db: AppDb,
  projectId: string,
  orderedIds: readonly string[],
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await tx
      .select({ id: agentRules.id })
      .from(agentRules)
      .where(eq(agentRules.projectId, projectId))
      .for("update");
    const currentIds = new Set(current.map(({ id }) => id));
    if (
      new Set(orderedIds).size !== orderedIds.length ||
      currentIds.size !== orderedIds.length ||
      orderedIds.some((id) => !currentIds.has(id))
    ) {
      throw new ProjectConfigError("invalid", "Order must contain every prompt rule");
    }
    for (const [position, id] of orderedIds.entries()) {
      await tx
        .update(agentRules)
        .set({ position })
        .where(and(eq(agentRules.projectId, projectId), eq(agentRules.id, id)));
    }
  });
}
