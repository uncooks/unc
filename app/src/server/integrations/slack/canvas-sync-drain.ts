import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { recheckSlackCanvasPublicationSources } from "./canvas-publication-sources";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { isDeepStrictEqual } from "node:util";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockRoutingAuthorityFences } from "@/server/integrations/routing/access-fence";
import {
  slackCanvasAuthorityFences,
  SlackCanvasAuthorityError,
  recheckSlackCanvasChannelAuthority,
} from "./canvas-authority";
import {
  recheckSlackCanvasPublicationSnapshot,
  slackCanvasPublicationAuthorities,
  slackCanvasPublicationAuthorityFences,
  SlackCanvasPublicationError,
} from "./canvas-publication";
import {
  readCanvasPublicationDemand,
  canvasPublicationDemandAuthorityCurrent,
  type CanvasPublicationDemand,
} from "./canvas-publication-demand";
import { CanvasDocumentOwnerChangedError } from "./canvas-document-lock";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { flushDocumentSyncDrains } from "./due-work/arm";
import { CanvasLeaseLostError } from "./due-work/canvas-lease";
import type { AppDb } from "@/server/db/client";
import { bumpPublishedResultCardsForDocument } from "@/server/db/result-card-bumps";
import {
  canvasSyncRequests,
  documentSyncDrains,
  documentBindings,
  documents,
  projects,
  slackCanvasBindingState,
  taskAttachments,
  slackCanvasPublicationDocuments,
  tasks,
  taskChannels,
  type CanvasSyncRequestReason,
} from "@/server/db/schema";
import {
  markBindingWork,
  syncDesiredDocumentRevision,
  wakeBindingWork,
} from "@/server/integrations/provider-sync-storage";
import type { Tx } from "@/server/task-state/tx";
import {
  provisionCanvasBinding,
  resolveCanvasBindingHost,
  type CanvasBindingSource,
  type CanvasBindingHost,
} from "./canvas-binding-state";
import { lockCanvasTasksInTransaction } from "./canvas-lock";

/**
 * Create the document's owned binding for a creation request, if it has none.
 * Called only from the drain, under the Canvas locks of the document's owner
 * and the host, followed by the complete prepared provider/member/task/channel
 * prefix. A plain host owns/sources the document or holds an active attachment.
 * A publication instead carries its exact consumed confirmation/applied proof.
 * The document is kind `canvas` unless a mention or publication asked.
 * The prepared source supplies the exact installation. Returns the binding id, or NULL when
 * nothing qualifies or an imported binding backs the document.
 *
 * With no binding yet there is no binding lock to take first, so creation
 * locks the document FOR UPDATE before it reads eligibility. Attachment and
 * kind writers hold that row, so their committed state decides. A binding
 * that appeared before the lock would now lock after the document, so the
 * drain restarts with `CanvasBindingAppearedError` instead.
 */
/** A binding was created between the drain's unlocked read and its document lock. */
export class CanvasBindingAppearedError extends Error {
  constructor() {
    super("canvas binding appeared before the document lock");
    this.name = "CanvasBindingAppearedError";
  }
}

