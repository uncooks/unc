import { sqlProfileFixture } from "./sql-profile/context";
import { createHash } from "node:crypto";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import type {
  ProviderBindingIdentity,
  ProviderDocumentResult,
  ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import {
  documentBindings,
  documentObservations,
  documentProposals,
  integrationEntities,
  taskAttachments,
} from "@/server/db/schema";
import {
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman, promoteDocumentAsHuman } from "@/server/engine/documents";
import type { AppDb } from "@/server/db/client";
import { buildMcpSession, type ScaffoldResult } from "./fixtures";
import type { SlackIntegrationFixture } from "./slack";

type CreatedDocument = Awaited<ReturnType<typeof createDocumentAsHuman>>;
type ProposalRow = typeof documentProposals.$inferSelect;

export interface ProviderProposalFixture {
  document: CreatedDocument;
  proposal: ProposalRow;
  bindingId: string;
  entityId: string;
  observationId: string;
  resultRef: string;
}

/**
 * A Canvas-bound task document with a current provider observation, plus an
 * update proposal from the task's coordinator. Accepting a Result that
 * includes it hands off to provider document application. `promote` moves the
 * document to the Library after the observation, so the proposal's base is the
 * promotion's copied revision while the observation names the original.
 */
export const seedProviderProposal = sqlProfileFixture(
  "seedProviderProposal",
  seedProviderProposalImpl,
);

async function seedProviderProposalImpl(
  db: AppDb,
  task: ScaffoldResult,
  owner: ScaffoldResult,
  integration: SlackIntegrationFixture,
  index: number,
  input: { title?: string; body?: string; kind?: string; promote?: boolean } = {},
): Promise<ProviderProposalFixture> {
  const document = await createDocumentAsHuman(
    db,
    { projectId: owner.projectId, userId: owner.userId },
    {
      placement: "task",
      taskId: owner.taskId,
      title: `Provider document ${String(index)}`,
      kind: "general",
      body: `## Base ${String(index)}\n\nOriginal ${String(index)}.`,
      rationale: "Seed a provider Result application document.",
    },
  );
  if (owner.projectId !== task.projectId || input.promote) {
    await db.insert(taskAttachments).values({
      kind: "document",
      independent: true,
      id: ulid(),
      accountId: task.accountId,
      sourceProjectId: owner.projectId,
      documentId: document.id,
      taskProjectId: task.projectId,
      taskId: task.taskId,
      role: "dependency",
      consumedRevisionId: document.revision.id,
      firstConsumedRevisionId: document.revision.id,
      agentAccess: "edit",
      grantedByUserId: task.userId,
    });
  }
  const entityId = ulid();
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: owner.accountId,
    providerScopeId: integration.providerScopeId,
    accountIntegrationId: integration.integration.id,
    entityKind: "document",
    externalId: `F_RESULT_APPLICATION_${String(index)}_${ulid()}`,
  });
  const bindingId = ulid();
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: owner.accountId,
    projectId: owner.projectId,
    documentId: document.id,
    accountIntegrationId: integration.integration.id,
    providerScopeId: integration.providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: integration.binding.id,
    creationProvenance: "provider Result application service test",
    projectBindingRevision: integration.binding.bindingRevision,
    lifecycleRevision: integration.integration.lifecycleRevision,
    createdByUserId: owner.userId,
  });
  const observationId = ulid();
  const blocks = splitMarkdownBlocks(document.body).map((markdown, blockIndex) => ({
    id: `S_${document.id}_${String(blockIndex + 1)}`,
    tag: markdown.startsWith("#") ? "h2" : "p",
    markdown,
  }));
  await db.insert(documentObservations).values({
    id: observationId,
    projectId: owner.projectId,
    number: 10_000 + index,
    bindingId,
    documentId: document.id,
    documentRevisionId: document.revision.id,
    providerRevisionToken: `provider-base-${document.id}`,
    providerContentHash: `provider-semantic-${document.id}`,
    providerMetadata: {
      exactFingerprint: `provider-base-${document.id}`,
      semanticFingerprint: `provider-semantic-${document.id}`,
      blocks,
      losses: [],
      unresolvedContainers: false,
    },
    cause: "fixture",
    observedAt: new Date("2026-09-17T00:00:00Z"),
    verifiedCurrentAt: new Date("2026-09-17T00:00:01Z"),
    availability: "available",
  });
  await db
    .update(documentBindings)
    .set({ currentObservationId: observationId })
    .where(eq(documentBindings.id, bindingId));
  let ref = document.resultRef;
  if (input.promote) {
    ({ resultRef: ref } = await promoteDocumentAsHuman(
      db,
      { projectId: owner.projectId, userId: owner.userId },
      { documentId: document.id, version: document.version, rationale: "Keep it in the Library." },
    ));
  }

  const session = buildMcpSession(task, "coordinator");
  const proposed = await updateDocumentProposal(
    db,
    session,
    {
      ref,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      rationale: `Apply provider proposal ${String(index)}.`,
    },
    documentProposalMutationCommand(session, "update_document", index),
  );
  const parsed = parseDocumentTaskRefSource(proposed.result_ref);
  if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
  const [proposal] = await db
    .select()
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.documentId, document.id),
        eq(documentProposals.number, parsed.proposal),
      ),
    );
  if (!proposal) throw new Error("proposal fixture missing");
  return { document, proposal, bindingId, entityId, observationId, resultRef: proposed.result_ref };
}

