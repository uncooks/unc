import { projectChannelCoordinates } from "../routing/channel-projection";
import type { AppDb } from "@/server/db/client";
import { listIntegrationProviders, type ChannelDestinationOption } from "../routing/registry";

/** Provider pickers expose destination metadata only, never credentials. */
export async function listChannelDestinations(
  db: AppDb,
  project: { id: string; accountId: string },
): Promise<ChannelDestinationOption[]> {
  const destinations: ChannelDestinationOption[] = [];
  for (const provider of listIntegrationProviders()) {
    if (!provider.listDestinations) continue;
    const options = await provider.listDestinations(db, {
      accountId: project.accountId,
      projectId: project.id,
    });
    for (const option of options) {
      if (option.provider !== provider.id || !provider.channelKinds?.[option.kind])
        throw new Error("integration_destination_kind_invalid");
      destinations.push({
        ...option,
        destination: projectChannelCoordinates(option.provider, option.kind, option.destination),
      });
    }
  }
  return destinations;
}
