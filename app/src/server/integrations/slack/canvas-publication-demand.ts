import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { asc, isNotNull, and, eq, inArray, isNull } from "drizzle-orm";
import {
  documents,
  tasks,
  accounts,
  projects,
  canvasSyncRequests,
  documentProposals,
  documentRevisions,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockRoutingAuthorityFences } from "@/server/integrations/routing/access-fence";
import { lockCanvasTasksInTransaction } from "./canvas-lock";
import { CanvasDocumentOwnerChangedError } from "./canvas-document-lock";
import {
  recheckSlackCanvasPublicationSnapshot,
  slackCanvasPublicationAuthorityFences,
  SlackCanvasPublicationError,
  slackCanvasPublicationAuthorities,
} from "./canvas-publication";
import {
  SlackCanvasAuthorityError,
  readSlackCanvasChannelAuthority,
  slackCanvasChannelAuthorityMatches,
  slackCanvasLineageId,
  slackCanvasAuthorityScopeId,
} from "./canvas-authority";
import { armCanvasSyncDrain } from "./due-work/arm";
import { bumpPublishedResultCardsForDocument } from "@/server/db/result-card-bumps";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { isDeepStrictEqual } from "node:util";
import type { SyncDb } from "@/server/integrations/provider-sync-storage";
import { slackCoordinatesSchema } from "./routing-types";
import { readSlackRoutingBinding, type SlackRoutingResolution } from "./routing-authority";
import {
  readSlackCanvasPublicationSources,
  recheckSlackCanvasPublicationSources,
  type SlackCanvasPublicationSources,
} from "./canvas-publication-sources";

type Demand = typeof canvasSyncRequests.$inferSelect;
export interface CanvasPublicationDemand {
  sources: SlackCanvasPublicationSources;
  demand: Demand;
  request: typeof slackCanvasPublishRequests.$inferSelect;
  association: typeof slackCanvasPublicationDocuments.$inferSelect;
}

/** Consumed confirmation plus the exact armApplied receipt; drafts are never authority. */
export async function readCanvasPublicationDemand(
  db: SyncDb,
  demand: Demand,
  options: { includeRefused?: boolean } = {},
): Promise<CanvasPublicationDemand | null> {
  if (
    demand.reason !== "publish" ||
    !demand.publicationRequestId ||
    !demand.publicationRevisionId ||
    !demand.hostTaskId
  )
    return null;
  const [request] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(eq(slackCanvasPublishRequests.id, demand.publicationRequestId));
  if (
    !request?.consumedAt ||
    !request.consumedCommandId ||
    request.consumedActorUserId !== request.actorUserId ||
    request.taskId !== demand.hostTaskId ||
    request.snapshot.surface.actorUserId !== request.actorUserId ||
    request.selectedDestinationTaskChannelId !== request.snapshot.destination.id ||
    request.snapshot.destination.taskId !== request.taskId
  )
    return null;
  const coordinates = slackCoordinatesSchema.safeParse(request.snapshot.destination.coordinates);
  if (
    !coordinates.success ||
    request.snapshot.principal.kind !==
      (request.snapshot.destination.privacy === "private" ? "user" : "channel") ||
    (request.snapshot.principal.kind === "channel" &&
      request.snapshot.principal.id !== coordinates.data.channel) ||
    request.snapshot.providerScopeId !==
      slackCanvasAuthorityScopeId({
        installation: request.snapshot.installation,
        channel: request.snapshot.destination,
        actorUserId: request.actorUserId,
        actorExternalUserId: null,
      })
  )
    return null;
  const target = request.snapshot.documents.find(
    (row) => row.documentId === demand.documentId && row.documentProjectId === demand.projectId,
  );
  if (
    !target ||
    target.installation.accountId !== request.accountId ||
    target.installation.projectId !== demand.projectId ||
    target.providerScopeId !== request.snapshot.providerScopeId ||
    target.installation.accountIntegrationId !==
      request.snapshot.installation.accountIntegrationId ||
    target.installation.externalWorkspaceId !== request.snapshot.installation.externalWorkspaceId ||
    target.lineageId !==
      slackCanvasLineageId(demand.projectId, demand.documentId, target.providerScopeId)
  )
    return null;
  const [association] = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      and(
        eq(slackCanvasPublicationDocuments.requestId, request.id),
        eq(slackCanvasPublicationDocuments.documentId, demand.documentId),
        eq(slackCanvasPublicationDocuments.documentProjectId, demand.projectId),
      ),
    );
  if (
    !association ||
    (!options.includeRefused && association.refusalCode !== null) ||
    association.accountId !== request.accountId ||
    association.hostTaskId !== request.taskId ||
    association.actorUserId !== request.actorUserId ||
    association.documentOwnerTaskId !== target.documentOwnerTaskId ||
    association.lineageId !== target.lineageId ||
    association.providerScopeId !== target.providerScopeId ||
    !isDeepStrictEqual(association.installation, target.installation) ||
    !isDeepStrictEqual(association.destination, request.snapshot.destination) ||
    !isDeepStrictEqual(association.principal, request.snapshot.principal) ||
    (association.appliedRevisionId !== null &&
      association.appliedRevisionId !== demand.publicationRevisionId)
  )
    return null;
  const [proposal] = await db
    .select()
    .from(documentProposals)
    .where(
      and(
        eq(documentProposals.id, target.proposalId),
        eq(documentProposals.documentId, demand.documentId),
        eq(documentProposals.documentProjectId, demand.projectId),
        eq(documentProposals.taskId, request.taskId),
      ),
    );
  if (proposal?.state !== "applied" || proposal.appliedRevisionId !== demand.publicationRevisionId)
    return null;
  const [revision] = await db
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.id, demand.publicationRevisionId),
        eq(documentRevisions.documentId, demand.documentId),
        eq(documentRevisions.projectId, demand.projectId),
      ),
    );
  if (!revision) return null;
  const sources = await readSlackCanvasPublicationSources(db, request.snapshot);
  return sources ? { demand, request, association, sources } : null;
}

