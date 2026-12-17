import { prepareCanvasHardDelete, settleCanvasHardDelete } from "./slack/canvas-hard-delete";
import { armSlackHumanDocumentMentions } from "./slack/canvas-ingress";
import type { IntegrationProvider, ResultItemRole, ResultItemType } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { JsonValue } from "@/lib/json-value";
import type { HardDeleteGuard } from "@/server/engine/hard-delete";
import { slackCanvasProviderAdapter } from "@/server/integrations/slack/canvas-provider-adapter";

export const providerCapabilities = [
  "installation",
  "project_binding",
  "conversation_destination",
  "entity_identity",
  "document_read",
  "document_reconcile",
  "document_mutate",
  "action_reconcile",
  "result_item_registration",
] as const;

export type ProviderCapability = (typeof providerCapabilities)[number];
export type ProviderResultRole = Extract<ResultItemRole, "primary" | "supporting">;

/** One complete provider call budget, including retries, sleeps, and response bodies. */
export interface ProviderAttemptOptions {
  signal?: AbortSignal;
  beforeAttempt?: () => Promise<void>;
  /** Initiate synchronously under authority; never await provider I/O inside its transaction. */
  dispatch?: <T>(
    send: () => Promise<T>,
    checkWrite?: (tx: Tx, deliveryId: string | null) => Promise<void>,
  ) => Promise<T>;
}

export interface ProviderResultItemRegistration {
  readonly registeredType: ResultItemType;
  readonly role: ProviderResultRole;
}

export interface ProviderConversationDestination {
  readonly refId: string;
  readonly coordinates: Readonly<Record<string, JsonValue>>;
}

export interface ProviderInstallationIdentity {
  readonly accountIntegrationId: string;
  readonly externalWorkspaceId: string | null;
}

export interface ProviderBindingIdentity {
  readonly provider: IntegrationProvider;
  readonly accountId: string;
  readonly accountIntegrationId: string;
  readonly projectId: string;
  readonly projectIntegrationId: string;
  readonly lifecycleRevision: number;
  readonly accessRevision: number;
  readonly bindingRevision: number;
}

export interface ProviderEntityIdentity {
  readonly integrationEntityId: string;
  readonly documentBindingId: string;
  readonly documentBindingRevision: number;
  readonly externalId: string;
}

export interface ProviderDocumentResult {
  readonly scope: ProviderBindingIdentity;
  readonly entity: ProviderEntityIdentity;
  readonly providerActorExternalId: string;
  readonly providerRevisionToken: string;
  readonly attribution: string;
  readonly data: JsonValue;
}

export type ProviderActionReconcileOutcome =
  | Readonly<{
      kind: "confirmed";
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      providerActorExternalId: string;
      providerIdentity: string;
      resultingProviderRevisionToken: string;
    }>
  | Readonly<{
      kind: "not_confirmed";
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      errorCode: string;
    }>;

export interface HumanDocumentMentionInput {
  hostTaskId: string;
  documents: readonly {
    documentId: string;
    documentProjectId: string;
    revisionId: string | null;
    attachmentChanged: boolean;
  }[];
}

export interface ProviderAdapter {
  hardDeleteGuard?: HardDeleteGuard;
  /** Successful original-message targets only; append demand without late locks or I/O. */
  armHumanDocumentMentions?(tx: Tx, input: HumanDocumentMentionInput): Promise<void>;
  readonly id: string;
  readonly installationProvider: IntegrationProvider;
  readonly capabilities: ReadonlySet<ProviderCapability>;
  readonly resultItems: ReadonlyMap<string, ProviderResultItemRegistration>;
  parseConversationRef?(
    ref: Readonly<{
      id: string;
      externalId: string;
      kind: string;
    }>,
    installation: ProviderInstallationIdentity,
  ): ProviderConversationDestination | null;
  readDocument?(
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
    attempt?: ProviderAttemptOptions,
  ): Promise<ProviderDocumentResult>;
  reconcileDocument?(
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      receipt: JsonValue;
    }>,
    attempt?: ProviderAttemptOptions,
  ): Promise<ProviderDocumentResult>;
  mutateDocument?(
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      mutation: JsonValue;
      idempotencyKey: string;
    }>,
    attempt?: ProviderAttemptOptions,
  ): Promise<ProviderDocumentResult>;
  reconcileAction?(
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      operation: string;
      idempotencyKey: string;
    }>,
  ): Promise<ProviderActionReconcileOutcome>;
}

export class ProviderRegistryError extends Error {
  constructor(readonly code: "unknown_provider" | "unsupported_capability" | "unknown_item") {
    super(code);
    this.name = "ProviderRegistryError";
  }
}

export class ProviderRegistry {
  readonly #adapters: ReadonlyMap<IntegrationProvider, ProviderAdapter>;

