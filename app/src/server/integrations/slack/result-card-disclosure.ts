import { readResultAudienceContext, resultConsentRequired } from "../outbound/result-audience";
import {
  bumpResultCardProjections,
  createDisclosedResultCardProjections,
} from "./result-card-projections";
import { loadCardDocuments } from "./result-card-view";
import { outboundDisplayName } from "../outbound/display-name";
import type { JsonValue } from "@/lib/json-value";
import { and, asc, eq, ne, sql, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  integrationDisclosureGrants,
  resultItems,
  documentProposals,
  documentRevisions,
  projectLoopRevisions,
  projects,
  resultAttempts,
  slackResultCardProjections,
  taskChannels,
  taskResults,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  type ChannelSpec,
  type DisclosureEntity,
  type DisclosureConsentSnapshot,
} from "@/server/db/json-types";
import { matchesTaskChannel } from "../routing/channel-identity";
import {
  getIntegrationProvider,
  registerCapabilityHandler,
  type CapabilityAuthorizationContext,
  type CapabilityContext,
  type CapabilityHandler,
  type AuthorityCheck,
} from "../routing/registry";
import { RoutingRefusal } from "../routing/settlement";
import {
  createDisclosureGrant,
  enqueueDisclosureOutbox,
  revokeDisclosureGrant,
  registerDisclosureRevokeHook,
} from "../outbound/disclosure-grants";
import { OutboxError, markOutboxBearingTx } from "../outbound/errors";
import { dbNow } from "@/server/db/sql-clock";
import { z } from "zod";
import {
  registerResultCardActions,
  resultCardCapabilityAction,
} from "./result-card-action-registry";

export const RESULT_DISCLOSE_KIND = "result.disclose";
export const RESULT_DISCLOSURE_REVOKE_KIND = "result.disclose_revoke";

/** Discovery only: execute re-reads this scope under the dispatcher's task fence. */
export async function readResultDisclosureScope(db: AppDb | Tx, projectionId: string) {
  if (!z.uuid().safeParse(projectionId).success) return null;
  const [source] = await db
    .select({
      projection: slackResultCardProjections,
      accountId: projects.accountId,
      channel: taskChannels,
      task: tasks,
      attempt: resultAttempts,
      result: taskResults,
    })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .innerJoin(tasks, eq(tasks.id, slackResultCardProjections.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(resultAttempts, eq(resultAttempts.id, slackResultCardProjections.attemptId))
    .innerJoin(taskResults, eq(taskResults.id, resultAttempts.resultId))
    .where(eq(slackResultCardProjections.id, projectionId));
  if (
    !source?.task.automaticResultChannelKey ||
    source.task.automaticResultChannelKey !== source.channel.logicalKey ||
    source.task.integrationOriginChannelKey !== source.channel.logicalKey ||
    source.channel.privacy !== "private" ||
    !source.channel.ownerUserId ||
    source.channel.status === "closed" ||
    source.attempt.taskId !== source.task.id ||
    source.channel.taskId !== source.task.id ||
    source.projection.purpose !== "automatic" ||
    source.projection.desiredDeleted ||
    source.attempt.state === "invalidated"
  )
    return null;
  if (!source.task.loopRevisionId)
    return { ...source, ownerUserId: source.channel.ownerUserId, destinations: [], notShared: [] };
  const [revision] = await db
    .select()
    .from(projectLoopRevisions)
    .where(
      and(
        eq(projectLoopRevisions.id, source.task.loopRevisionId),
        eq(projectLoopRevisions.projectId, source.task.projectId),
      ),
    );
  const declared =
    revision?.config.action === "create"
      ? revision.config.channels.filter(
          (channel): channel is ChannelSpec => "provider" in channel && channel.result,
        )
      : [];
  const candidates = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, source.task.id),
        eq(taskChannels.loopRevisionId, source.task.loopRevisionId),
        eq(taskChannels.result, true),
        eq(taskChannels.side, false),
        eq(taskChannels.privacy, "public"),
        ne(taskChannels.status, "closed"),
      ),
    )
    .orderBy(asc(taskChannels.id));
  const audience = await readResultAudienceContext(db, source.task, [source.channel]);
  const attached = candidates.filter(
    (channel) =>
      resultConsentRequired(audience, channel) &&
      declared.some((spec) => matchesTaskChannel(channel, spec)),
  );
  const destinations = attached.filter(isRevocableDisclosureDestination);
  const notShared = attached.filter((channel) => !isRevocableDisclosureDestination(channel));
  return { ...source, ownerUserId: source.channel.ownerUserId, destinations, notShared };
}