/** Read-only candidate filtering; the shared locked recheck runs before binding/document locks. */
export async function canvasPublicationDemandAuthorityCurrent(
  db: SyncDb,
  prepared: CanvasPublicationDemand,
  resolution?: SlackRoutingResolution,
): Promise<boolean> {
  const snapshot = prepared.request.snapshot;
  const sources = await readSlackCanvasPublicationSources(db, snapshot);
  if (!sources || sources.identity !== prepared.sources.identity) return false;
  const captured = prepared.association.installation;
  const projectIds = [
    ...new Set([
      prepared.demand.projectId,
      captured.projectId,
      ...slackCanvasPublicationAuthorities(snapshot).map(
        (authority) => authority.installation.projectId,
      ),
    ]),
  ];
  const live = await db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        inArray(projects.id, projectIds),
        isNull(projects.canvasDeletionStartedAt),
        isNull(accounts.deletionStartedAt),
      ),
    );
  if (live.length !== projectIds.length) return false;
  const context = await readSlackRoutingBinding(
    db,
    captured.accountId,
    captured.accountIntegrationId,
    captured.projectId,
    resolution,
  );
  if (
    !context ||
    context.binding.id !== captured.projectIntegrationId ||
    context.binding.bindingRevision !== captured.bindingRevision ||
    context.integration.lifecycleRevision !== captured.lifecycleRevision ||
    context.integration.accessRevision !== captured.accessRevision ||
    context.integration.externalWorkspaceId !== captured.externalWorkspaceId
  )
    return false;
  for (const authority of slackCanvasPublicationAuthorities(snapshot)) {
    const current = await readSlackCanvasChannelAuthority(
      db,
      {
        taskId: authority.channel.taskId,
        channelId: authority.channel.id,
        actorUserId: authority.actorUserId,
      },
      resolution,
    );
    if (
      !current ||
      !isDeepStrictEqual(current.installation, authority.installation) ||
      !slackCanvasChannelAuthorityMatches(authority.channel, current.channel) ||
      (authority.actorExternalUserId !== null &&
        current.actorExternalUserId !== authority.actorExternalUserId)
    )
      return false;
  }
  return true;
}

