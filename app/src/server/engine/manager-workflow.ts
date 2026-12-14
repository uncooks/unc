import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projects, roles, workflows } from "@/server/db/schema";
import { MANAGER_DEFAULT_AGENT, MANAGER_ROLE_NAME } from "./manager";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/** Call inside the project writer's transaction; project lock serializes seeding and role changes. */
export async function seedManagerWorkflow(tx: Tx, projectId: string): Promise<string> {
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  if (!project) throw new Error("Project not found");
  const [role] = project.managerRoleId
    ? await tx.select().from(roles).where(eq(roles.id, project.managerRoleId))
    : [];
  let roleId = project.managerRoleId;
  if (!role || role.projectId !== projectId || role.deletedAt !== null) {
    const activeRoles = await tx
      .select({ name: roles.name })
      .from(roles)
      .where(and(eq(roles.projectId, projectId), isNull(roles.deletedAt)));
    const names = new Set(activeRoles.map((r) => r.name));
    let name = MANAGER_ROLE_NAME;
    for (let suffix = 2; names.has(name); suffix++) name = `Manager (${String(suffix)})`;
    roleId = crypto.randomUUID();
    await tx.insert(roles).values({
      id: roleId,
      projectId,
      name,
      description: MANAGER_ROLE_NAME,
      // Prompt additions; the built-in instructions come from `manager.md`.
      systemPrompt: "",
      agent: { ...MANAGER_DEFAULT_AGENT },
    });
  }
  if (!roleId) throw new Error("Manager role unavailable");
  await setProjectManagerRole(tx, projectId, roleId);
  const active = await tx
    .select()
    .from(workflows)
    .where(and(eq(workflows.projectId, projectId), isNull(workflows.deletedAt)));
  const manager = active.find((wf) => wf.isManagerWorkflow);
  if (manager) return manager.id;
  const collision = active.find((wf) => wf.name === "Manager");
  if (collision) {
    const names = new Set(active.map((wf) => wf.name));
    let name = "Manager (custom)";
    for (let suffix = 2; names.has(name); suffix++) name = `Manager (custom ${String(suffix)})`;
    await tx.update(workflows).set({ name }).where(eq(workflows.id, collision.id));
  }
  const id = crypto.randomUUID();
  await tx.insert(workflows).values({
    id,
    projectId,
    name: "Manager",
    coordinatorRoleId: roleId,
    isManagerWorkflow: true,
  });
  return id;
}

/** All project manager-role writers synchronize the protected coordinator in the same transaction. */
export async function setProjectManagerRole(
  tx: Tx,
  projectId: string,
  roleId: string,
): Promise<void> {
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  const [role] = await tx.select().from(roles).where(eq(roles.id, roleId)).for("share");
  if (!role || role.projectId !== projectId || role.deletedAt !== null)
    throw new Error("Manager role must be active in this project");
  await tx.update(projects).set({ managerRoleId: roleId }).where(eq(projects.id, projectId));
  await tx
    .update(workflows)
    .set({ coordinatorRoleId: roleId, agentOverrides: null })
    .where(and(eq(workflows.projectId, projectId), eq(workflows.isManagerWorkflow, true)));
}
