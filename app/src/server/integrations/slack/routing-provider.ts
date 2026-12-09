import { registerCanvasNotices } from "./canvas-notices";
import { onSlackCanvasChannelLifecycle } from "./canvas-lifecycle";
import { registerSlackCanvasPublication } from "./canvas-publication";
import { registerCanvasImportNotices } from "./canvas-import-notices";
import { contributeSlackHumanDocumentIngress } from "./canvas-ingress";
import { AsyncLocalStorage } from "node:async_hooks";
import { slackIdentityEventsLoop } from "./identity-intake";
import { slackDmDecisionPolicy, registerSlackDmChooserCapabilities } from "./dm-chooser";
import { slackDmTitlePolicy, materializeSlackDm } from "./dm-title-policy";
import { registerSlackHandoffRenderers } from "./handoff-cards";
import { registerHandoffDetails } from "./handoff-details";
import { registerSlackUnfurlConvergence } from "./unfurl-outbox";
import { createSlackStateFactPreparer } from "./unfurl";
import { pruneSlackUnfurlProjections } from "./provider-storage";
import { resolveSlackInputRecipient } from "./input-recipient";
import { createSlackChannelReads } from "./channel-read";
import { registerSlackChannelOfferCapabilities } from "./channel-offer-capabilities";
import { registerSlackAppHome } from "./app-home";
import { registerResultDisclosureCapabilities } from "./result-card-disclosure";
import { isJsonObject } from "@/lib/json-value";
import { registerResultCardPublicationCapabilities } from "./result-card-publication";
import { registerResultCardCapabilities } from "./result-card-capabilities";
import { registerResultCardEntityDetails } from "./result-card-entity-details";
import {
  getAttachmentPreparer,
  listIntegrationProviders,
  registerAttachmentPreparer,
  registerAuthorityKind,
  registerIntegrationProvider,
  registerMaterializationHook,
  type IntegrationProvider,
} from "../routing/registry";
import { defaultAccountSlackClientFactory, type AccountSlackClientFactory } from "./client";
import { createSlackChannelKinds } from "./channel-kinds";
import { createSlackDestinationLister } from "./destinations";
import { createSlackOccurrenceEnricher } from "./enrich";
import { createSlackEntityNameFollowUp } from "./channel-names";
import { createSlackOutbound, SLACK_OUTBOX_ERROR_CODES } from "./outbox-handlers";
import { resolveSlackParentRoot } from "./parent-root";
import { armIdentityPending } from "./claim";
import { createSlackAttachmentPreparer } from "./routing-attachments";
import {
  recheckSlackSendDestination,
  slackInstallationAuthority,
  slackSendFence,
  slackStateAuthority,
} from "./routing-authority";
import { createSlackEventTypes, deriveSlackTriggerChannel, SLACK_AUTHORITY } from "./routing-types";
import {
  createSlackPermissionWitness,
  revalidateSlackPermission,
  resolveSlackSender,
} from "./sender";
import { applyStateFact } from "./state-facts";
import { SLACK_SEED_CATALOG_VERSION, listSeedTargets, seedLoops } from "./loop-seeds";

const requestClientFactory = new AsyncLocalStorage<AccountSlackClientFactory>();
let selectedClientFactory = defaultAccountSlackClientFactory;
/** Shared forwarding boundary keeps boot-time hooks injectable at call time. */
export const slackRoutingClientFactory: AccountSlackClientFactory = (installation, outbox) =>
  (requestClientFactory.getStore() ?? selectedClientFactory)(installation, outbox);