/** Only destinations with provider-owned same-message cleanup can receive this disclosure. */
export function isRevocableDisclosureDestination(
  channel: typeof taskChannels.$inferSelect,
): boolean {
  const outbound = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.outbound;
  return (
    outbound?.revocable === true &&
    outbound.postable &&
    outbound.supportedOps.includes("result_card") &&
    outbound.supportedOps.includes("delete") &&
    !!outbound.handlers.delete
  );
}

/** The private source message belongs to one owner; execute still resolves the current actor. */
export function registerResultDisclosureActions(): void {
  registerResultCardActions("result-disclosure", (context) => {
    const disclosure = context.view.disclosure;
    if (!disclosure || disclosure.state === "revoked" || disclosure.state === "excluded") return {};
    return {
      overflow: [
        resultCardCapabilityAction(
          context,
          disclosure.state === "shared" ? RESULT_DISCLOSURE_REVOKE_KIND : RESULT_DISCLOSE_KIND,
          disclosure.state === "shared" ? "Revoke sharing" : "Share result",
        ),
      ],
    };
  });
}

async function readSourceGrant(
  db: AppDb | Tx,
  scope: NonNullable<Awaited<ReturnType<typeof readResultDisclosureScope>>>,
) {
  if (!scope.projection.disclosureGrantId) return null;
  const [grant] = await db
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.id, scope.projection.disclosureGrantId),
        eq(integrationDisclosureGrants.taskId, scope.task.id),
      ),
    );
  return grant &&
    grant.generation === scope.projection.disclosureGeneration &&
    grant.ownerUserId === scope.ownerUserId &&
    grant.sourceChannelId === scope.channel.id &&
    grant.purpose === "result" &&
    grant.target.kind === "result_attempt" &&
    grant.target.id === scope.attempt.id
    ? grant
    : null;
}

async function resultDisclosureExclusion(
  db: AppDb | Tx,
  scope: NonNullable<Awaited<ReturnType<typeof readResultDisclosureScope>>>,
): Promise<string | null> {
  const names: string[] = [];
  for (const channel of scope.notShared) {
    names.push(
      await outboundDisplayName(db, {
        accountId: scope.accountId,
        projectId: scope.task.projectId,
        provider: channel.provider,
        kind: channel.kind,
        coordinates: channel.coordinates,
      }),
    );
  }
  if (!names.length) return null;
  return `Not shared with ${names.join(", ")} (${names.length === 1 ? "it can't" : "they can't"} be withdrawn later).`;
}

export async function resultDisclosureControl(db: AppDb | Tx, projectionId: string) {
  const scope = await readResultDisclosureScope(db, projectionId);
  if (!scope) return null;
  const grant = await readSourceGrant(db, scope);
  if (grant)
    return {
      ownerUserId: scope.ownerUserId,
      state: grant.revokedAt ? ("revoked" as const) : ("shared" as const),
    };
  if (
    scope.projection.disclosureGrantId ||
    scope.result.currentAttemptId !== scope.attempt.id ||
    !["submitted", "accepted"].includes(scope.attempt.state)
  )
    return null;
  if (!scope.destinations.length) {
    const exclusion = await resultDisclosureExclusion(db, scope);
    return exclusion
      ? { ownerUserId: scope.ownerUserId, state: "excluded" as const, exclusion }
      : null;
  }
  return { ownerUserId: scope.ownerUserId, state: "available" as const };
}