/** Explicit retry of one consumed frozen intent; never called from a prelocked owner transaction. */
export async function retrySlackCanvasPublication(
  db: import("@/server/db/client").AppDb,
  input: { requestId: string; actorUserId: string },
): Promise<{ requeuedDocuments: number }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const [request] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, input.requestId));
      if (
        !request?.consumedAt ||
        request.actorUserId !== input.actorUserId ||
        request.consumedActorUserId !== input.actorUserId
      )
        throw new SlackCanvasPublicationError("publication_unavailable");
      const refused = await db
        .select()
        .from(slackCanvasPublicationDocuments)
        .where(
          and(
            eq(slackCanvasPublicationDocuments.requestId, request.id),
            isNotNull(slackCanvasPublicationDocuments.refusalCode),
          ),
        )
        .orderBy(asc(slackCanvasPublicationDocuments.id));
      if (!refused.length) {
        return await db.transaction(async (tx) => {
          await lockCanvasTasksInTransaction(tx, [request.taskId]);
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, request.taskId))
            .for(TASK_ROW_LOCK);
          const [current] = await tx
            .select()
            .from(slackCanvasPublishRequests)
            .where(eq(slackCanvasPublishRequests.id, request.id))
            .for("update");
          if (
            !current?.consumedAt ||
            current.actorUserId !== input.actorUserId ||
            current.consumedActorUserId !== input.actorUserId
          ) {
            throw new SlackCanvasPublicationError("publication_unavailable");
          }
          await recordHumanTaskActionInEntityMutation(tx, {
            taskId: request.taskId,
            userId: input.actorUserId,
          });
          return { requeuedDocuments: 0 };
        });
      }
      const prepared: CanvasPublicationDemand[] = [];
      for (const row of refused) {
        const demand: Demand = {
          id: 0,
          documentId: row.documentId,
          projectId: row.documentProjectId,
          hostTaskId: request.taskId,
          reason: "publish",
          publicationRequestId: request.id,
          publicationRevisionId: row.appliedRevisionId,
          access: true,
          createdAt: request.createdAt,
        };
        const proof = await readCanvasPublicationDemand(db, demand, { includeRefused: true });
        if (!proof || !(await canvasPublicationDemandAuthorityCurrent(db, proof)))
          throw new SlackCanvasPublicationError("publication_changed");
        prepared.push(proof);
      }
      const currentOwners = await db
        .select({
          id: documents.id,
          taskId: documents.taskId,
          sourceTaskId: documents.sourceTaskId,
        })
        .from(documents)
        .where(
          inArray(
            documents.id,
            refused.map((row) => row.documentId),
          ),
        );
      const canvasTasks = [
        ...new Set([
          request.taskId,
          ...prepared.flatMap((proof) => proof.sources.taskIds),
          ...slackCanvasPublicationAuthorities(request.snapshot).map(
            (authority) => authority.channel.taskId,
          ),
          ...refused.flatMap((row) => [
            row.hostTaskId,
            ...(row.documentOwnerTaskId ? [row.documentOwnerTaskId] : []),
          ]),
          ...currentOwners.flatMap((row) => [...(row.taskId ? [row.taskId] : [])]),
        ]),
      ].sort();
      return await db.transaction(async (tx) => {
        await lockCanvasTasksInTransaction(tx, canvasTasks);
        await lockRoutingAuthorityFences(tx, [
          ...slackCanvasPublicationAuthorityFences([request.snapshot]),
        ]);
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(inArray(tasks.id, canvasTasks))
          .orderBy(...parentFirstTaskOrder)
          .for(TASK_ROW_LOCK);
        for (const proof of prepared) await recheckSlackCanvasPublicationSources(tx, proof.sources);
        await recheckSlackCanvasPublicationSnapshot(tx, request.snapshot);
        const lockedOwners = await tx
          .select({
            id: documents.id,
            projectId: documents.projectId,
            state: documents.state,
            taskId: documents.taskId,
            sourceTaskId: documents.sourceTaskId,
          })
          .from(documents)
          .where(
            inArray(
              documents.id,
              refused.map((row) => row.documentId),
            ),
          )
          .orderBy(asc(documents.id))
          .for("share");
        if (
          lockedOwners.length !== refused.length ||
          lockedOwners.some(
            (row) =>
              row.state !== "live" ||
              !refused.some(
                (association) =>
                  association.documentId === row.id &&
                  association.documentProjectId === row.projectId,
              ),
          )
        )
          throw new SlackCanvasPublicationError("publication_changed");
        for (const owner of lockedOwners) {
          const observed = currentOwners.find((row) => row.id === owner.id);
          if (
            !observed ||
            owner.taskId !== observed.taskId ||
            owner.sourceTaskId !== observed.sourceTaskId
          )
            throw new CanvasDocumentOwnerChangedError();
        }
        const currentRefused = await tx
          .select()
          .from(slackCanvasPublicationDocuments)
          .where(
            and(
              eq(slackCanvasPublicationDocuments.requestId, request.id),
              isNotNull(slackCanvasPublicationDocuments.refusalCode),
            ),
          )
          .orderBy(asc(slackCanvasPublicationDocuments.id))
          .for("update");
        if (currentRefused.some((row) => !refused.some((prior) => prior.id === row.id)))
          throw new CanvasDocumentOwnerChangedError();
        let requeuedDocuments = 0;
        for (const proof of prepared) {
          if (!currentRefused.some((row) => row.id === proof.association.id)) continue;
          const current = await readCanvasPublicationDemand(tx, proof.demand, {
            includeRefused: true,
          });
          if (!current || !isDeepStrictEqual(current.association, proof.association))
            throw new SlackCanvasPublicationError("publication_changed");
          await tx
            .update(slackCanvasPublicationDocuments)
            .set({ refusalCode: null })
            .where(eq(slackCanvasPublicationDocuments.id, proof.association.id));
          await tx.insert(canvasSyncRequests).values({
            documentId: proof.demand.documentId,
            projectId: proof.demand.projectId,
            hostTaskId: request.taskId,
            reason: "publish",
            publicationRequestId: request.id,
            publicationRevisionId: proof.demand.publicationRevisionId,
            access: true,
          });
          await armCanvasSyncDrain(tx, [proof.demand.documentId]);
          await bumpPublishedResultCardsForDocument(tx, proof.demand.documentId);
          requeuedDocuments++;
        }
        await recordHumanTaskActionInEntityMutation(tx, {
          taskId: request.taskId,
          userId: input.actorUserId,
        });
        return { requeuedDocuments };
      });
    } catch (error) {
      if (
        !(
          error instanceof NormalWorkPreparationChangedError ||
          error instanceof CanvasDocumentOwnerChangedError ||
          error instanceof SlackCanvasAuthorityError ||
          error instanceof SlackCanvasPublicationError
        ) ||
        attempt >= 2
      )
        throw error;
    }
  }
}