/** Preserve request-scoped adapter injection across registered core hooks. */
export function withSlackRoutingClientFactory<T>(
  factory: AccountSlackClientFactory,
  work: () => Promise<T>,
): Promise<T> {
  return factory === slackRoutingClientFactory ? work() : requestClientFactory.run(factory, work);
}
export function setSlackRoutingClientFactory(
  factory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): void {
  selectedClientFactory = factory;
}
export function createSlackRoutingProvider(
  clientFactory: AccountSlackClientFactory = slackRoutingClientFactory,
): IntegrationProvider {
  const outbound = createSlackOutbound(clientFactory);
  const eventTypes = createSlackEventTypes(resolveSlackParentRoot);
  const dmType = eventTypes["slack.dm_message"];
  if (!dmType) throw new Error("slack_dm_catalog_missing");
  dmType.decisionGroup = slackDmDecisionPolicy;
  dmType.taskTitle = slackDmTitlePolicy;
  const identityType = eventTypes["slack.identity_link"];
  if (!identityType) throw new Error("slack_identity_catalog_missing");
  identityType.routing = "identity_only";
  identityType.identityEventsLoop = slackIdentityEventsLoop;
  return {
    id: "slack",
    isAddressedOccurrence(inbox, purpose) {
      // Authenticated onboarding controls explicitly request identity help without task input.
      if (inbox.actor.machine) return false;
      return (
        (["slack.mention", "slack.dm_message", "slack.identity_link"].includes(inbox.eventType) ||
          (inbox.eventType === "slack.thread_reply" &&
            (purpose === "channel_attachment" || inbox.envelope.command?.addressed === true))) &&
        typeof inbox.actor.providerUserId === "string" &&
        inbox.actor.providerUserId !== ""
      );
    },
    label: "Slack",
    source: "slack",
    eventTypes,
    channelKinds: createSlackChannelKinds(
      { ...outbound, errorCodes: SLACK_OUTBOX_ERROR_CODES },
      createSlackChannelReads(clientFactory),
    ),
    listDestinations: createSlackDestinationLister(clientFactory),
    supportsPendingIdentity: true,
    pruneOutboundProjections: pruneSlackUnfurlProjections,

    connectionUser: {
      externalAdmission: outbound.externalAdmission,
      supportedOps: ["identity_prompt", "user_notice"],
      postable: false,
      errorCodes: SLACK_OUTBOX_ERROR_CODES,
      handlers: {
        identity_prompt: outbound.identityPromptHandler,
        user_notice: outbound.identityPromptHandler,
      },
      rootRequired: () => false,
      sendAuthorityKind: SLACK_AUTHORITY,
      sendFence: slackSendFence,
      recheckDestination: recheckSlackSendDestination,
      label: () => "Slack user notice",
    },
    taskUser: {
      externalAdmission: outbound.externalAdmission,
      supportedOps: ["open_private_channel"],
      postable: false,
      errorCodes: SLACK_OUTBOX_ERROR_CODES,
      handlers: outbound.handlers,
      reconcile: outbound.reconcile,
      rootRequired: () => false,
      sendAuthorityKind: SLACK_AUTHORITY,
      sendFence: slackSendFence,
      recheckDestination: recheckSlackSendDestination,
      label: () => "Open private Slack thread",
    },
    resolveSender: resolveSlackSender,
    contributeHumanDocumentIngress: contributeSlackHumanDocumentIngress,
    onTaskChannelLifecycle: onSlackCanvasChannelLifecycle,
    resolveInputRecipient: resolveSlackInputRecipient,
    permissionWitness: createSlackPermissionWitness(clientFactory),
    revalidatePermission: revalidateSlackPermission,
    deriveTriggerChannel: deriveSlackTriggerChannel,
    statusTarget(inbox) {
      if (!isJsonObject(inbox.payload) || typeof inbox.payload.ts !== "string") return null;
      return { messageId: inbox.payload.ts, addressed: inbox.envelope.command?.addressed === true };
    },
    armIdentityPending,
    passiveContextOriginalEventType(inbox) {
      return isJsonObject(inbox.payload) &&
        inbox.payload.passiveContextOriginalEventType === "slack.thread_reply"
        ? "slack.thread_reply"
        : null;
    },
    initialTaskContext(inbox) {
      return isJsonObject(inbox.payload) && typeof inbox.payload.threadContext === "string"
        ? inbox.payload.threadContext
        : null;
    },
    enrichOccurrence: createSlackOccurrenceEnricher(clientFactory),
    afterRouted: createSlackEntityNameFollowUp(clientFactory),
    prepareStateFact: createSlackStateFactPreparer(clientFactory),
    applyStateFact,
    seedLoops,
    seedCatalogVersion: SLACK_SEED_CATALOG_VERSION,
    listSeedTargets,
  };
}
/** The core boot callsite invokes this idempotent, I/O-free adapter composition. */
export function registerSlackRoutingProvider(clientFactory?: AccountSlackClientFactory): void {
  if (clientFactory) setSlackRoutingClientFactory(clientFactory);
  registerSlackDmChooserCapabilities();
  registerSlackHandoffRenderers();
  registerHandoffDetails();
  registerResultCardCapabilities();
  registerCanvasImportNotices();
  registerCanvasNotices();
  registerSlackChannelOfferCapabilities();
  registerSlackAppHome();
  registerSlackUnfurlConvergence();
  registerResultDisclosureCapabilities();
  registerSlackCanvasPublication();
  registerResultCardPublicationCapabilities();
  registerResultCardEntityDetails();
  if (listIntegrationProviders().some((provider) => provider.id === "slack")) return;
  registerAuthorityKind(slackInstallationAuthority);
  registerAuthorityKind(slackStateAuthority);
  registerIntegrationProvider(createSlackRoutingProvider());
  registerMaterializationHook("slack_dm", materializeSlackDm);
  if (!getAttachmentPreparer("slack"))
    registerAttachmentPreparer(
      "slack",
      createSlackAttachmentPreparer(undefined, slackRoutingClientFactory),
    );
}