async function authorizeResultDisclosure(
  tx: Tx,
  context: CapabilityAuthorizationContext,
  options: { mode: "execute" | "replay" },
): Promise<AuthorityCheck> {
  const scope = await readResultDisclosureScope(tx, context.target.targetId);
  if (
    !scope ||
    context.actor.uncUserId !== scope.ownerUserId ||
    context.actor.machine ||
    context.actor.isBot ||
    context.target.taskId !== scope.task.id ||
    scope.channel.coordinates.installationId !== context.occurrence.connectionKey
  )
    return { refused: "target_unauthorized" };
  const payload = context.occurrence.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.channelId !== scope.channel.coordinates.channel ||
    (scope.channel.coordinates.thread_ts &&
      payload.threadTs !== scope.channel.coordinates.thread_ts)
  )
    return { refused: "target_unauthorized" };
  if (
    context.target.generation > scope.projection.generation ||
    (options.mode === "execute" && context.target.generation !== scope.projection.generation)
  )
    return { refused: "target_stale" };
  const grant = await readSourceGrant(tx, scope);
  if (options.mode === "replay") return { ok: true as const };
  if (context.target.kind === RESULT_DISCLOSURE_REVOKE_KIND)
    return grant && !grant.revokedAt ? { ok: true as const } : { refused: "target_stale" };
  if (
    scope.projection.disclosureGrantId ||
    scope.result.currentAttemptId !== scope.attempt.id ||
    !["submitted", "accepted"].includes(scope.attempt.state) ||
    !scope.destinations.length ||
    scope.destinations.length > 100
  )
    return { refused: "target_stale" };
  return { ok: true as const };
}

async function coveredResultEntities(tx: Tx, attemptId: string): Promise<DisclosureEntity[]> {
  const items = await tx
    .select({ item: resultItems, proposal: documentProposals })
    .from(resultItems)
    .leftJoin(documentProposals, eq(documentProposals.id, resultItems.documentProposalId))
    .where(eq(resultItems.attemptId, attemptId));
  const entities: DisclosureEntity[] = [];
  for (const { item, proposal } of items) {
    if (!item.documentId) continue;
    const revision =
      item.documentRevisionId ??
      proposal?.appliedRevisionId ??
      (item.documentProposalId
        ? `proposal:${item.documentProposalId}`
        : item.providerObservationId
          ? `observation:${item.providerObservationId}`
          : null);
    if (revision) entities.push({ kind: "document", id: item.documentId, revision });
  }
  return entities;
}

async function executeResultDisclosure(tx: Tx, context: CapabilityContext): Promise<JsonValue> {
  const scope = await readResultDisclosureScope(tx, context.target.targetId);
  if (!scope || context.actor.uncUserId !== scope.ownerUserId)
    throw new RoutingRefusal("target_unauthorized");
  if (context.target.kind === RESULT_DISCLOSURE_REVOKE_KIND) {
    const grant = await readSourceGrant(tx, scope);
    if (!grant) throw new RoutingRefusal("target_stale");
    await revokeDisclosureGrant(tx, {
      grantId: grant.id,
      generation: grant.generation,
      ownerUserId: scope.ownerUserId,
    });
    await bumpResultCardProjections(tx, scope.attempt.id);
    return { outcome: "disclosure_revoked" };
  }
  const coveredEntities = await coveredResultEntities(tx, scope.attempt.id);
  const cardDocuments = await loadCardDocuments(tx, scope.attempt.id);
  const documents: DisclosureConsentSnapshot["documents"] = [];
  for (const document of cardDocuments.documents) {
    const entity = coveredEntities.find((entity) => entity.id === document.documentId);
    const [revision] = entity
      ? await tx
          .select({ version: documentRevisions.version })
          .from(documentRevisions)
          .where(
            and(
              eq(documentRevisions.documentId, entity.id),
              eq(documentRevisions.id, entity.revision),
            ),
          )
      : [];
    documents.push({
      documentId: document.documentId,
      title: document.title,
      revision: entity?.revision ?? null,
      version: revision?.version ?? null,
      change: document.change,
      added: document.added,
      removed: document.removed,
    });
  }
  const grant = await createDisclosureGrant(tx, {
    taskId: scope.task.id,
    ownerUserId: scope.ownerUserId,
    sourceChannelId: scope.channel.id,
    generation: 1,
    purpose: "result",
    target: {
      kind: "result_attempt",
      id: scope.attempt.id,
      revision: String(scope.attempt.attemptNumber),
    },
    coveredEntities,
    consentSnapshot: {
      taskTitle: scope.task.title,
      resultSummary: scope.attempt.summary,
      hasDocumentProposals: cardDocuments.hasDocumentProposals,
      documents,
    },
    destinationChannelIds: scope.destinations.map((channel) => channel.id),
    idempotencyKey: `result-disclosure:${scope.projection.id}`,
  });
  markOutboxBearingTx(tx);
  await tx
    .update(slackResultCardProjections)
    .set({
      disclosureGrantId: grant.id,
      disclosureGeneration: grant.generation,
      updatedAt: dbNow(),
    })
    .where(eq(slackResultCardProjections.id, scope.projection.id));
  await createDisclosedResultCardProjections(tx, grant);
  for (const channel of scope.destinations.filter((row) => row.provider !== "slack")) {
    await enqueueDisclosureOutbox(tx, {
      subject: { taskId: scope.task.id, channelId: channel.id },
      op: "result_card",
      payload: {
        op: "result_card",
        phase: "review",
        attemptId: scope.attempt.id,
        text: scope.attempt.summary,
      },
      actor: { kind: "system" },
      idempotencyKey: `result-disclosure:${grant.id}:${channel.id}`,
      disclosure: { grantId: grant.id, generation: grant.generation },
    });
  }
  await bumpResultCardProjections(tx, scope.attempt.id);
  const excluded = await resultDisclosureExclusion(tx, scope);
  return {
    outcome: "result_disclosed",
    confirmation: ["Shared result.", excluded].filter(Boolean).join("\n"),
  };
}

