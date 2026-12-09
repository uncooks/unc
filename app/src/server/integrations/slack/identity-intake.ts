import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { projectLoops } from "@/server/db/schema";
import type { EventTypeSpec } from "../routing/registry";
import { admitAndProcessNow } from "../routing/admission";
import { loadSlackAccountIntegration } from "./provider-storage";
import type { SlackAccountIntegrationRow, AccountIntegrationRow } from "./client";
import { actorId } from "./interactivity-payload";
import { isBotActor } from "./identity-link-press";

export const slackIdentityEventsLoop: NonNullable<EventTypeSpec["identityEventsLoop"]> = async (
  tx,
  occurrence,
) => {
  const installation = await loadSlackAccountIntegration(tx, occurrence.connectionKey);
  if (!installation?.defaultProjectId || installation.accountId !== occurrence.accountId)
    return null;
  const [loop] = await tx
    .select({ id: projectLoops.id })
    .from(projectLoops)
    .where(
      and(
        eq(projectLoops.projectId, installation.defaultProjectId),
        eq(projectLoops.systemKey, `slack:${installation.id}:dm`),
        isNull(projectLoops.deletedAt),
      ),
    );
  return loop?.id ?? null;
};
/** Authenticated onboarding intent, with no message subject, task target or routing keys. */
export async function requestSlackIdentityLink(
  db: AppDb,
  integration: SlackAccountIntegrationRow | AccountIntegrationRow,
  payload: JsonObject,
  origin: "home" | "link" | "result",
) {
  const sender = actorId(payload);
  if (!sender || isBotActor(payload, sender, integration)) return null;
  const action =
    Array.isArray(payload.actions) && payload.actions[0] && isJsonObject(payload.actions[0])
      ? payload.actions[0]
      : null;
  const view = payload.view && isJsonObject(payload.view) ? payload.view : null;
  const occurrenceId = `identity:${createHash("sha256")
    .update(
      JSON.stringify([
        sender,
        origin,
        payload.trigger_id ?? null,
        action?.action_ts ?? null,
        view?.id ?? null,
        action?.action_id ?? null,
      ]),
    )
    .digest("hex")}`;
  const receivedAt = new Date();
  const safePayload = { intent: "identity_link", origin, authenticatedActorProviderUserId: sender };
  return admitAndProcessNow(
    {
      accountId: integration.accountId,
      provider: "slack",
      connectionKey: integration.id,
      occurrenceId,
      payloadHash: createHash("sha256").update(JSON.stringify(safePayload)).digest("hex"),
      eventClass: "state_fact",
      receivedAt,
      conversationKey: `identity:${sender}`,
      reopenAuthority: false,
      routingKeys: [],
      authorityEvidence: {
        lifecycleRevision: integration.lifecycleRevision,
        accessRevision: integration.accessRevision,
      },
      payload: safePayload,
      envelope: {
        provider: "slack",
        type: "slack.identity_link",
        actor: { providerUserId: sender, isBot: false, machine: false },
        subject: {},
        receivedAt: receivedAt.toISOString(),
      },
    },
    db,
  );
}
export function slackIdentityFeedback(
  result: Awaited<ReturnType<typeof requestSlackIdentityLink>>,
): string {
  return result?.reason === "identity_linked"
    ? "Your Slack account is already linked to unc. Open the conversation or Result again."
    : result?.decision === "awaiting_identity"
      ? "Check your private messages from unc for an account link or admin-help instructions. No task action has been taken."
      : "This account could not be linked right now. Ask an unc admin for help. No task action has been taken.";
}