export async function ensureCanvasBinding(
  tx: Tx,
  input: Readonly<{
    projectId: string;
    documentId: string;
    hostTaskId: string;
    reason: CanvasSyncRequestReason | null;
    source?: CanvasBindingSource;
    publication?: CanvasPublicationDemand;
    expectedOwner?: { taskId: string | null; sourceTaskId: string | null };
    knownPublicationDemandIds?: readonly number[];
  }>,
): Promise<string | null> {
  if (input.reason === "publish" && !input.publication) return null;
  const [document] = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.id, input.documentId),
        eq(documents.projectId, input.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (!document) return null;
  const existing = await tx
    .select({ id: documentBindings.id, origin: documentBindings.origin })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.projectId, input.projectId),
        ne(documentBindings.state, "removed"),
      ),
    );
  // An imported binding already backs the document: the mirror never adds an
  // owned Canvas next to it.
  if (existing.some((binding) => binding.origin === "imported")) return null;
  const [owned] = existing;
  if (owned) return owned.id;
  const [locked] = await tx
    .select({
      kind: documents.kind,
      taskId: documents.taskId,
      sourceTaskId: documents.sourceTaskId,
    })
    .from(documents)
    .where(
      and(
        eq(documents.id, input.documentId),
        eq(documents.projectId, input.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1)
    .for("update");
  if (!locked) return null;
  if (
    input.expectedOwner &&
    (locked.taskId !== input.expectedOwner.taskId ||
      locked.sourceTaskId !== input.expectedOwner.sourceTaskId)
  )
    throw new CanvasDocumentOwnerChangedError();
  if (input.knownPublicationDemandIds) {
    const current = await tx
      .select({ id: canvasSyncRequests.id })
      .from(canvasSyncRequests)
      .where(
        and(
          eq(canvasSyncRequests.documentId, input.documentId),
          eq(canvasSyncRequests.reason, "publish"),
        ),
      );
    if (current.some((row) => !input.knownPublicationDemandIds?.includes(row.id)))
      throw new CanvasBindingAppearedError();
  }
  const [appeared] = await tx
    .select({ id: documentBindings.id })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.documentId, input.documentId),
        eq(documentBindings.projectId, input.projectId),
        ne(documentBindings.state, "removed"),
      ),
    )
    .limit(1);
  if (appeared) throw new CanvasBindingAppearedError();
  if (input.reason === null && locked.kind !== CANVAS_DOCUMENT_KIND_NAME) return null;
  if (
    !input.publication &&
    locked.taskId !== input.hostTaskId &&
    locked.sourceTaskId !== input.hostTaskId
  ) {
    const [attachment] = await tx
      .select({ id: taskAttachments.id })
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.sourceProjectId, input.projectId),
          eq(taskAttachments.documentId, input.documentId),
          eq(taskAttachments.taskId, input.hostTaskId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      )
      .limit(1);
    if (!attachment) return null;
  }
  return provisionCanvasBinding(tx, {
    projectId: input.projectId,
    documentId: input.documentId,
    source: input.source ?? { hostTaskId: input.hostTaskId },
  });
}

/**
 * Drain one document's sync requests in one transaction. The document's owner
 * and every stored host are read without a lock and their Canvas locks taken
 * sorted. Under them a creation request may create the binding. Then the
 * document's non-removed owned bindings lock FOR UPDATE, the document locks
 * FOR UPDATE for its version, every such binding gets `reconcile` work at that
 * version, and exactly the request rows read here are deleted. An `access`
 * request makes that work due now (`wakeBindingWork`). A row inserted
 * after the read survives for the next drain. A binding that appears before
 * creation's document lock restarts the transaction, at most three times.
 */
export async function drainClaimedCanvasSyncRequests(
  db: AppDb,
  documentId: string,
  token: string,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await drainDocumentRequestsOnce(db, documentId, token);
      return;
    } catch (error) {
      if (
        !(
          error instanceof NormalWorkPreparationChangedError ||
          error instanceof CanvasBindingAppearedError ||
          error instanceof CanvasDocumentOwnerChangedError ||
          error instanceof SlackCanvasAuthorityError ||
          error instanceof SlackCanvasPublicationError
        ) ||
        attempt >= 3
      )
        throw error;
    }
  }
}

