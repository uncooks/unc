import { eq } from "drizzle-orm";
import { z } from "zod";
import { projects } from "@/server/db/schema";
import {
  destinationAuthorityIdentity,
  lockDestinationAccess,
  lockRoutingAuthorityFences,
} from "../routing/access-fence";
import type { IntegrationProvider } from "../routing/registry";
import { readMutationOrigin } from "../routing/mutation-origin";
import { RoutingRefusal, RoutingRetry } from "../routing/settlement";
import { forgeFrozenAuthoritySchema } from "./contracts";
import { hasForgeDestinationActivation, revalidateForgeConnection } from "./authority";

const stagingAuthoritySchema = z.strictObject({
  projectId: z.string().min(1),
  activationEpoch: z.string().min(1),
});

export const forgeMutationStaging: NonNullable<IntegrationProvider["mutationStaging"]> = {
  async prepare(db, { delivery }) {
    if (!delivery.createProjectId) return null;
    const [project] = await db
      .select({ projectId: projects.id, activationEpoch: projects.forgeAutomationEpoch })
      .from(projects)
      .where(eq(projects.id, delivery.createProjectId));
    return project ?? null;
  },
  async lock(tx, { inbox, delivery, authority }) {
    const origin = await readMutationOrigin(tx, inbox);
    if (origin && origin !== delivery.createProjectId) throw new RoutingRetry("subject_changed");
    const projectId = origin ?? delivery.createProjectId;
    const prepared = stagingAuthoritySchema.safeParse(authority);
    if (
      !projectId ||
      !prepared.success ||
      prepared.data.projectId !== projectId ||
      delivery.routingTrace.some((entry) => entry.step === "project_selection")
    )
      throw new RoutingRefusal("forge_automation_not_configured");
    const destination = { inbox, projectId, stage: "mutation_staging" };
    await lockRoutingAuthorityFences(tx, [
      {
        identity: destinationAuthorityIdentity(destination),
        acquire: async (prefix) => {
          const result = await lockDestinationAccess(prefix, destination);
          if ("refused" in result)
            throw new RoutingRefusal(
              result.refused === "destination_access_revoked"
                ? "forge_automation_not_configured"
                : result.refused,
            );
        },
      },
    ]);
    const [project] = await tx
      .select({ activationEpoch: projects.forgeAutomationEpoch })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project || project.activationEpoch !== prepared.data.activationEpoch)
      throw new RoutingRefusal("forge_automation_not_configured");
    return { projectId, activationEpoch: project.activationEpoch };
  },
  async check(tx, { inbox, authority, projectId }) {
    const marker = stagingAuthoritySchema.safeParse(authority);
    const frozen = forgeFrozenAuthoritySchema.safeParse(inbox.accessTarget.frozen);
    if (
      !marker.success ||
      !frozen.success ||
      (projectId !== undefined && marker.data.projectId !== projectId) ||
      !(await revalidateForgeConnection(tx, frozen.data, marker.data.projectId, false)) ||
      !(await hasForgeDestinationActivation(tx, frozen.data, marker.data.projectId))
    )
      return false;
    const [project] = await tx
      .select({ epoch: projects.forgeAutomationEpoch })
      .from(projects)
      .where(eq(projects.id, marker.data.projectId));
    return project?.epoch === marker.data.activationEpoch;
  },
};