export interface MutableRemote {
  read(
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  ): Promise<ProviderDocumentResult>;
  mutate(
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
      mutation: JsonValue;
      idempotencyKey: string;
    }>,
  ): Promise<ProviderDocumentResult>;
  replaceBody(contains: string, replacement: string): void;
  readonly mutationCount: number;
}

/** An in-memory Canvas seeded from the proposal's base document; mutations apply to it. */
export function mutableRemote(proposal: ProviderProposalFixture): MutableRemote {
  let title = proposal.document.title;
  let blocks = splitMarkdownBlocks(proposal.document.body).map((markdown, index) => ({
    id: `S_${proposal.document.id}_${String(index + 1)}`,
    tag: markdown.startsWith("#") ? "h2" : "p",
    markdown,
  }));
  let changed = false;
  let sequence = 100;
  let mutations = 0;
  const fingerprint = () =>
    createHash("sha256").update(JSON.stringify({ title, blocks })).digest("hex");
  const read = (
    input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
  ): ProviderDocumentResult => ({
    scope: input.scope,
    entity: input.entity,
    providerActorExternalId: "U_PROVIDER_RESULT_TEST",
    providerRevisionToken: changed ? fingerprint() : `provider-base-${proposal.document.id}`,
    attribution: "untrusted_provider_data",
    data: {
      title,
      markdown: blocks.map((block) => block.markdown).join("\n\n"),
      exactFingerprint: changed ? fingerprint() : `provider-base-${proposal.document.id}`,
      semanticFingerprint: changed ? fingerprint() : `provider-semantic-${proposal.document.id}`,
      blocks,
      losses: [],
      unresolvedContainers: false,
    },
  });
  return {
    read: (input) => Promise.resolve(read(input)),
    mutate(input) {
      if (!isJsonObject(input.mutation)) throw new Error("invalid Canvas mutation fixture");
      const change = input.mutation.change;
      if (change === undefined || !isJsonObject(change))
        throw new Error("missing Canvas change fixture");
      mutations += 1;
      changed = true;
      if (change.operation === "rename") {
        const titleContent = change.title_content;
        if (
          titleContent === undefined ||
          !isJsonObject(titleContent) ||
          typeof titleContent.markdown !== "string"
        ) {
          throw new Error("invalid Canvas rename fixture");
        }
        title = titleContent.markdown.replace(/\\(.)/g, "$1");
      } else if (change.operation === "delete") {
        blocks = blocks.filter((block) => block.id !== change.section_id);
      } else {
        const documentContent = change.document_content;
        if (
          documentContent === undefined ||
          !isJsonObject(documentContent) ||
          typeof documentContent.markdown !== "string"
        ) {
          throw new Error("invalid Canvas body fixture");
        }
        const written = splitMarkdownBlocks(documentContent.markdown).map((markdown) => ({
          id: `S_NEW_${String(++sequence)}`,
          tag: markdown.startsWith("#") ? "h2" : "p",
          markdown,
        }));
        if (change.operation === "replace" && typeof change.section_id === "string") {
          const at = blocks.findIndex((block) => block.id === change.section_id);
          if (at < 0) throw new Error("Canvas target missing in fixture");
          const current = blocks[at];
          const [first, ...rest] = written;
          blocks.splice(
            at,
            1,
            ...(first && current ? [{ ...first, id: current.id }] : []),
            ...rest,
          );
        } else if (change.operation === "replace") {
          blocks = written;
        } else if (change.operation === "insert_at_start") {
          blocks.unshift(...written);
        } else if (
          (change.operation === "insert_before" || change.operation === "insert_after") &&
          typeof change.section_id === "string"
        ) {
          const at = blocks.findIndex((block) => block.id === change.section_id);
          if (at < 0) throw new Error("Canvas insertion target missing in fixture");
          blocks.splice(at + (change.operation === "insert_after" ? 1 : 0), 0, ...written);
        } else {
          blocks.push(...written);
        }
      }
      return Promise.resolve(read(input));
    },
    replaceBody(contains, replacement) {
      const block = blocks.find((candidate) => candidate.markdown.includes(contains));
      if (!block) throw new Error("Canvas body missing in fixture");
      block.markdown = replacement;
      changed = true;
    },
    get mutationCount() {
      return mutations;
    },
  };
}
