import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, roles, workflowRoles, workflows } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";

type Db = AppDb | Tx;
type RoleState = Pick<
  typeof roles.$inferSelect,
  "id" | "projectId" | "name" | "isValidator" | "deletedAt"
>;

export type ValidatorConstraintCode =
  | "manager_role_member"
  | "coordinator_is_participant"
  | "coordinator_is_validator"
  | "default_required"
  | "default_not_member"
  | "default_not_validator"
  | "default_role_inactive";

/** The project Manager role coordinates only the protected Manager workflow. */
export const MANAGER_ROLE_WORKFLOW_MESSAGE =
  "The Manager role can only coordinate the Manager workflow";

export interface ValidatorConstraintViolation {
  code: ValidatorConstraintCode;
  message: string;
}

export interface WorkflowValidatorShape {
  coordinatorRoleId: string;
  roleIds: string[];
  defaultValidatorRoleId: string | null;
}

/**
 * The default a workflow write stores. A defined request wins, including an
 * explicit null; the shape check validates it. Otherwise a valid current
 * default is kept, else the sole active validator participant, else null.
 */
export function resolveDefaultValidatorRoleId(input: {
  roleIds: string[];
  requestedDefaultValidatorRoleId: string | null | undefined;
  currentDefaultValidatorRoleId?: string | null;
  roleRows: readonly RoleState[];
}): string | null {
  if (input.requestedDefaultValidatorRoleId !== undefined) {
    return input.requestedDefaultValidatorRoleId;
  }
  const roleById = new Map(input.roleRows.map((role) => [role.id, role]));
  const current = input.currentDefaultValidatorRoleId;
  if (
    current &&
    input.roleIds.includes(current) &&
    roleById.get(current)?.isValidator === true &&
    roleById.get(current)?.deletedAt === null
  ) {
    return current;
  }
  const eligible = input.roleIds.filter((roleId) => {
    const role = roleById.get(roleId);
    return role?.isValidator === true && role.deletedAt === null;
  });
  return eligible.length === 1 ? (eligible[0] ?? null) : null;
}

function violation(code: ValidatorConstraintCode, message: string): ValidatorConstraintViolation {
  return { code, message };
}

function evaluateWorkflowValidatorShape(
  input: WorkflowValidatorShape,
  roleById: ReadonlyMap<string, RoleState>,
): ValidatorConstraintViolation | null {
  if (input.roleIds.includes(input.coordinatorRoleId)) {
    return violation(
      "coordinator_is_participant",
      "The coordinator role cannot also be a participant role",
    );
  }
  if (roleById.get(input.coordinatorRoleId)?.isValidator === true) {
    return violation("coordinator_is_validator", "The coordinator role cannot be a validator role");
  }

  if (input.defaultValidatorRoleId === null) {
    const hasActiveValidator = input.roleIds.some((roleId) => {
      const role = roleById.get(roleId);
      return role?.isValidator === true && role.deletedAt === null;
    });
    return hasActiveValidator
      ? violation(
          "default_required",
          "A workflow with validator roles must nominate a default validator role",
        )
      : null;
  }
  if (!input.roleIds.includes(input.defaultValidatorRoleId)) {
    return violation(
      "default_not_member",
      "The default validator role must be a participant in the workflow",
    );
  }
  const defaultRole = roleById.get(input.defaultValidatorRoleId);
  if (defaultRole?.isValidator !== true) {
    return violation(
      "default_not_validator",
      "The default validator role must be marked as a validator",
    );
  }
  if (defaultRole.deletedAt !== null) {
    return violation("default_role_inactive", "The default validator role must be active");
  }
  return null;
}

/** Lock every role in a project before a workflow membership/default mutation. */
export async function lockProjectValidatorRoles(tx: Tx, projectId: string): Promise<RoleState[]> {
  return tx
    .select({
      id: roles.id,
      projectId: roles.projectId,
      name: roles.name,
      isValidator: roles.isValidator,
      deletedAt: roles.deletedAt,
    })
    .from(roles)
    .where(eq(roles.projectId, projectId))
    .orderBy(roles.id)
    .for("update");
}

/**
 * Shape check shared by every general workflow writer. Callers apply it only
 * to non-Manager workflows, so any Manager-role member is a violation.
 */
