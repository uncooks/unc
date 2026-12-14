import { fixtureCredentialIs, fixtureCredentials } from "./fixture-authority";
import { z } from "zod";
import {
  getIntegrationProvider,
  getAuthorityKind,
  registerAuthorityKind,
  mintSendAuthorityProof,
  assertSendAuthorityProof,
  registerIntegrationProvider,
  registerAttachmentPreparer,
  type AttachmentPreparer,
  type ParentRootResolution,
} from "@/server/integrations/routing/registry";
import { registerFixtureProvider, fixtureOccurrence } from "./fixture-provider";

export { fixtureOccurrence };
let registered = false;
let prepare: AttachmentPreparer["prepare"] = () =>
  Promise.reject(new Error("Unconfigured fixture preparer"));
let parent: ParentRootResolution = { pending: true };
export function setFixtureAttachmentPreparer(value: AttachmentPreparer["prepare"]): void {
  prepare = value;
}
export function setFixtureParentResolution(value: ParentRootResolution): void {
  parent = value;
}
export function registerFixtureProviderExtensions(): void {
  registerFixtureProvider();
  if (registered) return;
  registered = true;
  const base = getIntegrationProvider("fixture").eventTypes;
  const fresh = base.fresh;
  const explicit = base.explicit;
  const chooser = base.chooser;
  if (!fresh || !explicit || !chooser) throw new Error("Missing fixture event types");
  registerIntegrationProvider({
    id: "fixture-extensions",
    isAddressedOccurrence: () => true,
    source: "webhook",
    channelKinds: getIntegrationProvider("fixture-channel").channelKinds,
    eventTypes: {
      attachments: { ...fresh, type: "attachments", filterSchema: z.json() },
      explicit: { ...explicit, type: "explicit" },
      chooser: { ...chooser, type: "chooser" },
      reply: { ...fresh, type: "reply", resolveParentRoot: () => Promise.resolve(parent) },
      parent: { ...fresh, type: "parent", resolveParentRoot: () => Promise.resolve(parent) },
    },
  });
  registerAttachmentPreparer("fixture-extensions", {
    policy: { maxBytes: 1024, allowedMimeTypes: ["text/plain"] },
    prepare: (descriptor) => prepare(descriptor),
  });
}

// Trigger-head fixture registration.
let triggerHeadRegistered = false;
let triggerHeadHooks: NonNullable<
  import("@/server/integrations/routing/registry").EventTypeSpec["prepareCodeTarget"]
> = {
  prepare: () => Promise.resolve({ refused: "fixture_head_unconfigured" }),
  revalidate: () => Promise.resolve({ refused: "fixture_head_unconfigured" }),
};
export function setFixtureTriggerHeadHooks(value: typeof triggerHeadHooks): void {
  triggerHeadHooks = value;
}
export function registerFixtureTriggerHeadProvider(): void {
  registerFixtureProvider();
  if (triggerHeadRegistered) return;
  const fresh = getIntegrationProvider("fixture").eventTypes.fresh;
  if (!fresh) throw new Error("Missing fixture fresh type");
  registerIntegrationProvider({
    id: "fixture-trigger-head",
    isAddressedOccurrence: () => true,
    source: "github",
    eventTypes: {
      head: {
        ...fresh,
        type: "head",
        label: "Pull request head",
        triggerChannelKinds: [],
        supportsWorkOnTriggerHead: true,
        prepareCodeTarget: {
          prepare: (db, input) => triggerHeadHooks.prepare(db, input),
          revalidate: (tx, input) => triggerHeadHooks.revalidate(tx, input),
        },
      },
    },
  });
  triggerHeadRegistered = true;
}

// Read-only decision preview and actor-bound permission evidence.
let decisionRegistered = false;
export function registerDecisionFixtureProvider(): void {
  registerFixtureProvider();
  if (decisionRegistered) return;
  decisionRegistered = true;
  const base = getIntegrationProvider("fixture");
  const declared = base.eventTypes.fresh;
  if (!declared) throw new Error("Missing fixture fresh event");
  const fresh = {
    ...declared,
    triggerChannelKinds: [{ provider: "fixture-decisions", kind: "thread" }],
  };
  registerIntegrationProvider({
    id: "fixture-decisions",
    isAddressedOccurrence: () => true,
    source: "webhook",
    channelKinds: getIntegrationProvider("fixture-channel").channelKinds,
    deriveTriggerChannel: (inbox) => {
      const channel = base.deriveTriggerChannel?.(inbox);
      return channel ? { ...channel, provider: "fixture-decisions" } : null;
    },
    permissionWitness: (_db, occurrence) =>
      Promise.resolve({ userId: occurrence.envelope.actor.uncUserId ?? "" }),
    revalidatePermission: (_tx, { inbox, userId, witness }) =>
      Promise.resolve(
        witness !== null &&
          typeof witness === "object" &&
          !Array.isArray(witness) &&
          witness.userId === userId &&
          inbox.actor.uncUserId === userId
          ? { ok: true }
          : { refused: "context_only" },
      ),
    eventTypes: {
      fresh: { ...fresh },
      reply: { ...fresh, type: "reply" },
      parent: {
        ...fresh,
        type: "parent",
        resolveParentRoot: (_tx, inbox) =>
          Promise.resolve(
            inbox.payload !== null &&
              typeof inbox.payload === "object" &&
              !Array.isArray(inbox.payload) &&
              typeof inbox.payload.resolvedRoot === "string"
              ? { resolved: inbox.payload.resolvedRoot }
              : { pending: true },
          ),
      },
    },
  });
}

