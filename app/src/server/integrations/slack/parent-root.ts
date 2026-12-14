import { and, eq, or } from "drizzle-orm";
import { integrationOutbox } from "@/server/db/schema";
import { resolveOutboxRootByProviderMessage } from "../outbound/roots";
import type { EventTypeSpec } from "../routing/registry";
import { slackCoordinatesSchema, slackRoutingPayloadSchema } from "./routing-types";

/** A marker is provenance only; scope it to the same installation and conversation. */
export const resolveSlackParentRoot: NonNullable<EventTypeSpec["resolveParentRoot"]> = async (
  tx,
  inbox,
) => {
  const payload = slackRoutingPayloadSchema.safeParse(inbox.payload);
  if (!payload.success || !payload.data.channelId || !payload.data.threadTs)
    return { unrelated: true };
  const { channelId, threadTs } = payload.data;
  for (const id of [...(inbox.parentRootMarker ? [inbox.parentRootMarker] : []), threadTs]) {
    const rows = await tx
      .select()
      .from(integrationOutbox)
      .where(
        and(
          eq(integrationOutbox.accountId, inbox.accountId),
          eq(integrationOutbox.op, "create_root"),
          or(eq(integrationOutbox.marker, id), eq(integrationOutbox.providerMessageId, id)),
        ),
      );
    const matched = rows.find((row) => {
      const coordinates = slackCoordinatesSchema.safeParse(row.destination.coordinates);
      return (
        row.destination.connection.provider === "slack" &&
        row.destination.connection.connectionKey === inbox.connectionKey &&
        coordinates.success &&
        coordinates.data.installationId === inbox.connectionKey &&
        coordinates.data.channel === channelId &&
        row.resolution !== "dismissed"
      );
    });
    if (matched)
      return resolveOutboxRootByProviderMessage(
        tx,
        { accountId: inbox.accountId, provider: "slack", connectionKey: inbox.connectionKey },
        matched.marker ?? id,
      );
  }
  return inbox.parentRootMarker ? { unknown: true } : { unrelated: true };
};
