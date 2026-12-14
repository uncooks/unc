import { readWakeBotPrincipal } from "./wake-bots";
import { narrowSenderResolution } from "./registry";
import type { AppDb } from "@/server/db/client";
import type { RoutingRevision } from "./materialize";
import {
  getIntegrationProvider,
  type AuthorityRefusal,
  type InboxOccurrence,
  type PreparedTriggerHead,
} from "./registry";

export interface RoutingCodeTargetPreparation {
  revisionId: string;
  effectiveUserId: string | null;
  result: PreparedTriggerHead | AuthorityRefusal | { error: Error };
}

/** Retain candidate failures until the locked holder probe chooses the create path. */
export async function prepareRoutingCodeTarget(
  db: AppDb,
  inbox: InboxOccurrence,
  revision: RoutingRevision,
): Promise<RoutingCodeTargetPreparation> {
  const preparation: RoutingCodeTargetPreparation = {
    revisionId: revision.id,
    effectiveUserId: null,
    result: { refused: "unsupported_work_on" },
  };
  const provider = getIntegrationProvider(inbox.provider);
  const type = provider.eventTypes[inbox.eventType];
  if (!type?.supportsWorkOnTriggerHead || !type.prepareCodeTarget) return preparation;
  try {
    const effectiveUserId =
      inbox.actor.isBot && !inbox.actor.machine
        ? (
            await db.transaction((tx) =>
              readWakeBotPrincipal(tx, revision.projectId, inbox, revision.runAsUserId ?? ""),
            )
          )?.sponsorUserId
        : inbox.actor.machine
          ? revision.runAsUserId
          : (inbox.actor.uncUserId ??
            (await db.transaction((tx) =>
              Promise.resolve(provider.resolveSender?.(tx, inbox)).then(narrowSenderResolution),
            )));
    preparation.effectiveUserId = effectiveUserId ?? null;
    preparation.result = effectiveUserId
      ? await type.prepareCodeTarget.prepare(db, { inbox, revision, effectiveUserId })
      : { refused: "principal_ineligible" };
  } catch (error) {
    preparation.result = {
      error: error instanceof Error ? error : new Error("code_target_preparation_failed"),
    };
  }
  return preparation;
}
