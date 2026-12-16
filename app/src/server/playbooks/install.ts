import crypto from "node:crypto";
import { and, eq, isNull, max } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { roles, workflowRoles, workflows } from "@/server/db/schema";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import type { AdapterOption } from "@/lib/available-adapters";
import {
  findWorkflowValidatorViolation,
  lockProjectValidatorRoles,
  resolveDefaultValidatorRoleId,
} from "@/server/engine/validator-constraints";
import { rearmRosterScansForProject } from "@/server/integrations/slack/roster";
import type { Tx } from "@/server/task-state/tx";
import { resolveTierAgent } from "@/server/playbooks/models";
import type { PlaybookSource } from "@/server/playbooks/source";
import type { Playbook } from "@/server/playbooks/schema";

export function assertPlaybookRepository(playbook: Playbook, hasRepository: boolean) {
  if (playbook.requiresRepository && !hasRepository)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Playbook "${playbook.name}" needs a repository`,
    });
}

/**
 * The requested playbooks and everything they require, each once, every
 * requirement before its dependent. Refuses an unknown id or a
 * repository-requiring playbook if the project has no repository.
 */
export async function resolvePlaybooks(
  source: PlaybookSource,
  ids: readonly string[],
  hasRepository: boolean,
): Promise<Playbook[]> {
  const ordered: Playbook[] = [];
  const seen = new Set<string>();
  const visit = async (id: string, path: readonly string[]): Promise<void> => {
    if (seen.has(id)) return;
    if (path.includes(id))
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: `Playbook requirements form a cycle: ${[...path, id].join(" → ")}`,
      });
    const playbook = await source.get(id);
    if (!playbook)
      throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown playbook "${id}"` });
    assertPlaybookRepository(playbook, hasRepository);
    for (const required of playbook.requires) await visit(required, [...path, id]);
    seen.add(id);
    ordered.push(playbook);
  };
  for (const id of ids) await visit(id, []);
  return ordered;
}

export interface InstallResult {
  /** Playbook ids whose workflow was created. */
  installed: string[];
  /** Playbook ids skipped because the project already has a workflow of that name. */
  skipped: string[];
  rolesCreated: boolean;
}

/**
 * Installs resolved playbooks (see `resolvePlaybooks`) into a project inside
 * the caller's transaction. A workflow whose name the project already uses is
 * skipped. A role whose name the project already uses is reused as it stands;
 * otherwise it is created with its tier resolved against `adapters`. A reused
 * role that breaks the workflow's validator rules refuses the whole install.
 */
export async function installPlaybooks(
  tx: Tx,
  projectId: string,
  playbooks: readonly Playbook[],
  adapters: readonly AdapterOption[],
): Promise<InstallResult> {
  const lockedRoles = await lockProjectValidatorRoles(tx, projectId);
  const roleStates = lockedRoles.filter((role) => role.deletedAt === null);
  const roleIdByName = new Map(roleStates.map((role) => [role.name, role.id]));
  const existingWorkflows = await tx
    .select({ name: workflows.name })
    .from(workflows)
    .where(and(eq(workflows.projectId, projectId), isNull(workflows.deletedAt)));
  const workflowNames = new Set(existingWorkflows.map((wf) => wf.name));
  const [maxRow] = await tx
    .select({ value: max(workflows.position) })
    .from(workflows)
    .where(eq(workflows.projectId, projectId));
  let position = (maxRow?.value ?? -1) + 1;

  const result: InstallResult = { installed: [], skipped: [], rolesCreated: false };
  for (const playbook of playbooks) {
    const wf = playbook.workflow;
    if (workflowNames.has(wf.name)) {
      result.skipped.push(playbook.id);
      continue;
    }
    for (const role of playbook.roles) {
      if (roleIdByName.has(role.name)) continue;
      const id = crypto.randomUUID();
      await tx.insert(roles).values({
        id,
        projectId,
        name: role.name,
        description: role.description.trim(),
        systemPrompt: normalizeMarkdown(role.systemPrompt),
        agent: resolveTierAgent(adapters, role.tier),
        isValidator: role.isValidator,
        avatarVariant: role.avatarVariant,
      });
      roleIdByName.set(role.name, id);
      roleStates.push({
        id,
        projectId,
        name: role.name,
        isValidator: role.isValidator,
        deletedAt: null,
      });
      result.rolesCreated = true;
    }
    const roleId = (name: string): string => {
      const id = roleIdByName.get(name);
      if (!id) throw new Error(`playbook ${playbook.id}: unknown role "${name}"`);
      return id;
    };
    const coordinatorRoleId = roleId(wf.coordinator);
    const participantIds = wf.participants.map(roleId);
    const defaultValidatorRoleId = resolveDefaultValidatorRoleId({
      roleIds: participantIds,
      requestedDefaultValidatorRoleId:
        wf.defaultValidator === undefined ? undefined : roleId(wf.defaultValidator),
      roleRows: roleStates,
    });
    const violation = await findWorkflowValidatorViolation(tx, {
      coordinatorRoleId,
      roleIds: participantIds,
      defaultValidatorRoleId,
    });
    if (violation)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Cannot add "${playbook.name}" with this project's roles: ${violation}`,
      });
    const id = crypto.randomUUID();
    await tx.insert(workflows).values({
      id,
      projectId,
      name: wf.name,
      coordinatorRoleId,
      position: position++,
      isGoalWorkflow: wf.isGoalWorkflow,
      isCollabWorkflow: wf.isCollabWorkflow,
      description: wf.description,
    });
    if (participantIds.length > 0)
      await tx
        .insert(workflowRoles)
        .values(participantIds.map((participant) => ({ workflowId: id, roleId: participant })));
    if (defaultValidatorRoleId !== null)
      await tx.update(workflows).set({ defaultValidatorRoleId }).where(eq(workflows.id, id));
    workflowNames.add(wf.name);
    result.installed.push(playbook.id);
  }
  if (result.rolesCreated) await rearmRosterScansForProject(tx, projectId);
  return result;
}
