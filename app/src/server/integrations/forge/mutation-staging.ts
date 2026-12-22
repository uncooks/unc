import type { JsonObject } from "@/lib/json-value";
import {
  checkFrozenForgeDestination,
  frozenForgeDestination,
  lockRemoteRouting,
  remoteRoutingEvidence,
} from "./remote-routing";
import { z } from "zod";
import type { IntegrationProvider } from "../routing/registry";
import { readMutationOrigin } from "../routing/mutation-origin";
import { RoutingRefusal } from "../routing/settlement";

const stagingAuthoritySchema = z.strictObject({
  projectId: z.string().min(1),
  activationEpoch: z.string().min(1),
  remoteId: z.string().min(1),
});

export const forgeMutationStaging: NonNullable<IntegrationProvider["mutationStaging"]> = {
  prepare(_db, { inbox }) {
    const remote = remoteRoutingEvidence(inbox);
    if (remote) {
      const projectId = remote.routing.owner?.projectId ?? remote.routing.createProjectId;
      const destination = projectId && frozenForgeDestination(remote, projectId);
      return Promise.resolve(
        destination
          ? {
              projectId: destination.anchor.projectId,
              remoteId: destination.anchor.remoteId,
              activationEpoch: destination.activationEpoch,
            }
          : null,
      );
    }
    return Promise.resolve(null);
  },
  async lock(tx, { inbox, delivery, authority }): Promise<JsonObject> {
    const remote = remoteRoutingEvidence(inbox);
    if (remote) {
      await lockRemoteRouting(tx, inbox);
      if (remote.routing.ownerRefusal) throw new RoutingRefusal(remote.routing.ownerRefusal);
      const origin = await readMutationOrigin(tx, inbox);
      if (origin && origin !== delivery.createProjectId) throw new RoutingRefusal("owner_changed");
      const marker = stagingAuthoritySchema.safeParse(authority).data;
      const destination = marker && frozenForgeDestination(remote, marker.projectId);
      if (
        !marker ||
        !destination ||
        marker.remoteId !== destination.anchor.remoteId ||
        marker.activationEpoch !== destination.activationEpoch ||
        marker.projectId !== delivery.createProjectId
      )
        throw new RoutingRefusal("forge_automation_not_configured");
      const checked = await checkFrozenForgeDestination(tx, remote, marker, true);
      if ("refused" in checked) throw new RoutingRefusal(checked.refused);
      return {
        projectId: marker.projectId,
        remoteId: destination.anchor.remoteId,
        activationEpoch: marker.activationEpoch,
      };
    }
    throw new RoutingRefusal("forge_automation_not_configured");
  },
  async check(tx, { inbox, authority, projectId }) {
    const marker = stagingAuthoritySchema.safeParse(authority);
    const remote = remoteRoutingEvidence(inbox);
    if (remote) {
      if (!marker.success || (projectId !== undefined && marker.data.projectId !== projectId))
        return false;
      const destination = frozenForgeDestination(remote, marker.data.projectId);
      return (
        destination?.anchor.remoteId === marker.data.remoteId &&
        destination.activationEpoch === marker.data.activationEpoch &&
        !("refused" in (await checkFrozenForgeDestination(tx, remote, marker.data)))
      );
    }
    return false;
  },
};