  constructor(adapters: readonly ProviderAdapter[]) {
    const byProvider = new Map<IntegrationProvider, ProviderAdapter>();
    for (const adapter of adapters) {
      if (byProvider.has(adapter.installationProvider)) {
        throw new Error(`duplicate provider adapter: ${adapter.installationProvider}`);
      }
      byProvider.set(adapter.installationProvider, adapter);
    }
    this.#adapters = byProvider;
  }

  adapter(provider: IntegrationProvider): ProviderAdapter {
    const adapter = this.#adapters.get(provider);
    if (!adapter) throw new ProviderRegistryError("unknown_provider");
    return adapter;
  }

  hardDeleteGuards(): HardDeleteGuard[] {
    return [...this.#adapters.values()].flatMap((adapter) =>
      adapter.hardDeleteGuard ? [adapter.hardDeleteGuard] : [],
    );
  }

  require(provider: IntegrationProvider, capability: ProviderCapability): ProviderAdapter {
    const adapter = this.adapter(provider);
    if (!adapter.capabilities.has(capability) || !adapterImplements(adapter, capability)) {
      throw new ProviderRegistryError("unsupported_capability");
    }
    return adapter;
  }

  resultItem(provider: IntegrationProvider, itemType: string): ProviderResultItemRegistration {
    const adapter = this.require(provider, "result_item_registration");
    const item = adapter.resultItems.get(itemType);
    if (!item) throw new ProviderRegistryError("unknown_item");
    return item;
  }
}

function adapterImplements(adapter: ProviderAdapter, capability: ProviderCapability): boolean {
  switch (capability) {
    case "conversation_destination":
      return typeof adapter.parseConversationRef === "function";
    case "document_read":
      return typeof adapter.readDocument === "function";
    case "document_reconcile":
      return typeof adapter.reconcileDocument === "function";
    case "document_mutate":
      return typeof adapter.mutateDocument === "function";
    case "action_reconcile":
      return typeof adapter.reconcileAction === "function";
    case "installation":
    case "project_binding":
    case "entity_identity":
    case "result_item_registration":
      return true;
  }
}

const slackCapabilities = new Set<ProviderCapability>([
  "installation",
  "project_binding",
  "conversation_destination",
  "entity_identity",
  "document_read",
  "document_reconcile",
  "document_mutate",
  "result_item_registration",
]);

const slackItems = new Map<string, ProviderResultItemRegistration>([
  ["provider_observation", { registeredType: "provider_observation", role: "primary" }],
  ["action_receipt", { registeredType: "action_receipt", role: "supporting" }],
]);

export const slackProviderAdapter: ProviderAdapter = {
  hardDeleteGuard: {
    async prepare(tx, scope) {
      await prepareCanvasHardDelete(tx, scope);
    },
    async settle(tx, scope) {
      return settleCanvasHardDelete(tx, scope);
    },
  },
  async armHumanDocumentMentions(tx, input) {
    await armSlackHumanDocumentMentions(tx, input);
  },
  id: "slack",
  installationProvider: "slack",
  capabilities: slackCapabilities,
  resultItems: slackItems,
  readDocument: (input, attempt) =>
    slackCanvasProviderAdapter.readDocument(input.scope, input.entity, attempt),
  reconcileDocument: slackCanvasProviderAdapter.reconcileDocument,
  mutateDocument: slackCanvasProviderAdapter.mutateDocument,
  parseConversationRef(ref, installation) {
    const parts = ref.externalId.split(":");
    if (parts.length !== 4 || parts[0] !== "slack") return null;
    const [, teamId, channel, thread] = parts;
    if (!teamId || !channel || !thread) return null;
    if (teamId !== installation.externalWorkspaceId) return null;
    return {
      refId: ref.id,
      coordinates: {
        teamId,
        channel,
        thread,
        conversationKind: ref.kind,
      },
    };
  },
};

export const mcpProviderAdapter: ProviderAdapter = {
  id: "mcp",
  installationProvider: "mcp",
  capabilities: new Set<ProviderCapability>(["installation"]),
  resultItems: new Map(),
};

export const providerRegistry = new ProviderRegistry([slackProviderAdapter, mcpProviderAdapter]);

export function issueProviderResultRef(
  input: Readonly<{
    provider: IntegrationProvider;
    accountIntegrationId: string;
    itemType: string;
    sourceId: string;
  }>,
  registry: ProviderRegistry = providerRegistry,
): Readonly<{
  ref: string;
  registeredType: ResultItemType;
  role: ProviderResultRole;
}> {
  const item = registry.resultItem(input.provider, input.itemType);
  const payload = Buffer.from(
    JSON.stringify([input.provider, input.accountIntegrationId, input.itemType, input.sourceId]),
    "utf8",
  ).toString("base64url");
  return { ref: `result_ref_${payload}`, ...item };
}