// Content preparation and provider state-fact fixture seam.
type PreparationProvider = import("@/server/integrations/routing/registry").IntegrationProvider;
export const fixturePreparation = {
  enrich: undefined as PreparationProvider["enrichOccurrence"],
  apply: undefined as PreparationProvider["applyStateFact"],
  postCommit: undefined as PreparationProvider["runStateFactPostCommit"],
  witnessCalls: 0,
  senderCalls: 0,
  enrichCalls: 0,
  reset() {
    this.enrich = undefined;
    this.apply = undefined;
    this.postCommit = undefined;
    this.witnessCalls = 0;
    this.senderCalls = 0;
    this.enrichCalls = 0;
  },
};
let preparationRegistered = false;
export function registerFixturePreparationProvider(): void {
  registerFixtureProvider();
  if (preparationRegistered) return;
  preparationRegistered = true;
  const base = getIntegrationProvider("fixture");
  const fresh = base.eventTypes.chat;
  const edit = base.eventTypes.edit;
  const fact = base.eventTypes.fact;
  if (!fresh || !edit || !fact) throw new Error("Missing preparation fixture type");
  registerIntegrationProvider({
    id: "fixture-preparation",
    isAddressedOccurrence: () => true,
    source: "webhook",
    deriveTriggerChannel: (inbox) => base.deriveTriggerChannel?.(inbox) ?? null,
    eventTypes: {
      fresh: { ...fresh, type: "fresh" },
      edit,
      fact,
      state: { ...fresh, type: "state", eventClass: "provider_state_fact" },
    },
    enrichOccurrence(db, input) {
      fixturePreparation.enrichCalls++;
      return (
        fixturePreparation.enrich?.(db, input) ??
        Promise.resolve({
          envelope: input.inbox.envelope,
          payload: input.inbox.payload,
          ...(input.inbox.attachments ? { attachments: input.inbox.attachments } : {}),
        })
      );
    },
    permissionWitness() {
      fixturePreparation.witnessCalls++;
      return Promise.resolve(null);
    },
    resolveSender() {
      fixturePreparation.senderCalls++;
      return Promise.resolve(null);
    },
    runStateFactPostCommit(db, descriptors) {
      return fixturePreparation.postCommit?.(db, descriptors) ?? Promise.resolve();
    },
    applyStateFact(tx, input) {
      if (!fixturePreparation.apply) throw new Error("Unconfigured state fixture");
      return fixturePreparation.apply(tx, input);
    },
  });
}

// Provider-neutral identity hold fixture shared by PGlite and the PostgreSQL lane.
export const fixtureIdentity = {
  expiresAt: null as Date | null,
  userId: null as string | null,
  prompts: [] as string[],
};
let identityRegistered = false;
export function registerFixtureIdentityProvider(): void {
  registerFixtureProvider();
  if (identityRegistered) return;
  identityRegistered = true;
  const base = getIntegrationProvider("fixture");
  const fresh = base.eventTypes.chat;
  const edit = base.eventTypes.edit;
  const authority = getAuthorityKind("fixture_api_key");
  if (!fresh || !edit) throw new Error("Missing identity fixture events");
  registerAuthorityKind({
    ...authority,
    kind: "fixture_identity_send",
    acquireSendAuthority(tx, input) {
      if (input.subject !== "connection_user")
        return Promise.resolve({ refused: "destination_unauthorized" });
      return Promise.resolve(mintSendAuthorityProof(tx, input));
    },
  });
  const channels = getIntegrationProvider("fixture-channel").channelKinds;
  registerIntegrationProvider({
    id: "fixture-identity",
    isAddressedOccurrence: () => true,
    source: "webhook",
    supportsPendingIdentity: true,
    eventTypes: {
      fresh: {
        ...fresh,
        type: "fresh",
        label: "Fixture event",
        triggerChannelKinds: [{ provider: "fixture-identity", kind: "thread" }],
      },
      edit,
    },
    channelKinds: channels?.thread
      ? { thread: { ...channels.thread, replyEventTypes: ["fresh", "edit"] } }
      : undefined,
    deriveTriggerChannel: (inbox) =>
      inbox.conversationKey
        ? {
            provider: "fixture-identity",
            kind: "thread",
            destination: {
              connectionKey: inbox.connectionKey,
              conversation: inbox.conversationKey,
            },
            triggerOrigin: true,
            result: true,
          }
        : null,
    async resolveSender(tx, inbox) {
      const [key] = await tx
        .select()
        .from(fixtureCredentials)
        .where(fixtureCredentialIs(inbox.connectionKey));
      const userId = key?.name.startsWith("identity:mapped")
        ? (fixtureIdentity.userId ?? key.createdByUserId)
        : null;
      return userId ?? { pending_identity: true };
    },
    armIdentityPending: () => Promise.resolve({ expiresAt: fixtureIdentity.expiresAt }),
    connectionUser: {
      label: () => "Identity fixture",
      supportedOps: ["identity_prompt"],
      postable: false,
      rootRequired: () => false,
      sendAuthorityKind: "fixture_identity_send",
      sendFence: (input) => ({
        authorityKind: "fixture_identity_send",
        projectId: null,
        subject: "connection_user",
        lockOwner: input.outboxRow.destination.connection.connectionKey,
      }),
      recheckDestination: (tx, input, proof) => {
        assertSendAuthorityProof(tx, input, proof);
        return Promise.resolve({ ok: true });
      },
      handlers: {
        identity_prompt: {
          dispatch: (op) => {
            fixtureIdentity.prompts.push(op.identityHoldId ?? "");
            return Promise.resolve({ sent: true });
          },
        },
      },
    },
  });
}