async function drainDocumentRequestsOnce(
  db: AppDb,
  documentId: string,
  token: string,
): Promise<void> {
  const requests = await db
    .select()
    .from(canvasSyncRequests)
    .where(eq(canvasSyncRequests.documentId, documentId))
    .orderBy(asc(canvasSyncRequests.id));
  if (requests.length === 0) return;
  const ids = requests.map((request) => request.id);
  const [owner] = await db
    .select({
      projectId: documents.projectId,
      accountId: projects.accountId,
      taskId: documents.taskId,
      sourceTaskId: documents.sourceTaskId,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(eq(documents.id, documentId))
    .limit(1);
  const publishRequested = requests.some((request) => request.reason === "publish");
  const publications: CanvasPublicationDemand[] = [];
  for (const request of requests) {
    const prepared = await readCanvasPublicationDemand(db, request);
    if (
      prepared &&
      owner?.projectId === prepared.demand.projectId &&
      (await canvasPublicationDemandAuthorityCurrent(db, prepared))
    )
      publications.push(prepared);
  }
  const hosts: { hostTaskId: string; host: CanvasBindingHost }[] = [];
  if (owner)
    for (const hostTaskId of [
      ...new Set(
        requests.flatMap((request) =>
          request.hostTaskId && request.reason !== "publish" ? [request.hostTaskId] : [],
        ),
      ),
    ].sort()) {
      const host = await resolveCanvasBindingHost(db, owner.projectId, hostTaskId);
      if (host) hosts.push({ hostTaskId, host });
    }
  const canvasTasks = [
    ...new Set([
      ...(owner?.taskId ? [owner.taskId] : []),
      ...(owner?.sourceTaskId ? [owner.sourceTaskId] : []),
      ...hosts.map((row) => row.hostTaskId),
      ...publications.flatMap((proof) => proof.sources.taskIds),
      ...publications.flatMap(({ request, association }) => [
        request.taskId,
        association.hostTaskId,
        ...(association.documentOwnerTaskId ? [association.documentOwnerTaskId] : []),
        ...slackCanvasPublicationAuthorities(request.snapshot).map(
          (authority) => authority.channel.taskId,
        ),
      ]),
    ]),
  ].sort();
  await db.transaction(async (tx) => {
    await lockCanvasTasksInTransaction(tx, canvasTasks);
    let creationAdmitted = false;
    const selectedInstallations = new Set(
      publications.map((row) =>
        JSON.stringify([
          row.association.installation.accountIntegrationId,
          row.association.providerScopeId,
        ]),
      ),
    );
    const hostInstallations = new Set(
      hosts.map(({ host }) => host.installation.accountIntegrationId),
    );
    const mayCreate =
      selectedInstallations.size === 1 ||
      (publications.length === 0 && hostInstallations.size === 1);
    if (owner && mayCreate) {
      const [existing] = await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(
          and(
            eq(documentBindings.documentId, documentId),
            eq(documentBindings.projectId, owner.projectId),
            ne(documentBindings.state, "removed"),
          ),
        )
        .limit(1);
      if (!existing) {
        await lockAccountNotDeleting(tx, owner.accountId);
        creationAdmitted = true;
      }
    }
    await lockRoutingAuthorityFences(tx, [
      ...slackCanvasPublicationAuthorityFences(publications.map((row) => row.request.snapshot)),
      ...slackCanvasAuthorityFences(
        hosts.flatMap(({ host }) => (host.privateAuthority ? [host.privateAuthority] : [])),
        hosts.flatMap(({ host }) => [host.installation, host.sourceInstallation]),
      ),
    ]);
    if (creationAdmitted && owner)
      await lockNormalWorkProjects(tx, [
        owner.projectId,
        ...hosts.flatMap(({ host }) => [
          host.installation.projectId,
          host.sourceInstallation.projectId,
        ]),
        ...publications.flatMap(({ request }) =>
          slackCanvasPublicationAuthorities(request.snapshot).map(
            (authority) => authority.installation.projectId,
          ),
        ),
      ]);
    if (canvasTasks.length)
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(inArray(tasks.id, canvasTasks))
        .orderBy(...parentFirstTaskOrder)
        .for(TASK_ROW_LOCK);
    const [currentOwner] = await tx
      .select({ taskId: documents.taskId, sourceTaskId: documents.sourceTaskId })
      .from(documents)
      .where(eq(documents.id, documentId))
      .limit(1);
    if (
      (currentOwner?.taskId ?? null) !== (owner?.taskId ?? null) ||
      (currentOwner?.sourceTaskId ?? null) !== (owner?.sourceTaskId ?? null)
    )
      throw new CanvasDocumentOwnerChangedError();
    for (const { hostTaskId, host } of hosts) {
      await tx
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(eq(taskChannels.id, host.channel.id))
        .for("share");
      if (host.privateAuthority)
        await recheckSlackCanvasChannelAuthority(tx, host.privateAuthority);
      const current = await resolveCanvasBindingHost(tx, owner?.projectId ?? "", hostTaskId);
      if (!current || !isDeepStrictEqual(current, host)) throw new SlackCanvasAuthorityError();
    }
    for (const prepared of publications) {
      await recheckSlackCanvasPublicationSources(tx, prepared.sources);
      await recheckSlackCanvasPublicationSnapshot(tx, prepared.request.snapshot);
      const current = await readCanvasPublicationDemand(tx, prepared.demand);
      if (!current || !isDeepStrictEqual(current, prepared))
        throw new SlackCanvasPublicationError("publication_changed");
    }
    if (owner) {
      let conflictingSelections = false;
      // Discover before the document lock; any binding appearing during creation restarts the transaction.
      const existing = await tx
        .select({ binding: documentBindings, state: slackCanvasBindingState })
        .from(documentBindings)
        .leftJoin(
          slackCanvasBindingState,
          eq(slackCanvasBindingState.bindingId, documentBindings.id),
        )
        .where(
          and(
            eq(documentBindings.documentId, documentId),
            eq(documentBindings.projectId, owner.projectId),
            ne(documentBindings.state, "removed"),
          ),
        )
        .orderBy(asc(documentBindings.id))
        .for("update", { of: documentBindings });
      if (!existing.length) {
        const [unboundDocument] = await tx
          .select({ taskId: documents.taskId, sourceTaskId: documents.sourceTaskId })
          .from(documents)
          .where(and(eq(documents.id, documentId), eq(documents.projectId, owner.projectId)))
          .limit(1)
          .for("update");
        if (
          unboundDocument &&
          (unboundDocument.taskId !== owner.taskId ||
            unboundDocument.sourceTaskId !== owner.sourceTaskId)
        )
          throw new CanvasDocumentOwnerChangedError();
        const [appeared] = await tx
          .select({ id: documentBindings.id })
          .from(documentBindings)
          .where(
            and(
              eq(documentBindings.documentId, documentId),
              eq(documentBindings.projectId, owner.projectId),
              ne(documentBindings.state, "removed"),
            ),
          )
          .limit(1);
        if (appeared) throw new CanvasBindingAppearedError();
        const currentPublications = await tx
          .select({ id: canvasSyncRequests.id })
          .from(canvasSyncRequests)
          .where(
            and(
              eq(canvasSyncRequests.documentId, documentId),
              eq(canvasSyncRequests.reason, "publish"),
            ),
          );
        if (currentPublications.some((row) => !ids.includes(row.id)))
          throw new CanvasBindingAppearedError();
        const selected = new Set(
          publications.map((row) =>
            JSON.stringify([
              row.association.installation.accountIntegrationId,
              row.association.providerScopeId,
            ]),
          ),
        );
        conflictingSelections = selected.size > 1;
        // Conflicting frozen selections are settled below without choosing a destination.
        const publication = selected.size === 1 ? publications[0] : undefined;
        const unselected = new Set(hosts.map(({ host }) => host.installation.accountIntegrationId));
        const host = publications.length === 0 && unselected.size === 1 ? hosts[0] : undefined;
        const source = publication
          ? {
              hostTaskId: publication.request.taskId,
              installation: publication.association.installation,
            }
          : host
            ? { hostTaskId: host.hostTaskId, installation: host.host.installation }
            : null;
        if (source && !creationAdmitted) throw new CanvasBindingAppearedError();
        if (source)
          await ensureCanvasBinding(tx, {
            projectId: owner.projectId,
            documentId,
            hostTaskId: source.hostTaskId,
            reason: publication
              ? "publish"
              : requests.some(
                    (row) => row.hostTaskId === source.hostTaskId && row.reason === "mention",
                  )
                ? "mention"
                : null,
            source: { installation: source.installation },
            ...(publication ? { publication } : {}),
            expectedOwner: owner,
            knownPublicationDemandIds: requests
              .filter((row) => row.reason === "publish")
              .map((row) => row.id),
          });
      }
      const bindings = await tx
        .select({
          id: documentBindings.id,
          binding: documentBindings,
          canvas: slackCanvasBindingState,
        })
        .from(documentBindings)
        .innerJoin(
          slackCanvasBindingState,
          eq(slackCanvasBindingState.bindingId, documentBindings.id),
        )
        .where(
          and(
            eq(documentBindings.documentId, documentId),
            eq(documentBindings.projectId, owner.projectId),
            eq(documentBindings.origin, "owned"),
            ne(documentBindings.state, "removed"),
          ),
        )
        .orderBy(asc(documentBindings.id))
        .for("update", { of: documentBindings });
      const [locked] = await tx
        .select({
          state: documents.state,
          version: documents.version,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documents)
        .where(and(eq(documents.id, documentId), eq(documents.projectId, owner.projectId)))
        .limit(1)
        .for("update");
      if (locked && (locked.taskId !== owner.taskId || locked.sourceTaskId !== owner.sourceTaskId))
        throw new CanvasDocumentOwnerChangedError();
      if (locked?.state === "live" && locked.version !== null) {
        for (const prepared of publications) {
          const compatible = existing.some(({ binding }) => binding.origin === "imported")
            ? undefined
            : bindings
                .filter(
                  ({ binding }) =>
                    binding.state !== "retiring" &&
                    binding.accountIntegrationId ===
                      prepared.association.installation.accountIntegrationId &&
                    binding.projectIntegrationId ===
                      prepared.association.installation.projectIntegrationId &&
                    binding.providerScopeId === prepared.association.providerScopeId &&
                    binding.lifecycleRevision ===
                      prepared.association.installation.lifecycleRevision &&
                    binding.projectBindingRevision ===
                      prepared.association.installation.bindingRevision,
                )
                .sort((a, b) => b.canvas.generation - a.canvas.generation)[0];
          if (compatible)
            await tx
              .update(slackCanvasPublicationDocuments)
              .set({
                appliedRevisionId: prepared.demand.publicationRevisionId,
                bindingId: compatible.id,
                bindingGeneration: compatible.canvas.generation,
                ...(compatible.id !== prepared.association.bindingId ||
                compatible.canvas.generation !== prepared.association.bindingGeneration
                  ? { linkReceipt: null, materializedAt: null }
                  : {}),
              })
              .where(eq(slackCanvasPublicationDocuments.id, prepared.association.id));
          else if (conflictingSelections || existing.length > 0)
            await tx
              .update(slackCanvasPublicationDocuments)
              .set({
                appliedRevisionId: prepared.demand.publicationRevisionId,
                refusalCode: conflictingSelections
                  ? "conflicting_canvas_installations"
                  : "incompatible_canvas_binding",
              })
              .where(eq(slackCanvasPublicationDocuments.id, prepared.association.id));
        }
        if (bindings.length > 0) {
          for (const binding of bindings) {
            await markBindingWork(tx, {
              projectId: owner.projectId,
              bindingId: binding.id,
              workKind: "reconcile",
              targetVersion: locked.version,
            });
          }
          // A mark never shortens backoff. A request that can change the
          // desired access set makes every binding's reconcile work due now,
          // so a channel that lost eligibility loses access on the next sweep
          // even while the binding is in failure backoff. The failure count
          // stays, so a pass that fails again backs off further. A binding
          // parked for its missing credential reprobes only after
          // `CAPABILITY_REPROBE_MS`, and any request is how an eligibility
          // writer says the credential may be back, so its work is due now
          // too. Content-only requests leave failure backoff alone.
          const parked = requests.some((request) => request.access)
            ? bindings
            : await tx
                .select({ id: slackCanvasBindingState.bindingId })
                .from(slackCanvasBindingState)
                .where(
                  and(
                    eq(slackCanvasBindingState.projectId, owner.projectId),
                    inArray(
                      slackCanvasBindingState.bindingId,
                      bindings.map((binding) => binding.id),
                    ),
                    eq(slackCanvasBindingState.mirrorStatus, "cleanup_unavailable"),
                  ),
                );
          await wakeBindingWork(tx, {
            projectId: owner.projectId,
            bindingIds: parked.map((row) => row.id),
            workKind: "reconcile",
          });
          await syncDesiredDocumentRevision(tx, { projectId: owner.projectId, documentId });
        }
      }
    }
    await tx.delete(canvasSyncRequests).where(inArray(canvasSyncRequests.id, ids));
    // A refused publish leaves the document with no owned binding and no
    // pending request, so its publishing Results now read `failed`.
    if (publishRequested) await bumpPublishedResultCardsForDocument(tx, documentId);
    await flushDocumentSyncDrains(tx, [documentId]);
    const [live] = await tx
      .select({ id: documentSyncDrains.documentId })
      .from(documentSyncDrains)
      .where(
        and(
          eq(documentSyncDrains.documentId, documentId),
          eq(documentSyncDrains.claimToken, token),
          sql`${documentSyncDrains.claimUntil} > CURRENT_TIMESTAMP`,
        ),
      )
      .limit(1)
      .for("update");
    if (!live) throw new CanvasLeaseLostError();
  });
}
