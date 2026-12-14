import { recordHumanTaskActionInEntityMutation } from "@/server/engine/human-task-action-boundary";
import { retrySlackCanvasPublication } from "./canvas-publication-demand";
import { slackRoutingClientFactory } from "./routing-provider";
import {
  canvasPublicationAudienceLabel,
  refreshCanvasPublicationDestinationNames,
} from "./canvas-publication-labels";
import { NormalWorkPreparationChangedError } from "@/server/db/normal-work-authority";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type {
  SlackCanvasPublicationSnapshot,
  SlackCanvasPublicationDocumentTarget,
} from "@/server/db/json-types";
import {
  canvasSyncRequests,
  documentBindings,
  documentProposals,
  documentRevisions,
  documents,
  projects,
  resultAttempts,
  resultItems,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
  slackResultCardProjections,
  slackReviewCapabilities,
  taskChannels,
  taskResults,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import type { Tx } from "@/server/task-state/tx";
import {
  registerResultDocumentPublicationProvider,
  type ResultDocumentPublicationAdmission,
  type ResultDocumentPublicationChoice,
  type ResultDocumentPublicationChoicesInput,
  type ResultDocumentPublicationProvider,
  type ResultDocumentPublicationManagementInput,
} from "@/server/engine/results/document-publication";
import { ResultDocumentPublicationError } from "@/server/engine/results/document-publication-error";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import { armCanvasSyncDrain } from "./due-work/arm";
import { readSlackRoutingBinding } from "./routing-authority";
import {
  readSlackCanvasChannelAuthority,
  recheckSlackCanvasChannelAuthority,
  slackCanvasAuthorityFences,
  slackCanvasAuthorityScopeId,
  slackCanvasLineageId,
  type CanvasAuthorityDb,
  type SlackCanvasAuthority,
} from "./canvas-authority";
import {
  assertSlackCanvasPublicationSources,
  readSlackCanvasPublicationSources,
  slackCanvasPublicationSourceParticipants,
} from "./canvas-publication-sources";
import { slackCoordinatesSchema } from "./routing-types";
import { isResultProjectionDisclosureLive } from "./result-card-disclosure";

type Request = typeof slackCanvasPublishRequests.$inferSelect;
const COPY_VERSION = "canvas-live-v3";
export class SlackCanvasPublicationError extends ResultDocumentPublicationError {
  constructor(
    readonly code:
      | "publication_unavailable"
      | "publication_changed"
      | "publication_expired"
      | "publication_conflict"
      | "publication_name_unavailable"
      | "imported_publication_unsupported",
  ) {
    super(
      code === "imported_publication_unsupported"
        ? "This imported Canvas cannot be published here. Accept without publishing or choose another document."
        : code === "publication_changed"
          ? "This Result changed. Refresh to see it."
          : code === "publication_expired"
            ? "This confirmation expired. Refresh to try again."
            : code === "publication_name_unavailable"
              ? "Couldn't load the destination name. Try again."
              : "Couldn't publish. Try again.",
    );
    this.name = "SlackCanvasPublicationError";
  }
}
function fail(): never {
  throw new SlackCanvasPublicationError("publication_unavailable");
}
function draftIdentity(
  input: ResultDocumentPublicationChoicesInput,
  snapshot: SlackCanvasPublicationSnapshot,
) {
  return {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    actorUserId: input.authenticatedSurface.actorUserId,
    requestNonce: input.requestNonce,
    snapshot,
    confirmationCopyVersion: COPY_VERSION,
  };
}
async function choice(
  db: CanvasAuthorityDb,
  row: Request,
): Promise<ResultDocumentPublicationChoice> {
  const label = await canvasPublicationAudienceLabel(db, row.snapshot);
  if (!label) throw new SlackCanvasPublicationError("publication_name_unavailable");
  return {
    documentPublication: { provider: "slack", requestId: row.id },
    label,
    confirmationCopyVersion: row.confirmationCopyVersion,
    expiresAt: row.expiresAt,
    requiresConfirmation: true,
    documents: row.snapshot.documents.map(({ documentId, title }) => ({ documentId, title })),
    confirmationText: `Publish ${row.snapshot.documents.map((document) => document.title).join(", ")} to ${label} as a live Canvas. Later edits stay in sync.`,
  };
}
export function slackCanvasPublicationAuthorities(
  snapshot: SlackCanvasPublicationSnapshot,
): SlackCanvasAuthority[] {
  const destination: SlackCanvasAuthority = {
    channel: snapshot.destination,
    installation: snapshot.installation,
    actorUserId: snapshot.surface.actorUserId,
    actorExternalUserId: null,
  };
  return [destination];
}
export function slackCanvasPublicationAuthorityFences(
  snapshots: readonly SlackCanvasPublicationSnapshot[],
) {
  return slackCanvasAuthorityFences(
    snapshots.flatMap(slackCanvasPublicationAuthorities),
    snapshots.flatMap((snapshot) => snapshot.documents.map((document) => document.installation)),
  );
}
async function validateSurface(
  db: CanvasAuthorityDb,
  input: ResultDocumentPublicationChoicesInput,
): Promise<void> {
  const surface = input.authenticatedSurface;
  if (surface.kind === "web") return;
  const [projection] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.id, surface.projectionId));
  if (
    !projection ||
    projection.taskId !== input.taskId ||
    projection.attemptId !== input.attemptId ||
    projection.generation !== surface.generation ||
    projection.desiredDeleted ||
    !(await isResultProjectionDisclosureLive(db, projection))
  )
    fail();
  if (surface.kind === "card") {
    const coordinates = slackCoordinatesSchema.safeParse(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, surface.sourceChannelId)))[0]
        ?.coordinates,
    );
    if (
      projection.channelId !== surface.sourceChannelId ||
      !coordinates.success ||
      coordinates.data.installationId !== surface.installationId
    )
      fail();
    return;
  }
  const [capability] = await db
    .select()
    .from(slackReviewCapabilities)
    .where(eq(slackReviewCapabilities.id, surface.capabilityId));
  if (
    !capability ||
    capability.projectionId !== surface.projectionId ||
    capability.userId !== surface.actorUserId ||
    capability.taskId !== input.taskId ||
    capability.resultId !== input.resultId ||
    capability.attemptId !== input.attemptId ||
    capability.expiresAt <= (await dueWorkTime(db))
  )
    fail();
  const source = await readSlackCanvasChannelAuthority(db, {
    taskId: input.taskId,
    channelId: projection.channelId,
    actorUserId: surface.actorUserId,
  });
  if (
    !source ||
    source.installation.accountIntegrationId !== capability.accountIntegrationId ||
    source.actorExternalUserId !== capability.externalUserId
  )
    fail();
}
async function currentAttempt(
  db: CanvasAuthorityDb,
  input: { taskId: string; resultId: string; attemptId: string },
) {
  const [row] = await db
    .select({
      task: tasks,
      result: taskResults,
      attempt: resultAttempts,
      accountId: projects.accountId,
      cycle: taskStates.cycle,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .innerJoin(
      taskResults,
      and(eq(taskResults.id, input.resultId), eq(taskResults.taskId, tasks.id)),
    )
    .innerJoin(
      resultAttempts,
      and(eq(resultAttempts.id, input.attemptId), eq(resultAttempts.resultId, taskResults.id)),
    )
    .where(eq(tasks.id, input.taskId));
  if (
    !row ||
    row.result.currentAttemptId !== input.attemptId ||
    row.attempt.taskId !== input.taskId ||
    row.attempt.state !== "submitted" ||
    row.cycle !== row.attempt.cycle
  )
    fail();
  return row;
}
/**
 * The attempt's proposals with the checks no member or destination changes:
 * pending, on the document's current revision, and not bound to an imported
 * Canvas. Fails (or refuses imported Canvases) like `documentTargets`.
 */
async function publishableProposalRows(
  db: CanvasAuthorityDb,
  input: { taskId: string; attemptId: string },
  options: { deferBaseCheckToResultGate?: boolean } = {},
) {
  const rows = await db
    .select({ proposal: documentProposals, document: documents, accountId: projects.accountId })
    .from(resultItems)
    .innerJoin(documentProposals, eq(documentProposals.id, resultItems.documentProposalId))
    .innerJoin(
      documents,
      and(
        eq(documents.id, documentProposals.documentId),
        eq(documents.projectId, documentProposals.documentProjectId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .where(
      and(
        eq(resultItems.attemptId, input.attemptId),
        eq(resultItems.registeredType, "document_proposal"),
      ),
    )
    .orderBy(documentProposals.documentId, documentProposals.id);
  if (
    !rows.length ||
    rows.length > 1000 ||
    new Set(rows.map((row) => row.document.id)).size !== rows.length
  )
    fail();
  const checked = [];
  for (const row of rows) {
    if (
      row.proposal.taskId !== input.taskId ||
      row.proposal.state !== "pending" ||
      (!options.deferBaseCheckToResultGate &&
        row.proposal.baseRevisionId !== row.document.currentRevisionId)
    )
      fail();
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(
        and(eq(documentBindings.documentId, row.document.id), eq(documentBindings.state, "live")),
      );
    if (binding?.origin === "imported")
      throw new SlackCanvasPublicationError("imported_publication_unsupported");
    checked.push({ ...row, binding });
  }
  return checked;
}
async function documentTargets(
  db: CanvasAuthorityDb,
  input: { taskId: string; attemptId: string },
  destination: SlackCanvasAuthority,
  options: { deferBaseCheckToResultGate?: boolean } = {},
): Promise<SlackCanvasPublicationDocumentTarget[]> {
  const rows = await publishableProposalRows(db, input, options);
  const targets: SlackCanvasPublicationDocumentTarget[] = [];
  const scopeId = slackCanvasAuthorityScopeId(destination);
  for (const { binding, ...row } of rows) {
    if (row.accountId !== destination.installation.accountId) fail();
    const context = await readSlackRoutingBinding(
      db,
      row.accountId,
      destination.installation.accountIntegrationId,
      row.document.projectId,
    );
    if (!context?.integration.externalWorkspaceId) fail();
    if (
      binding &&
      (binding.accountIntegrationId !== destination.installation.accountIntegrationId ||
        binding.providerScopeId !== scopeId)
    )
      fail();
    targets.push({
      documentId: row.document.id,
      documentProjectId: row.document.projectId,
      documentOwnerTaskId: row.document.sourceTaskId ?? row.document.taskId,
      title: row.proposal.title,
      proposalId: row.proposal.id,
      sourceRevisionId: row.proposal.baseRevisionId,
      lineageId: slackCanvasLineageId(row.document.projectId, row.document.id, scopeId),
      providerScopeId: scopeId,
      installation: {
        accountId: row.accountId,
        projectId: row.document.projectId,
        accountIntegrationId: context.integration.id,
        projectIntegrationId: context.binding.id,
        externalWorkspaceId: context.integration.externalWorkspaceId,
        lifecycleRevision: context.integration.lifecycleRevision,
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      },
    });
  }
  return targets;
}
async function discoverChoices(
  db: CanvasAuthorityDb,
  input: ResultDocumentPublicationChoicesInput,
) {
  if (!z.string().min(1).max(128).safeParse(input.requestNonce).success) fail();
  const row = await currentAttempt(db, input);
  await validateSurface(db, input);
  const channels = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, input.taskId),
        eq(taskChannels.provider, "slack"),
        ne(taskChannels.status, "closed"),
      ),
    )
    .orderBy(taskChannels.id);
  const snapshots: SlackCanvasPublicationSnapshot[] = [];
  for (const channel of channels) {
    const authority = await readSlackCanvasChannelAuthority(db, {
      taskId: input.taskId,
      channelId: channel.id,
      actorUserId: input.authenticatedSurface.actorUserId,
    });
    if (!authority) continue;
    let targets: SlackCanvasPublicationDocumentTarget[];
    try {
      targets = await documentTargets(db, input, authority);
    } catch (error) {
      if (error instanceof SlackCanvasPublicationError && error.code === "publication_unavailable")
        continue;
      throw error;
    }
    const coordinates = slackCoordinatesSchema.parse(authority.channel.coordinates);
    if (authority.channel.kind === "dm" && !coordinates.ownerProviderUserId) continue;
    const snapshot: SlackCanvasPublicationSnapshot = {
      principal:
        authority.channel.privacy === "private"
          ? { kind: "user", id: coordinates.ownerProviderUserId ?? fail() }
          : { kind: "channel", id: coordinates.channel },
      destination: authority.channel,
      installation: authority.installation,
      providerScopeId: slackCanvasAuthorityScopeId(authority),
      documents: targets,
      surface: input.authenticatedSurface,
    };
    if (!(await readSlackCanvasPublicationSources(db, snapshot))) continue;
    snapshots.push(snapshot);
  }
  if (!snapshots.length || snapshots.length > 100) fail();
  return { row, snapshots };
}
async function openingRequests(
  db: CanvasAuthorityDb,
  input: ResultDocumentPublicationChoicesInput,
): Promise<Request[]> {
  const rows = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(
      and(
        eq(slackCanvasPublishRequests.taskId, input.taskId),
        eq(slackCanvasPublishRequests.actorUserId, input.authenticatedSurface.actorUserId),
        eq(slackCanvasPublishRequests.requestNonce, input.requestNonce),
      ),
    )
    .orderBy(slackCanvasPublishRequests.selectedDestinationTaskChannelId);
  if (
    rows.some(
      (row) =>
        row.resultId !== input.resultId ||
        row.attemptId !== input.attemptId ||
        !isDeepStrictEqual(row.snapshot.surface, input.authenticatedSurface),
    )
  )
    throw new SlackCanvasPublicationError("publication_conflict");
  return rows;
}
function preparedHash(
  input: ResultDocumentPublicationChoicesInput,
  snapshots: readonly SlackCanvasPublicationSnapshot[],
): string {
  return hashTaskStatePayload(snapshots.map((snapshot) => draftIdentity(input, snapshot)));
}
async function prepareSources(
  db: CanvasAuthorityDb,
  snapshots: readonly SlackCanvasPublicationSnapshot[],
) {
  const sources = [];
  for (const snapshot of snapshots) {
    const source = await readSlackCanvasPublicationSources(db, snapshot);
    if (!source) fail();
    sources.push(source);
  }
  return {
    participants: slackCanvasPublicationSourceParticipants(sources),
    fences: slackCanvasAuthorityFences(
      snapshots.flatMap(slackCanvasPublicationAuthorities),
      snapshots.flatMap((snapshot) => snapshot.documents.map((document) => document.installation)),
    ),
  };
}
async function requestForAdmission(
  db: CanvasAuthorityDb,
  input: ResultDocumentPublicationAdmission,
): Promise<Request> {
  if (
    input.publication.provider !== "slack" ||
    !z.uuid().safeParse(input.publication.requestId).success
  )
    fail();
  const [row] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(eq(slackCanvasPublishRequests.id, input.publication.requestId));
  if (
    !row ||
    row.taskId !== input.taskId ||
    row.resultId !== input.resultId ||
    row.attemptId !== input.attemptId ||
    row.actorUserId !== input.actorUserId
  )
    fail();
  if (
    row.consumedAt &&
    (row.consumedCommandId !== input.commandId || row.consumedActorUserId !== input.actorUserId)
  )
    throw new SlackCanvasPublicationError("publication_conflict");
  return row;
}
/** Under task ownership and the prepared prefix. No earlier authority locks are acquired here. */
export async function recheckSlackCanvasPublicationSnapshot(
  tx: Tx,
  snapshot: SlackCanvasPublicationSnapshot,
): Promise<void> {
  await assertSlackCanvasPublicationSources(tx, snapshot);
  for (const authority of slackCanvasPublicationAuthorities(snapshot))
    await recheckSlackCanvasChannelAuthority(tx, authority);
}
async function managedRequest(
  db: CanvasAuthorityDb,
  input: ResultDocumentPublicationManagementInput,
): Promise<Request> {
  if (input.publication.provider !== "slack") fail();
  const [request] = await db
    .select()
    .from(slackCanvasPublishRequests)
    .where(
      and(
        eq(slackCanvasPublishRequests.id, input.publication.requestId),
        eq(slackCanvasPublishRequests.taskId, input.taskId),
      ),
    );
  if (!request?.consumedAt) fail();
  return request;
}
export const slackCanvasPublicationProvider: ResultDocumentPublicationProvider = {
  provider: "slack",
  async readControls(db, input) {
    let request: Request;
    try {
      request = await managedRequest(db, input);
    } catch (error) {
      if (error instanceof SlackCanvasPublicationError)
        return { canRetry: false, failureReason: null };
      throw error;
    }
    const rows = await db
      .select({ refusalCode: slackCanvasPublicationDocuments.refusalCode })
      .from(slackCanvasPublicationDocuments)
      .where(eq(slackCanvasPublicationDocuments.requestId, request.id));
    const failureReason = rows.find((row) => row.refusalCode !== null)?.refusalCode ?? null;
    return {
      canRetry: request.consumedActorUserId === input.actorUserId && failureReason !== null,
      failureReason,
    };
  },
  async retry(db, input) {
    const request = await managedRequest(db, input);
    return retrySlackCanvasPublication(db, {
      requestId: request.id,
      actorUserId: input.actorUserId,
    });
  },
  async documentsPublishable(db, input) {
    try {
      await publishableProposalRows(db, input);
      return true;
    } catch (error) {
      if (error instanceof SlackCanvasPublicationError) return false;
      throw error;
    }
  },
  async readOptions(db, input) {
    const [attempt] = await db
      .select({ resultId: resultAttempts.resultId })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, input.attemptId));
    if (!attempt) return [];
    try {
      const { snapshots } = await discoverChoices(db, {
        ...input,
        resultId: attempt.resultId,
        requestNonce: "read-options",
        authenticatedSurface: { kind: "web", actorUserId: input.actorUserId },
      });
      const options = [];
      for (const snapshot of snapshots)
        options.push({
          key: snapshot.destination.id,
          label: (await canvasPublicationAudienceLabel(db, snapshot)) ?? "Slack destination",
          requiresConfirmation: true,
        });
      return options;
    } catch (error) {
      if (error instanceof SlackCanvasPublicationError) return [];
      throw error;
    }
  },
  async prepareChoices(db, input) {
    const retained = await openingRequests(db, input);
    const snapshots = retained.length
      ? retained.map((row) => row.snapshot)
      : (await discoverChoices(db, input)).snapshots;
    const prepared = await prepareSources(db, snapshots);
    return {
      fingerprint: hashTaskStatePayload({
        choices: preparedHash(input, snapshots),
        sources: prepared.participants.identity,
      }),
      ...prepared,
    };
  },
  async createChoicesInTransaction(tx, input, fingerprint) {
    const retained = await openingRequests(tx, input);
    if (retained.length) {
      if (
        hashTaskStatePayload({
          choices: preparedHash(
            input,
            retained.map((row) => row.snapshot),
          ),
          sources: (
            await prepareSources(
              tx,
              retained.map((row) => row.snapshot),
            )
          ).participants.identity,
        }) !== fingerprint
      )
        throw new SlackCanvasPublicationError("publication_changed");
      await currentAttempt(tx, input);
      await validateSurface(tx, input);
      for (const request of retained) {
        await recheckSlackCanvasPublicationSnapshot(tx, request.snapshot);
        const targets = await documentTargets(
          tx,
          input,
          slackCanvasPublicationAuthorities(request.snapshot)[0] ?? fail(),
        );
        if (!isDeepStrictEqual(targets, request.snapshot.documents))
          throw new SlackCanvasPublicationError("publication_changed");
      }
      const choices = [];
      for (const request of retained) choices.push(await choice(tx, request));
      return choices;
    }
    const { row, snapshots } = await discoverChoices(tx, input);
    if (
      hashTaskStatePayload({
        choices: preparedHash(input, snapshots),
        sources: (await prepareSources(tx, snapshots)).participants.identity,
      }) !== fingerprint
    )
      throw new SlackCanvasPublicationError("publication_changed");
    for (const snapshot of snapshots) await recheckSlackCanvasPublicationSnapshot(tx, snapshot);
    const created: Request[] = [];
    for (const snapshot of snapshots) {
      const [request] = await tx
        .insert(slackCanvasPublishRequests)
        .values({
          id: randomUUID(),
          accountId: row.accountId,
          projectId: row.task.projectId,
          taskId: input.taskId,
          resultId: input.resultId,
          attemptId: input.attemptId,
          actorUserId: input.authenticatedSurface.actorUserId,
          requestNonce: input.requestNonce,
          selectedDestinationTaskChannelId: snapshot.destination.id,
          snapshot,
          fingerprint: hashTaskStatePayload(draftIdentity(input, snapshot)),
          confirmationCopyVersion: COPY_VERSION,
          expiresAt: dbNowPlus(sql`interval '15 minutes'`),
        })
        .returning();
      if (!request) fail();
      await tx.insert(slackCanvasPublicationDocuments).values(
        snapshot.documents.map((document) => ({
          requestId: request.id,
          accountId: row.accountId,
          hostTaskId: input.taskId,
          actorUserId: snapshot.surface.actorUserId,
          documentId: document.documentId,
          documentProjectId: document.documentProjectId,
          documentOwnerTaskId: document.documentOwnerTaskId,
          lineageId: document.lineageId,
          providerScopeId: document.providerScopeId,
          installation: document.installation,
          destination: snapshot.destination,
          principal: snapshot.principal,
        })),
      );
      created.push(request);
    }
    const choices = [];
    for (const request of created) choices.push(await choice(tx, request));
    return choices;
  },
  async createChoices(db, input) {
    const { row } = await discoverChoices(db, input);
    await refreshCanvasPublicationDestinationNames(
      db,
      { taskId: input.taskId, accountId: row.accountId },
      slackRoutingClientFactory,
    );
    for (let attempt = 0; ; attempt++) {
      const preparation = await this.prepareChoices(db, input);
      try {
        return await db.transaction(async (tx) => {
          await preparation.participants?.beforeAuthority(tx);
          await lockRoutingAuthorityFences(tx, preparation.fences);
          const [task] = await tx
            .select()
            .from(tasks)
            .where(eq(tasks.id, input.taskId))
            .for(TASK_ROW_LOCK);
          if (!task) fail();
          await preparation.participants?.afterAuthority(tx);
          const choices = await this.createChoicesInTransaction(tx, input, preparation.fingerprint);
          await recordHumanTaskActionInEntityMutation(tx, {
            taskId: input.taskId,
            userId: input.authenticatedSurface.actorUserId,
          });
          return choices;
        });
      } catch (error) {
        if (!(error instanceof NormalWorkPreparationChangedError) || attempt >= 2) throw error;
      }
    }
  },
  async prepare(db, input) {
    const request = await requestForAdmission(db, input);
    // A durable original reservation is resumable independently of first-admission TTL/authority.
    return {
      phase: request.consumedAt ? "consumed_resume" : "first_admission",
      fingerprint: request.fingerprint,
      ...(request.consumedAt ? { fences: [] } : await prepareSources(db, [request.snapshot])),
    };
  },
  async authorizeAndConsume(tx, input, options) {
    const read = await requestForAdmission(tx, input);
    const [request] = await tx
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, read.id))
      .for("update");
    if (!request || request.fingerprint !== input.fingerprint)
      throw new SlackCanvasPublicationError("publication_changed");
    if (request.consumedAt) {
      if (
        request.consumedCommandId !== input.commandId ||
        request.consumedActorUserId !== input.actorUserId
      )
        throw new SlackCanvasPublicationError("publication_conflict");
      return;
    }
    if (request.expiresAt <= (await dueWorkTime(tx)))
      throw new SlackCanvasPublicationError("publication_expired");
    const row = await currentAttempt(tx, input);
    if (row.accountId !== request.accountId || row.task.projectId !== request.projectId) fail();
    if (
      hashTaskStatePayload(
        draftIdentity(
          {
            taskId: input.taskId,
            resultId: input.resultId,
            attemptId: input.attemptId,
            authenticatedSurface: request.snapshot.surface,
            requestNonce: request.requestNonce,
          },
          request.snapshot,
        ),
      ) !== request.fingerprint
    )
      throw new SlackCanvasPublicationError("publication_changed");
    await validateSurface(tx, {
      taskId: input.taskId,
      resultId: input.resultId,
      attemptId: input.attemptId,
      authenticatedSurface: request.snapshot.surface,
      requestNonce: request.requestNonce,
    });
    await recheckSlackCanvasPublicationSnapshot(tx, request.snapshot);
    const currentTargets = await documentTargets(
      tx,
      input,
      slackCanvasPublicationAuthorities(request.snapshot)[0] ?? fail(),
      options,
    );
    if (!isDeepStrictEqual(currentTargets, request.snapshot.documents))
      throw new SlackCanvasPublicationError("publication_changed");
    await tx
      .update(slackCanvasPublishRequests)
      .set({
        consumedCommandId: input.commandId,
        consumedActorUserId: input.actorUserId,
        consumedAt: dbNow(),
      })
      .where(eq(slackCanvasPublishRequests.id, request.id));
  },
  async armApplied(tx, input) {
    if (input.publication.provider !== "slack") fail();
    const [request] = await tx
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, input.publication.requestId));
    if (
      !request?.consumedAt ||
      request.taskId !== input.taskId ||
      request.attemptId !== input.attemptId
    )
      fail();
    if (
      input.revisions.length > 1000 ||
      new Set(input.revisions.map((revision) => revision.documentId)).size !==
        input.revisions.length
    )
      fail();
    for (const revision of input.revisions) {
      if (
        !request.snapshot.documents.some(
          (document) =>
            document.documentId === revision.documentId &&
            document.documentProjectId === revision.documentProjectId,
        )
      )
        fail();
      const target =
        request.snapshot.documents.find(
          (document) => document.documentId === revision.documentId,
        ) ?? fail();
      const [proposal] = await tx
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.id, target.proposalId),
            eq(documentProposals.documentId, revision.documentId),
          ),
        );
      if (proposal?.state !== "applied" || proposal.appliedRevisionId !== revision.revisionId)
        fail();
      const [applied] = await tx
        .select({ id: documentRevisions.id })
        .from(documentRevisions)
        .where(
          and(
            eq(documentRevisions.id, revision.revisionId),
            eq(documentRevisions.documentId, revision.documentId),
            eq(documentRevisions.projectId, revision.documentProjectId),
          ),
        );
      if (!applied) fail();
    }
    if (!input.revisions.length) return;
    await tx.insert(canvasSyncRequests).values(
      input.revisions.map((revision) => ({
        documentId: revision.documentId,
        projectId: revision.documentProjectId,
        hostTaskId: input.taskId,
        reason: "publish" as const,
        publicationRequestId: request.id,
        publicationRevisionId: revision.revisionId,
        access: true,
      })),
    );
    await armCanvasSyncDrain(
      tx,
      input.revisions.map((revision) => revision.documentId),
    );
  },
};

let registered = false;
export function registerSlackCanvasPublication(): void {
  if (registered) return;
  registered = true;
  registerResultDocumentPublicationProvider(slackCanvasPublicationProvider);
}
