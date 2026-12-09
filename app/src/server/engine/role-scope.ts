import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { projectLinks, projects } from "@/server/db/schema";

export class InvalidRoleScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRoleScopeError";
  }
}

/** Validate the exact directed host -> target advisory edge. */
export async function validateRoleScope(
  db: AppDb,
  hostProjectId: string,
  scopeProjectId: string | null,
  isValidator: boolean,
): Promise<void> {
  if (scopeProjectId == null) return;
  if (isValidator) {
    throw new InvalidRoleScopeError("A role cannot be both scoped advisory and a validator");
  }
  if (scopeProjectId === hostProjectId) {
    throw new InvalidRoleScopeError("A role cannot scope to its own project");
  }
  const [host] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, hostProjectId))
    .limit(1);
  if (!host) throw new InvalidRoleScopeError("Host project not found");
  const rows = await db
    .select({ targetId: projects.id })
    .from(projectLinks)
    .innerJoin(projects, eq(projectLinks.targetProjectId, projects.id))
    .where(
      and(
        eq(projectLinks.sourceProjectId, hostProjectId),
        eq(projectLinks.targetProjectId, scopeProjectId),
        eq(projectLinks.accountId, host.accountId),
        eq(projectLinks.accountId, projects.accountId),
      ),
    )
    .limit(1);
  if (!rows[0]) {
    throw new InvalidRoleScopeError(
      "Scope project must be a directly linked project in the same account",
    );
  }
}
