import { isManagerTask, isPatHost } from "./manager-task";

/** Authenticated identity facts, never a client-supplied permission bit. */
export interface ManagerAuthorityIdentity {
  source?: string;
  role?: string;
  isValidator?: boolean;
  roleId?: string;
  managerRoleId?: string | null;
  taskKind?: string;
  workflowId?: string | null;
}

/** Manager privileges belong to the principal, not every agent in its task. */
export function hasManagerAuthority(identity: ManagerAuthorityIdentity): boolean {
  if (identity.source === "client_mcp") return true;
  if (identity.isValidator || !["coordinator", "manager"].includes(identity.role ?? ""))
    return false;
  return (
    (identity.managerRoleId != null && identity.roleId === identity.managerRoleId) ||
    (identity.role === "coordinator" &&
      identity.workflowId != null &&
      isManagerTask({ kind: identity.taskKind ?? "", workflowId: identity.workflowId }))
  );
}

/** Derive a role from persisted identity without promoting joined colleagues. */
export function managerAuthorityRole(
  identity: ManagerAuthorityIdentity & { wireName: string },
): "coordinator" | "manager" | "worker" {
  if (identity.wireName === "coordinator") return "coordinator";
  if (
    identity.source === "runtime" &&
    identity.wireName === "manager" &&
    identity.workflowId === null &&
    isPatHost({ kind: identity.taskKind ?? "", workflowId: identity.workflowId })
  )
    return "manager";
  return "worker";
}
