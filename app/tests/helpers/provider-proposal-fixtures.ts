import { sqlProfileFixture } from "./sql-profile/context";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import {
  documentBindings,
  documentObservations,
  documentProposals,
  integrationEntities,
  taskDocumentAttachments,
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
    await db.insert(taskDocumentAttachments).values({
      id: ulid(),
      accountId: task.accountId,
      documentProjectId: owner.projectId,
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
