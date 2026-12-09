import { isJsonObject, type JsonObject } from "@/lib/json-value";
import { connectionEventAvailability } from "./event-availability";
import {
  getAuthorityKind,
  listIntegrationProviders,
  supportsLoopRoutingKey,
  loopEventTypes,
  type ConnectionOption,
  type EventAvailability,
} from "./registry";
import { eventEnvelopeSchemaForType } from "./template-language/schema";

type Tx = Parameters<NonNullable<ReturnType<typeof getAuthorityKind>["listConnections"]>>[0];

interface CatalogProject {
  id: string;
  slug: string;
  repoUrl: string | null;
  forgeRepoId: string | null;
}

/** The loop trigger catalog shared by the settings editor and the manager MCP tools. */
export function loopTriggerCatalog(project: CatalogProject) {
  return {
    providers: listIntegrationProviders()
      .filter((provider) => loopEventTypes(provider.id).length)
      .map((provider) => ({
        id: provider.id,
        label: provider.label ?? provider.id,
        eventLabels: Object.fromEntries(
          Object.values(provider.eventTypes).map((type) => [type.type, type.label]),
        ),
        types: loopEventTypes(provider.id).map((type) => ({
          type: type.type,
          label: type.label,
          eventClass: type.eventClass,
          machineAuthenticated: type.machineAuthenticated ?? false,
          carriesCommand: type.carriesCommand ?? Boolean(type.commandSchema),
          previewLimitations: type.previewLimitations ?? null,
          authorityKind: type.authorityKind,
          hasConnections:
            typeof getAuthorityKind(type.authorityKind).listConnections === "function",
          requiresSamplePayload: type.payloadSchemaFromSample ?? false,
          catalogPayloadSchema: type.catalogPayloadSchema ?? null,
          eventEnvelopeSchema: eventEnvelopeSchemaForType(type),
          testMatchSample:
            type.testMatchSample?.({
              projectSlug: project.slug,
              ...(project.repoUrl
                ? { repository: { url: project.repoUrl, id: project.forgeRepoId } }
                : {}),
            }) ?? null,
          followUpSupported: typeof type.resolveFollowUpOwner === "function",
          ownerResolvers: type.ownerResolvers ?? [],
          followUpPayloadSchema: type.followUpPayloadSchema ?? null,
          hasTriggerChannel: Boolean(type.triggerChannelKinds?.length),
          supportsWorkOnTriggerHead: type.supportsWorkOnTriggerHead ?? false,
          filterFields: type.filterFields ?? null,
          supportsRoutingKey: supportsLoopRoutingKey(type),
        })),
      })),
  };
}

export type LoopConnection = ConnectionOption & {
  eventAvailability: Record<string, EventAvailability>;
};

/** Public connection choices for one authority kind, with redacted config and event availability. */
export async function listLoopConnections(
  tx: Tx,
  project: { id: string; accountId: string },
  authorityKind: string,
  eventType?: string,
): Promise<LoopConnection[]> {
  const authority = getAuthorityKind(authorityKind);
  const options =
    (await authority.listConnections?.(tx, {
      accountId: project.accountId,
      projectId: project.id,
    })) ?? [];
  const connections: LoopConnection[] = [];
  for (const option of options) {
    const authorityConfig = authority.redactConfig(
      authority.configSchema.parse(option.authorityConfig),
    );
    if (!isJsonObject(authorityConfig)) throw new Error("Connection config must be an object");
    connections.push({
      ...option,
      authorityConfig: authorityConfig satisfies JsonObject,
      eventAvailability: await connectionEventAvailability(tx, {
        accountId: project.accountId,
        projectId: project.id,
        authorityKind,
        connection: option,
        eventType,
      }),
    });
  }
  return connections;
}
