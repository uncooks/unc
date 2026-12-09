import { isJsonObject, type JsonValue } from "@/lib/json-value";
import type {
  ProviderBindingIdentity,
  ProviderDocumentResult,
  ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import {
  asSlackAccountIntegration,
  createEnvGatedSlackClient,
  defaultAccountSlackClientFactory,
  type SlackCanvasChange,
  type SlackClient,
  type SlackAttemptOptions,
} from "./client";
import { parseCanvasObservation, type CanvasObservationEnvelope } from "./canvas-round-trip";
import { resolveContainerSections } from "./canvas-mirror";
import { getDb } from "@/server/db/client";
import { loadSlackAccountIntegration } from "./provider-storage";

async function clientForScope(
  scope: ProviderBindingIdentity,
  attempt?: SlackAttemptOptions,
): Promise<{
  client: SlackClient;
  botUserId: string;
}> {
  if (!attempt?.dispatch || !attempt.signal) throw new Error("provider_dispatch_lease_required");
  // Credential loading is read-only. The exact journal gate owns the complete
  // Canvas/account/provider prefix and rechecks normal authority at physical send.
  const integration = await loadSlackAccountIntegration(getDb(), scope.accountIntegrationId);
  if (!integration || integration.accountId !== scope.accountId)
    throw new Error("provider_context_stale");
  const accountIntegration = asSlackAccountIntegration(integration);
  return {
    client:
      process.env.UNC_SLACK_FAKE === "1"
        ? createEnvGatedSlackClient(accountIntegration, scope.projectIntegrationId)
        : defaultAccountSlackClientFactory(accountIntegration),
    botUserId: integration.botUserId,
  };
}

function observationData(observation: CanvasObservationEnvelope): JsonValue {
  return {
    title: observation.title,
    markdown: observation.markdown,
    exactFingerprint: observation.exactFingerprint,
    semanticFingerprint: observation.semanticFingerprint,
    blocks: observation.blocks.map((block) => ({ ...block })),
    losses: observation.losses.map((loss) => ({ ...loss })),
    unresolvedContainers: observation.unresolvedContainers,
  };
}

export async function readSlackCanvasWithClient(
  client: SlackClient,
  botUserId: string,
  scope: ProviderBindingIdentity,
  entity: ProviderEntityIdentity,
  attempt?: SlackAttemptOptions,
): Promise<ProviderDocumentResult> {
  const downloaded = await client.canvasesDownloadHtml({ canvas_id: entity.externalId }, attempt);
  const containers = await resolveContainerSections(
    client,
    entity.externalId,
    downloaded.html,
    attempt,
  );
  const observation = parseCanvasObservation(downloaded.html, downloaded.title, { containers });
  return {
    scope,
    entity,
    providerActorExternalId: botUserId,
    providerRevisionToken: observation.exactFingerprint,
    attribution: "untrusted_provider_data",
    data: observationData(observation),
  };
}

export async function readSlackCanvasDownloadWithClient(
  client: SlackClient,
  botUserId: string,
  scope: ProviderBindingIdentity,
  entity: ProviderEntityIdentity,
  attempt?: SlackAttemptOptions,
): Promise<ProviderDocumentResult> {
  const downloaded = await client.canvasesDownloadHtml({ canvas_id: entity.externalId }, attempt);
  const observation = parseCanvasObservation(downloaded.html, downloaded.title);
  return {
    scope,
    entity,
    providerActorExternalId: botUserId,
    providerRevisionToken: observation.exactFingerprint,
    attribution: "untrusted_provider_data",
    data: observationData(observation),
  };
}

async function readCanvas(
  scope: ProviderBindingIdentity,
  entity: ProviderEntityIdentity,
  attempt?: SlackAttemptOptions,
): Promise<ProviderDocumentResult> {
  const { client, botUserId } = await clientForScope(scope, attempt);
  return readSlackCanvasWithClient(client, botUserId, scope, entity, attempt);
}

export function slackCanvasMutationChange(mutation: JsonValue): SlackCanvasChange {
  if (!isJsonObject(mutation)) {
    throw new Error("invalid_canvas_mutation");
  }
  const requestedChange = mutation.change;
  if (requestedChange === undefined || !isJsonObject(requestedChange)) {
    throw new Error("invalid_canvas_mutation");
  }
  const change = requestedChange;
  const operation = change.operation;
  if (
    operation !== "delete" &&
    operation !== "insert_at_start" &&
    operation !== "insert_at_end" &&
    operation !== "insert_before" &&
    operation !== "insert_after" &&
    operation !== "replace" &&
    operation !== "rename"
  ) {
    throw new Error("invalid_canvas_mutation");
  }
  if (operation === "delete") {
    if (typeof change.section_id !== "string") throw new Error("invalid_canvas_mutation");
    return { operation, section_id: change.section_id };
  }
  if (operation === "rename") {
    const titleContent = change.title_content;
    if (
      titleContent === undefined ||
      !isJsonObject(titleContent) ||
      typeof titleContent.markdown !== "string"
    ) {
      throw new Error("invalid_canvas_mutation");
    }
    return {
      operation,
      title_content: { type: "markdown", markdown: titleContent.markdown },
    };
  }
  const requestedDocumentContent = change.document_content;
  if (
    requestedDocumentContent === undefined ||
    !isJsonObject(requestedDocumentContent) ||
    typeof requestedDocumentContent.markdown !== "string"
  ) {
    throw new Error("invalid_canvas_mutation");
  }
  const documentContent = {
    type: "markdown" as const,
    markdown: requestedDocumentContent.markdown,
  };
  if (operation === "replace") {
    return {
      operation,
      ...(typeof change.section_id === "string" ? { section_id: change.section_id } : {}),
      document_content: documentContent,
    };
  }
  if (operation === "insert_before" || operation === "insert_after") {
    if (typeof change.section_id !== "string") throw new Error("invalid_canvas_mutation");
    return { operation, section_id: change.section_id, document_content: documentContent };
  }
  return { operation, document_content: documentContent };
}

export const slackCanvasProviderAdapter = {
  readDocument: readCanvas,
  reconcileDocument: async (
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      receipt: JsonValue;
    }>,
    attempt?: SlackAttemptOptions,
  ): Promise<ProviderDocumentResult> => readCanvas(input.scope, input.entity, attempt),
  mutateDocument: async (
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      mutation: JsonValue;
      idempotencyKey: string;
    }>,
    attempt?: SlackAttemptOptions,
  ): Promise<ProviderDocumentResult> => {
    const { client } = await clientForScope(input.scope, attempt);
    await client.canvasesEdit(
      {
        canvas_id: input.entity.externalId,
        changes: [slackCanvasMutationChange(input.mutation)],
        maxRetries: 0,
      },
      attempt,
    );
    return readCanvas(input.scope, input.entity, attempt);
  },
};