export async function findWorkflowValidatorConstraintViolation(
  db: Db,
  input: WorkflowValidatorShape,
): Promise<ValidatorConstraintViolation | null> {
  const memberIds = [...new Set([input.coordinatorRoleId, ...input.roleIds])];
  const roleRows = await db
    .select({
      id: roles.id,
      projectId: roles.projectId,
      name: roles.name,
      isValidator: roles.isValidator,
      deletedAt: roles.deletedAt,
      managerRoleId: projects.managerRoleId,
    })
    .from(roles)
    .innerJoin(projects, eq(projects.id, roles.projectId))
    .where(inArray(roles.id, memberIds));
  if (roleRows.some((role) => role.managerRoleId === role.id))
    return violation("manager_role_member", MANAGER_ROLE_WORKFLOW_MESSAGE);
  return evaluateWorkflowValidatorShape(input, new Map(roleRows.map((role) => [role.id, role])));
}

/** Compatibility message-only wrapper for callers that do not surface codes. */
export async function findWorkflowValidatorViolation(
  db: Db,
  input: WorkflowValidatorShape,
): Promise<string | null> {
  return (await findWorkflowValidatorConstraintViolation(db, input))?.message ?? null;
}

export async function findExistingWorkflowValidatorViolation(
  db: Db,
  workflowId: string,
): Promise<string | null> {
  const [workflow] = await db
    .select({
      coordinatorRoleId: workflows.coordinatorRoleId,
      defaultValidatorRoleId: workflows.defaultValidatorRoleId,
    })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  if (!workflow) return null;
  const roleRows = await db
    .select({ roleId: workflowRoles.roleId })
    .from(workflowRoles)
    .where(eq(workflowRoles.workflowId, workflowId));
  return findWorkflowValidatorViolation(db, {
    coordinatorRoleId: workflow.coordinatorRoleId,
    roleIds: roleRows.map((row) => row.roleId),
    defaultValidatorRoleId: workflow.defaultValidatorRoleId,
  });
}

async function readShapeRoles(db: Db, ids: readonly string[]): Promise<RoleState[]> {
  if (ids.length === 0) return [];
  return db
    .select({
      id: roles.id,
      projectId: roles.projectId,
      name: roles.name,
      isValidator: roles.isValidator,
      deletedAt: roles.deletedAt,
    })
    .from(roles)
    .where(inArray(roles.id, [...ids]));
}

/**
 * Before a workflow restore: keep a valid stored default, else store the sole
 * active validator participant, else null. The caller holds the project role
 * locks and the workflow row, then validates with
 * `findExistingWorkflowValidatorViolation`.
 */
export async function repairExistingWorkflowDefaultValidator(
  tx: Tx,
  workflowId: string,
): Promise<void> {
  const [workflow] = await tx
    .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
    .from(workflows)
    .where(eq(workflows.id, workflowId))
    .limit(1);
  if (!workflow) return;
  const memberships = await tx
    .select({ roleId: workflowRoles.roleId })
    .from(workflowRoles)
    .where(eq(workflowRoles.workflowId, workflowId));
  const roleIds = memberships.map((row) => row.roleId);
  const next = resolveDefaultValidatorRoleId({
    roleIds,
    requestedDefaultValidatorRoleId: undefined,
    currentDefaultValidatorRoleId: workflow.defaultValidatorRoleId,
    roleRows: await readShapeRoles(tx, roleIds),
  });
  if (next !== workflow.defaultValidatorRoleId) {
    await tx
      .update(workflows)
      .set({ defaultValidatorRoleId: next })
      .where(eq(workflows.id, workflowId));
  }
}

export type RoleValidatorMutationAction =
  | "mark_validator"
  | "unmark_validator"
  | "archive"
  | "restore";

export interface WorkflowDefaultValidatorRepair {
  workflowId: string;
  defaultValidatorRoleId: string | null;
}

export interface LockedRoleValidatorMutation {
  role: typeof roles.$inferSelect | null;
  violation: ValidatorConstraintViolation | null;
  /** Default changes the mutation implies; apply them after the role write. */
  defaultRepairs: WorkflowDefaultValidatorRepair[];
}

/** Write the defaults `lockAndValidateRoleValidatorMutation` computed. */
export async function applyWorkflowDefaultValidatorRepairs(
  tx: Tx,
  repairs: readonly WorkflowDefaultValidatorRepair[],
): Promise<void> {
  for (const repair of repairs) {
    await tx
      .update(workflows)
      .set({ defaultValidatorRoleId: repair.defaultValidatorRoleId })
      .where(eq(workflows.id, repair.workflowId));
  }
}