/** Attempt invalidation revokes the exact grant before any channel/projection locks. */
export async function revokeResultDisclosureForAttempt(
  tx: Tx,
  taskId: string,
  attemptId: string,
): Promise<void> {
  const grants = await tx
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.taskId, taskId),
        eq(integrationDisclosureGrants.purpose, "result"),
        sql`${integrationDisclosureGrants.target}->>'id' = ${attemptId}`,
      ),
    );
  for (const grant of grants) {
    if (!grant.revokedAt)
      await revokeDisclosureGrant(tx, {
        grantId: grant.id,
        generation: grant.generation,
        ownerUserId: grant.ownerUserId,
      });
  }
}

let registered = false;
export function registerResultDisclosureCapabilities(): void {
  if (registered) return;
  registered = true;
  registerResultDisclosureActions();
  const handler: CapabilityHandler = {
    async prepare(tx, context) {
      // Read-only discovery, with no grant lock before the dispatcher's task fence.
      await readResultDisclosureScope(tx, context.target.targetId);
      return {};
    },
    authorize: authorizeResultDisclosure,
    execute: executeResultDisclosure,
    afterRollback(_db, _context, error) {
      return Promise.resolve(
        error instanceof OutboxError ? { refused: "disclosure_unavailable" } : undefined,
      );
    },
  };
  registerCapabilityHandler(RESULT_DISCLOSE_KIND, handler);
  registerCapabilityHandler(RESULT_DISCLOSURE_REVOKE_KIND, handler);
  registerDisclosureRevokeHook(async (tx, grant) => {
    if (grant.purpose !== "result") return;
    markOutboxBearingTx(tx);
    await tx
      .update(slackResultCardProjections)
      .set({
        desiredDeleted: true,
        desiredRender: null,
        refreshRequested: false,
        generation: sql`${slackResultCardProjections.generation} + 1`,
        updatedAt: dbNow(),
      })
      .where(
        and(
          eq(slackResultCardProjections.disclosureGrantId, grant.id),
          eq(slackResultCardProjections.purpose, "disclosure"),
          eq(slackResultCardProjections.desiredDeleted, false),
        ),
      );
    await tx
      .update(slackResultCardProjections)
      .set({ refreshRequested: true, updatedAt: dbNow() })
      .where(
        and(
          eq(slackResultCardProjections.disclosureGrantId, grant.id),
          eq(slackResultCardProjections.purpose, "automatic"),
          eq(slackResultCardProjections.desiredDeleted, false),
        ),
      );
  });
}

/** A tombstone accelerates convergence; the grant remains the read-time authority. */
export async function isResultProjectionDisclosureLive(
  db: AppDb | Tx,
  projection: typeof slackResultCardProjections.$inferSelect,
): Promise<boolean> {
  if (projection.purpose !== "disclosure") return true;
  if (!projection.disclosureGrantId || projection.disclosureGeneration === null) return false;
  const [grant] = await db
    .select()
    .from(integrationDisclosureGrants)
    .where(
      and(
        eq(integrationDisclosureGrants.id, projection.disclosureGrantId),
        eq(integrationDisclosureGrants.taskId, projection.taskId),
        eq(integrationDisclosureGrants.generation, projection.disclosureGeneration),
        eq(integrationDisclosureGrants.purpose, "result"),
        isNull(integrationDisclosureGrants.revokedAt),
      ),
    );
  return (
    !!grant &&
    grant.target.kind === "result_attempt" &&
    grant.target.id === projection.attemptId &&
    grant.destinationChannelIds.includes(projection.channelId)
  );
}
