import { createForgeChannelRead } from "./channel-read";
import { forgeMutationStaging } from "./mutation-staging";
import { resolveForgeInputRecipient } from "./input-recipient";
import { createForgeRoutingRuntimeClient } from "./runtime-client";
import { remoteRoutingEvidence, checkFrozenForgeDestination } from "./remote-routing";
import { createForgeOutbound } from "./outbox-handlers";
import { createForgeChannelKinds } from "./channel-kinds";
import { createForgePrivateAccess } from "./private-access";
import {
  registerAuthorityKind,
  registerIntegrationProvider,
  listIntegrationProviders,
  type IntegrationProvider,
  type ChannelOutboundSpec,
  type ChannelKindSpec,
} from "../routing/registry";
import { createForgeRepositoryAuthority } from "./authority";
import { forgePayloadSchema, type ForgeProvider } from "./contracts";
import type { ForgeRoutingClientFactory } from "./client";
import { createForgeEventTypes, deriveForgeTriggerChannel } from "./routing-types";
import { createForgeOccurrenceEnricher } from "./enrich";
import {
  resolveForgeSender,
  createForgePermissionWitness,
  revalidateForgePermission,
  armForgeIdentityPending,
  inboxForgeRoutingAuthority,
} from "./sender";
import { forgeSenderLinkingAvailable } from "./sender-linking";
import { FORGE_SEED_CATALOG_VERSION, createForgeSeedLoops } from "./loop-seeds";

export interface ForgeRoutingComposition {
  clientFactory: ForgeRoutingClientFactory;
  channelKinds: Record<string, ChannelKindSpec>;
  identityPrompt: ChannelOutboundSpec;
}
/** I/O-free composition; registration and ingress cutover are separate boot-time decisions. */
export function createForgeRoutingProvider(
  provider: ForgeProvider,
  deps: ForgeRoutingComposition = defaultForgeRoutingComposition(provider),
): IntegrationProvider {
  const eventTypes = createForgeEventTypes(provider, deps.clientFactory);
  return {
    id: provider,
    source: provider,
    label: provider === "github" ? "GitHub" : "GitLab",
    resolveInputRecipient: resolveForgeInputRecipient,
    isAddressedOccurrence(inbox) {
      if (inbox.actor.machine) return false;
      return (
        Boolean(inbox.envelope.command) ||
        (inbox.eventType === `${provider}.issue.updated` &&
          (inbox.envelope.subject.action === "labeled" ||
            inbox.envelope.subject.action === "open") &&
          inbox.envelope.subject.label === "unc")
      );
    },
    eventTypes,
    channelKinds: deps.channelKinds,
    connectionUser: deps.identityPrompt,
    mutationStaging: forgeMutationStaging,
    passiveContextOriginalEventType(inbox) {
      if (inbox.eventClass !== "input_mutation") return null;
      const payload = forgePayloadSchema.safeParse(inbox.payload);
      if (!payload.success || payload.data.kind !== "comment") return null;
      return `${provider}.${payload.data.source === "review" ? "review.submitted" : "comment.created"}`;
    },
    async senderLinkingUnavailable(db, inbox) {
      const authority = inboxForgeRoutingAuthority(inbox);
      return (
        authority !== null &&
        !(await forgeSenderLinkingAvailable(db, {
          accountId: authority.accountId,
          provider: authority.provider,
          host: authority.repository.host,
        }))
      );
    },
    async routingAvailability(tx, { inbox }) {
      const remote = remoteRoutingEvidence(inbox);
      if (remote) {
        const owner = remote.routing.owner;
        if (remote.routing.ownerRefusal) return null;
        for (const destination of remote.routing.destinations) {
          const projectId = destination.anchor.projectId;
          if (owner && owner.projectId !== projectId) continue;
          if (!("refused" in (await checkFrozenForgeDestination(tx, remote, { projectId }))))
            return null;
        }
        return "forge_automation_not_configured";
      }
      return "forge_automation_not_configured";
    },
    supportsPendingIdentity: true,
    resolveSender: resolveForgeSender,
    permissionWitness: createForgePermissionWitness(deps.clientFactory),
    revalidatePermission: revalidateForgePermission,
    armIdentityPending: armForgeIdentityPending,
    deriveTriggerChannel: deriveForgeTriggerChannel,
    enrichOccurrence: createForgeOccurrenceEnricher(deps.clientFactory),
    validatePreparedOccurrence(inbox) {
      const payload = forgePayloadSchema.safeParse(inbox.payload);
      if (!payload.success) return { refused: "invalid_forge_payload" };
      return "routingRefusal" in payload.data && payload.data.routingRefusal
        ? { refused: payload.data.routingRefusal }
        : { ok: true };
    },
    seedCatalogVersion: FORGE_SEED_CATALOG_VERSION,
    seedLoops: createForgeSeedLoops(provider),
  };
}
export function registerForgeRoutingProvider(
  provider: ForgeProvider,
  deps: ForgeRoutingComposition = defaultForgeRoutingComposition(provider),
): void {
  if (listIntegrationProviders().some((entry) => entry.id === provider)) return;
  registerAuthorityKind(createForgeRepositoryAuthority(provider));
  registerIntegrationProvider(createForgeRoutingProvider(provider, deps));
}
/** A forwarding async boundary adapts the pinned synchronous runtime factory for inbound hooks. */
export const defaultForgeRoutingClientFactory: ForgeRoutingClientFactory = (db, frozen, options) =>
  createForgeRoutingRuntimeClient(db, frozen, options);

export function defaultForgeRoutingComposition(provider: ForgeProvider): ForgeRoutingComposition {
  const { outbound, identityPrompt } = createForgeOutbound(provider);
  return {
    clientFactory: defaultForgeRoutingClientFactory,
    channelKinds: createForgeChannelKinds(
      provider,
      outbound,
      createForgePrivateAccess(defaultForgeRoutingClientFactory),
      createForgeChannelRead(),
    ),
    identityPrompt,
  };
}