/**
 * Lock the role first, then every active workflow it affects. Workflow writers
 * lock all project roles before their workflow row, so the order is shared.
 *
 * The mutation keeps each workflow's valid default, else nominates the sole
 * remaining active validator participant, else clears it. Two or more active
 * validators without a valid default refuse the mutation.
 */
export async function lockAndValidateRoleValidatorMutation(
  tx: Tx,
  input: {
    projectId: string;
    roleId: string;
    action: RoleValidatorMutationAction;
  },
): Promise<LockedRoleValidatorMutation> {
  const [role] = await tx
    .select()
    .from(roles)
    .where(and(eq(roles.id, input.roleId), eq(roles.projectId, input.projectId)))
    .for("update")
    .limit(1);
  if (!role) return { role: null, violation: null, defaultRepairs: [] };

  const affectedIds = await tx
    .select({ id: workflows.id })
    .from(workflows)
    .leftJoin(workflowRoles, eq(workflowRoles.workflowId, workflows.id))
    .where(
      and(
        eq(workflows.projectId, input.projectId),
        or(
          and(
            isNull(workflows.deletedAt),
            or(eq(workflows.coordinatorRoleId, role.id), eq(workflowRoles.roleId, role.id)),
          ),
          eq(workflows.defaultValidatorRoleId, role.id),
        ),
      ),
    )
    .orderBy(workflows.id);
  const workflowIds = [...new Set(affectedIds.map((row) => row.id))];
  const lockedWorkflows =
    workflowIds.length === 0
      ? []
      : await tx
          .select()
          .from(workflows)
          .where(inArray(workflows.id, workflowIds))
          .orderBy(workflows.id)
          .for("update");

  const nextIsValidator =
    input.action === "mark_validator"
      ? true
      : input.action === "unmark_validator"
        ? false
        : role.isValidator;
  const nextDeletedAt =
    input.action === "archive" ? new Date() : input.action === "restore" ? null : role.deletedAt;

  const defaultRepairs: WorkflowDefaultValidatorRepair[] = [];
  for (const workflow of lockedWorkflows) {
    const memberships = await tx
      .select({ roleId: workflowRoles.roleId })
      .from(workflowRoles)
      .where(eq(workflowRoles.workflowId, workflow.id));
    const roleIds = memberships.map((membership) => membership.roleId);
    const roleRows = await readShapeRoles(tx, [
      ...new Set([workflow.coordinatorRoleId, ...roleIds]),
    ]);
    const roleById = new Map(roleRows.map((row) => [row.id, row]));
    roleById.set(role.id, {
      id: role.id,
      projectId: role.projectId,
      name: role.name,
      isValidator: nextIsValidator,
      deletedAt: nextDeletedAt,
    });
    const nextDefault = resolveDefaultValidatorRoleId({
      roleIds,
      requestedDefaultValidatorRoleId: undefined,
      currentDefaultValidatorRoleId: workflow.defaultValidatorRoleId,
      roleRows: [...roleById.values()],
    });
    const found = evaluateWorkflowValidatorShape(
      {
        coordinatorRoleId: workflow.coordinatorRoleId,
        roleIds,
        defaultValidatorRoleId: nextDefault,
      },
      roleById,
    );
    if (found) {
      if (input.action === "mark_validator" && found.code === "coordinator_is_validator") {
        return {
          role,
          violation: {
            code: found.code,
            message: `This role coordinates workflow "${workflow.name}" and cannot be a validator role`,
          },
          defaultRepairs: [],
        };
      }
      const action =
        input.action === "archive"
          ? "archiving this role"
          : input.action === "restore"
            ? "restoring this role"
            : input.action === "unmark_validator"
              ? "unmarking this role as a validator"
              : "marking this role as a validator";
      const message =
        found.code === "default_required"
          ? `${found.message}; choose its default validator first`
          : found.message;
      return {
        role,
        violation: {
          code: found.code,
          message: `Workflow "${workflow.name}" blocks ${action}: ${message}`,
        },
        defaultRepairs: [],
      };
    }
    if (nextDefault !== workflow.defaultValidatorRoleId) {
      defaultRepairs.push({ workflowId: workflow.id, defaultValidatorRoleId: nextDefault });
    }
  }
  return { role, violation: null, defaultRepairs };
}
