import { createHash } from "node:crypto";
import { assertProjectCoverage } from "@/server/git/remote-connection";
import { forgeAuthorityKind, forgeConnectionKey } from "../forge/contracts";
import {
  forgeRoutingEvidenceSchema,
  type ForgeRoutingEvidence,
} from "../forge/remote-ingress-contracts";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import {
  gateInboundDelivery,
  ensureInboundFailureRegistry,
  inboundObservationNeedsSettlement,
} from "./external-failure";
import { inboundFailureObservationSql } from "./external-failure-sql";
import {
  assertAccountNotDeletingAuthorityHeld,
  assertAccountDeletionAuthorityHeld,
  lockAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import {
  assertNormalWorkProjectAuthorityHeld,
  lockNormalWorkProjects,
  ProjectDeletionStartedError,
} from "@/server/db/normal-work-authority";
import { assertJsonbSafe } from "./jsonb-safe";
import { randomUUID } from "node:crypto";
import { readMutationOrigin } from "./mutation-origin";
import { channelRoutingKey } from "./channels";
import type {
  IntegrationAccessTarget,
  CandidateSnapshot,
  IntegrationScopedKey,
} from "@/server/db/json-types";
import { arrayContains, and, asc, eq, getColumns, isNull, ne, or, sql } from "drizzle-orm";
import { getDb, type AppDb } from "@/server/db/client";
import {
  integrationConnectionDefaults,
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  projectRoutingKeys,
  projectSubscriptions,
  projectLoops,
  projects,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import {
  narrowSenderResolution,
  getAuthorityKind,
  acceptsEventClass,
  getIntegrationProvider,
  scopedKey,
  type AdmissionResult,
  type AdmissionProjectFence,
  type InboxOccurrence,
  type ConnectionIdentity,
  type NormalizedOccurrence,
  type ProcessedAdmissionResult,
} from "./registry";
import { authorizeCapabilityReplay } from "./capabilities";
import { RoutingRetry } from "./settlement";
import { processIntegrationDelivery, wakeIntegrationRouting } from "./processor";
export { wakeIntegrationRouting } from "./processor";

export class IntegrationAdmissionRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Read-only candidate collection shared by admission and preview. */
export async function selectCandidateSnapshot(
  tx: Tx,
  occurrence: NormalizedOccurrence,
  options: {
    lock?: boolean;
    accessTarget?: IntegrationAccessTarget;
    projectFence?: AdmissionProjectFence;
  } = {},
): Promise<{
  createProjectId: string | null;
  candidates: CandidateSnapshot[];
  projectRefusal?: string;
}> {
  if (occurrence.eventClass === "provider_state_fact")
    return { createProjectId: null, candidates: [] };
  const type = getIntegrationProvider(occurrence.provider).eventTypes[occurrence.envelope.type];
  if (!type) throw new IntegrationAdmissionRefused("unsupported_class");
  if (type.routing === "identity_only") return { createProjectId: null, candidates: [] };
  const origin = await readMutationOrigin(tx, occurrence);
  if (origin) return { createProjectId: origin, candidates: [] };
  const kind = getAuthorityKind(type.authorityKind);
  const authorized =
    !occurrence.targetSubscriptionId && kind.eligibleProjects
      ? await kind.eligibleProjects(tx, {
          occurrence,
          lock: options.lock ?? false,
          projectFence: options.projectFence,
        })
      : null;
  if (authorized && "refused" in authorized)
    throw new IntegrationAdmissionRefused(authorized.refused);
  let projectRefusal: string | undefined;
  let createProjectId: string | null = null;
  if (occurrence.targetSubscriptionId) {
    const [subscription] = await tx
      .select()
      .from(projectSubscriptions)
      .where(
        and(
          eq(projectSubscriptions.id, occurrence.targetSubscriptionId),
          eq(projectSubscriptions.accountId, occurrence.accountId),
          eq(projectSubscriptions.provider, occurrence.provider),
          eq(projectSubscriptions.connectionKey, occurrence.connectionKey),
        ),
      )
      .limit(1);
    if (!subscription) throw new IntegrationAdmissionRefused("connection_inactive");
    createProjectId = subscription.projectId;
  } else if (occurrence.explicitProject) {
    const designation = occurrence.explicitProject;
    if (designation.status !== "valid")
      projectRefusal = designation.status === "ambiguous" ? "ambiguous_project" : "invalid_project";
    else if (!authorized || !authorized.includes(designation.projectId))
      projectRefusal = "invalid_project";
    else createProjectId = designation.projectId;
  } else {
    for (const key of occurrence.routingKeys) {
      const [owner] = await tx
        .select()
        .from(projectRoutingKeys)
        .where(
          and(
            eq(projectRoutingKeys.accountId, occurrence.accountId),
            eq(projectRoutingKeys.provider, occurrence.provider),
            eq(projectRoutingKeys.connectionKey, occurrence.connectionKey),
            eq(projectRoutingKeys.routingKey, key.key),
          ),
        )
        .limit(1);
      if (owner && (!authorized || authorized.includes(owner.projectId))) {
        createProjectId = owner.projectId;
        break;
      }
    }
    if (!createProjectId) {
      const [fallback] = await tx
        .select()
        .from(integrationConnectionDefaults)
        .where(
          and(
            eq(integrationConnectionDefaults.accountId, occurrence.accountId),
            eq(integrationConnectionDefaults.provider, occurrence.provider),
            eq(integrationConnectionDefaults.connectionKey, occurrence.connectionKey),
          ),
        )
        .limit(1);
      createProjectId =
        fallback?.defaultProjectId &&
        (!authorized || authorized.includes(fallback.defaultProjectId))
          ? fallback.defaultProjectId
          : null;
    }
    if (!createProjectId && authorized) {
      if (authorized.length === 1) createProjectId = authorized[0] ?? null;
      else if (authorized.length > 1) projectRefusal = "ambiguous_project";
    }
  }
  const rows = await tx
    .select({ subscription: projectSubscriptions, loop: projectLoops })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectSubscriptions.accountId, occurrence.accountId),
        eq(projectSubscriptions.provider, occurrence.provider),
        eq(projectSubscriptions.connectionKey, occurrence.connectionKey),
        arrayContains(projectSubscriptions.eventTypes, [occurrence.envelope.type]),
        isNull(projectLoops.deletedAt),
        occurrence.targetSubscriptionId
          ? eq(projectSubscriptions.id, occurrence.targetSubscriptionId)
          : undefined,
        or(
          eq(projectLoops.action, "follow_up"),
          createProjectId
            ? eq(projectSubscriptions.projectId, createProjectId)
            : options.accessTarget
              ? sql`true`
              : sql`false`,
        ),
      ),
    )
    .orderBy(asc(projectLoops.priority), asc(projectSubscriptions.id));
  const eligible = kind.filterEligibleSubscriptions
    ? new Set(
        await kind.filterEligibleSubscriptions(tx, {
          occurrence,
          subscriptions: rows.map((row) => row.subscription),
        }),
      )
    : null;
  const candidates: CandidateSnapshot[] = [];
  for (const { subscription: s, loop: t } of rows) {
    if (
      (eligible && !eligible.has(s.id)) ||
      (authorized && !authorized.includes(s.projectId)) ||
      !t.currentRevisionId ||
      (s.routingKey && !occurrence.routingKeys.some((key) => key.key === s.routingKey))
    )
      continue;
    if (!createProjectId && t.action === "create") {
      if (!options.accessTarget) continue;
      const access = await kind.checkDestinationAccess(tx, {
        accessTarget: options.accessTarget,
        projectId: s.projectId,
        subscriptionId: s.id,
        actor: occurrence.envelope.actor,
      });
      if ("refused" in access) continue;
    }
    candidates.push({
      subscriptionId: s.id,
      projectId: s.projectId,
      loopId: t.id,
      revisionId: t.currentRevisionId,
      action: t.action,
      priority: t.priority,
      enabled: s.enabled && t.enabled,
    });
  }
  if (
    !createProjectId &&
    !projectRefusal &&
    candidates.some((candidate) => candidate.enabled && candidate.action === "create")
  )
    projectRefusal = "project_required";
  return { createProjectId, candidates, ...(projectRefusal ? { projectRefusal } : {}) };
}

/** Persisted and synthetic occurrences share the same canonical envelope/key boundary. */
export function inboxRowFromOccurrence(
  occurrence: NormalizedOccurrence,
  accessTarget: IntegrationAccessTarget,
): InboxOccurrence {
  return {
    id: randomUUID(),
    accountId: occurrence.accountId,
    provider: occurrence.provider,
    connectionKey: occurrence.connectionKey,
    occurrenceId: occurrence.occurrenceId,
    payloadHash: occurrence.payloadHash,
    eventClass: occurrence.eventClass,
    eventType: occurrence.envelope.type,
    eventSubtype: occurrence.envelope.subtype ?? null,
    subjectKey: occurrence.subjectKey ?? null,
    conversationKey: occurrence.conversationKey ?? null,
    parentSubjectKey: occurrence.parentSubjectKey ?? null,
    subjectRevision: occurrence.subjectRevision ?? null,
    isDelete: occurrence.isDelete ?? false,
    reopenAuthority: occurrence.reopenAuthority ?? true,
    routingKeys: occurrence.routingKeys,
    actor: occurrence.envelope.actor,
    envelope: occurrence.envelope,
    payload: occurrence.payload,
    capabilityTarget: occurrence.capabilityTarget ?? null,
    explicitTarget: occurrence.explicitTarget ?? null,
    attachments: occurrence.attachments ?? null,
    targetSubscriptionId: occurrence.targetSubscriptionId ?? null,
    receivedAt: occurrence.receivedAt,
    createdAt: occurrence.receivedAt,
    accessTarget,
  };
}

export interface AdmissionOccurrenceInput extends Omit<NormalizedOccurrence, "routingKeys"> {
  /** Adapters can supply their normalized namespaces directly. */
  routingKeys?: IntegrationScopedKey[];
  routingKey?: string;
}
export function buildAdmissionOccurrence(input: AdmissionOccurrenceInput): NormalizedOccurrence {
  const { routingKey, ...occurrence } = input;
  const keys = [...(input.routingKeys ?? [])];
  if (routingKey)
    keys.push({ scope: scopedKey(input, "routing", input.envelope.type), key: routingKey });
  const normalized: NormalizedOccurrence = { ...occurrence, routingKeys: keys };
  if (input.routingKeys) return normalized;
  const row = inboxRowFromOccurrence(normalized, { kind: "unadmitted", frozen: null });
  const channel = getIntegrationProvider(input.provider).deriveTriggerChannel?.(row);
  const conversation = channel ? channelRoutingKey(input.accountId, channel) : null;
  if (
    conversation &&
    !keys.some((key) => key.scope === conversation.scope && key.key === conversation.key)
  )
    keys.push(conversation);
  return normalized;
}

const SUBSCRIPTION_BACKLOG_LIMIT = 1000;

/** A targeted subscription refuses new occurrences while this many deliveries are unsettled. */
async function subscriptionBacklogFull(tx: Tx, subscriptionId: string): Promise<boolean> {
  const backlog = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.targetSubscriptionId, subscriptionId),
        ne(integrationInboxDeliveries.status, "settled"),
      ),
    )
    .limit(SUBSCRIPTION_BACKLOG_LIMIT);
  return backlog.length >= SUBSCRIPTION_BACKLOG_LIMIT;
}

/** Admission roots take account authority before provider/subscription owners, including state facts. */
export async function prepareInboxAdmissionAccount(tx: Tx, accountId: string): Promise<void> {
  await lockAccountDeletionAuthority(tx, accountId);
}

export interface BacklogFullRefusal {
  refused: "backlog_full";
}

/** The transport already owns the account; persist the first-bound decision without selecting again. */
export async function admitFrozenForgeOccurrence(
  tx: Tx,
  occurrence: NormalizedOccurrence,
  evidence: ForgeRoutingEvidence,
  liveCandidates: CandidateSnapshot[],
): Promise<{ duplicate: boolean; conflict: boolean; deliveryId?: string }> {
  const { authority, routing } = forgeRoutingEvidenceSchema.parse(evidence);
  assertProjectCoverage(tx, occurrence.accountId, authority.anchor.projectId);
  const account = await assertAccountDeletionAuthorityHeld(tx, occurrence.accountId);
  if (
    account.deletionStartedAt ||
    authority.accountId !== occurrence.accountId ||
    authority.provider !== occurrence.provider ||
    forgeConnectionKey(authority.provider, authority.config) !== occurrence.connectionKey
  )
    throw new IntegrationAdmissionRefused("connection_changed");
  const type = getIntegrationProvider(occurrence.provider).eventTypes[occurrence.envelope.type];
  if (!type || !acceptsEventClass(type, occurrence.eventClass))
    throw new IntegrationAdmissionRefused("unsupported_class");

  const [receipt] = await tx
    .insert(integrationReceipts)
    .values({
      accountId: occurrence.accountId,
      provider: occurrence.provider,
      connectionKey: occurrence.connectionKey,
      occurrenceId: occurrence.occurrenceId,
      payloadHash: occurrence.payloadHash,
      eventClass: occurrence.eventClass,
      subjectKey: occurrence.subjectKey,
      tombstone: occurrence.isDelete ?? false,
    })
    .onConflictDoNothing({
      target: [
        integrationReceipts.accountId,
        integrationReceipts.provider,
        integrationReceipts.connectionKey,
        integrationReceipts.occurrenceId,
      ],
    })
    .returning();
  if (!receipt) {
    const [existing] = await tx
      .select({ payloadHash: integrationReceipts.payloadHash })
      .from(integrationReceipts)
      .where(
        and(
          eq(integrationReceipts.accountId, occurrence.accountId),
          eq(integrationReceipts.provider, occurrence.provider),
          eq(integrationReceipts.connectionKey, occurrence.connectionKey),
          eq(integrationReceipts.occurrenceId, occurrence.occurrenceId),
        ),
      )
      .limit(1);
    const duplicate = existing?.payloadHash === occurrence.payloadHash;
    return { duplicate, conflict: !duplicate };
  }

  const inbox = inboxRowFromOccurrence(occurrence, {
    kind: forgeAuthorityKind(authority.provider),
    frozen: evidence,
  });
  // Server-generated fanout is not a single untrusted payload.
  const { destinations, candidates, ...fixed } = evidence.routing;
  assertJsonbSafe({ ...evidence, routing: fixed });
  for (const entry of destinations) assertJsonbSafe(entry);
  for (const entry of candidates) assertJsonbSafe(entry);
  assertJsonbSafe(inbox.payload);
  assertJsonbSafe(inbox.envelope);
  await tx.insert(integrationInbox).values(inbox);
  const [delivery] = await tx
    .insert(integrationInboxDeliveries)
    .values({
      inboxId: inbox.id,
      accountId: occurrence.accountId,
      receiptId: receipt.id,
      createProjectId: routing.createProjectId,
      candidates: liveCandidates,
      subjectKey: inbox.subjectKey,
      routingTrace: routing.projectRefusal
        ? [{ step: "project_selection", reason: routing.projectRefusal }]
        : [],
      dueAt: dbNow(),
    })
    .returning();
  return { duplicate: false, conflict: false, deliveryId: delivery?.id };
}

/** Source-specific delivery attempts and repository-wide semantic winners have different keys. */
export function forgeRoutingAttemptId(parts: readonly string[]): string {
  return `forge-remote-v1:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;
}

/**
 * Admit one authenticated occurrence and freeze its routing candidates. No project is needed for admission.
 * A full targeted backlog throws `IntegrationAdmissionRefused` unless the caller opts into a returned
 * refusal; that check precedes every admission write, so the transaction stays usable.
 */
export async function admitInboxOccurrence(
  tx: Tx,
  input: NormalizedOccurrence,
  options: { backlogFull: "return" },
): Promise<AdmissionResult | BacklogFullRefusal>;
// Last, so `Parameters`/`ReturnType` consumers see the throwing contract.
export async function admitInboxOccurrence(
  tx: Tx,
  input: NormalizedOccurrence,
  options?: { projectFence?: AdmissionProjectFence },
): Promise<AdmissionResult>;
export async function admitInboxOccurrence(
  tx: Tx,
  input: NormalizedOccurrence,
  options: { backlogFull?: "return"; projectFence?: AdmissionProjectFence } = {},
): Promise<AdmissionResult | BacklogFullRefusal> {
  assertJsonbSafe(JSON.parse(JSON.stringify(input)) as import("@/lib/json-value").JsonValue);
  const account = await assertAccountDeletionAuthorityHeld(tx, input.accountId);
  const occurrence = buildAdmissionOccurrence(input);
  assertJsonbSafe(JSON.parse(JSON.stringify(occurrence)) as import("@/lib/json-value").JsonValue);
  const type = getIntegrationProvider(occurrence.provider).eventTypes[occurrence.envelope.type];
  if (!type || !acceptsEventClass(type, occurrence.eventClass))
    throw new IntegrationAdmissionRefused("unsupported_class");
  const authority = await getAuthorityKind(type.authorityKind).admit(tx, {
    occurrence,
    accountId: occurrence.accountId,
    projectFence: options.projectFence,
  });
  if ("refused" in authority) throw new IntegrationAdmissionRefused(authority.refused);
  assertJsonbSafe(authority.frozen);
  const identity = and(
    eq(integrationReceipts.accountId, occurrence.accountId),
    eq(integrationReceipts.provider, occurrence.provider),
    eq(integrationReceipts.connectionKey, occurrence.connectionKey),
    eq(integrationReceipts.occurrenceId, occurrence.occurrenceId),
  );
  // Serialize absent receipts as well as retries; direct endpoints also serialize their backlog count.
  if (occurrence.targetSubscriptionId)
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${scopedKey(occurrence, "subscription", occurrence.targetSubscriptionId)}, 0))`,
    );
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${scopedKey(occurrence, "receipt", occurrence.occurrenceId)}, 0))`,
  );
  const [existing] = await tx.select().from(integrationReceipts).where(identity).limit(1);
  if (existing) {
    const [delivery] = await tx
      .select({ id: integrationInboxDeliveries.id, inboxId: integrationInboxDeliveries.inboxId })
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.receiptId, existing.id))
      .limit(1);
    const conflict = existing.payloadHash !== occurrence.payloadHash;
    if (!conflict && existing.eventClass === "provider_state_fact" && existing.decision)
      return {
        receiptId: existing.id,
        inboxId: delivery?.inboxId ?? null,
        deliveryId: delivery?.id ?? null,
        duplicate: true,
        conflict: false,
        decision: existing.decision,
        reason: existing.reason,
        taskId: existing.taskId,
        actionResult: existing.actionResult,
      };
    let replayRefusal: string | null = null;
    let replayReceipt = existing;
    if (account.deletionStartedAt !== null && occurrence.eventClass === "capability_press") {
      return {
        receiptId: existing.id,
        inboxId: delivery?.inboxId ?? null,
        deliveryId: delivery?.id ?? null,
        duplicate: !conflict,
        conflict,
        decision: "refused",
        reason: "account_is_being_deleted",
        taskId: null,
        actionResult: null,
      };
    }
    if (
      !conflict &&
      (occurrence.eventClass === "capability_press" ||
        existing.decision === "action" ||
        existing.actionKey !== null)
    ) {
      const [inbox] = delivery?.inboxId
        ? await tx
            .select()
            .from(integrationInbox)
            .where(eq(integrationInbox.id, delivery.inboxId))
            .limit(1)
        : [];
      const authorized =
        occurrence.eventClass === "capability_press"
          ? await authorizeCapabilityReplay(tx, {
              occurrence,
              receipt: existing,
              inbox: inbox ?? null,
              accessTarget: { kind: type.authorityKind, frozen: authority.frozen },
            })
          : { refused: "invalid_capability" };
      if ("refused" in authorized) replayRefusal = authorized.refused;
      else {
        const [current] = await tx
          .select()
          .from(integrationReceipts)
          .where(eq(integrationReceipts.id, existing.id))
          .limit(1);
        if (current)
          replayReceipt = {
            ...current,
            actionResult:
              !("actionResult" in authorized) || authorized.actionResult === undefined
                ? current.actionResult
                : authorized.actionResult,
          };
      }
    }
    return {
      receiptId: existing.id,
      inboxId: delivery?.inboxId ?? null,
      deliveryId: delivery?.id ?? null,
      duplicate: existing.payloadHash === occurrence.payloadHash,
      conflict: existing.payloadHash !== occurrence.payloadHash,
      decision: replayRefusal ? "refused" : replayReceipt.decision,
      reason: replayRefusal ?? replayReceipt.reason,
      taskId:
        replayRefusal ||
        (conflict &&
          (occurrence.eventClass === "capability_press" ||
            existing.decision === "action" ||
            existing.actionKey !== null))
          ? null
          : replayReceipt.taskId,
      actionResult: conflict || replayRefusal ? null : replayReceipt.actionResult,
    };
  }
  // A durable refusal is not new routed work and must not roll back a known provider outcome.
  const refuseDeletion = async (reason: string): Promise<AdmissionResult> => {
    const [receipt] = await tx
      .insert(integrationReceipts)
      .values({
        accountId: occurrence.accountId,
        provider: occurrence.provider,
        connectionKey: occurrence.connectionKey,
        occurrenceId: occurrence.occurrenceId,
        payloadHash: occurrence.payloadHash,
        subjectKey: occurrence.subjectKey,
        eventClass: occurrence.eventClass,
        tombstone: occurrence.isDelete ?? false,
        decision: "refused",
        reason,
      })
      .returning();
    if (!receipt) throw new Error("Receipt insert failed");
    return {
      receiptId: receipt.id,
      inboxId: null,
      deliveryId: null,
      duplicate: false,
      conflict: false,
      decision: "refused",
      reason,
      taskId: null,
    };
  };
  if (account.deletionStartedAt !== null && occurrence.eventClass !== "provider_state_fact")
    return refuseDeletion("account_is_being_deleted");
  const { createProjectId, candidates, projectRefusal } = await selectCandidateSnapshot(
    tx,
    occurrence,
    {
      lock: true,
      projectFence: options.projectFence,
      accessTarget: { kind: type.authorityKind, frozen: authority.frozen },
    },
  );
  if (occurrence.eventClass !== "provider_state_fact") {
    try {
      const ids = [
        ...new Set([
          ...(createProjectId ? [createProjectId] : []),
          ...candidates.map((candidate) => candidate.projectId),
        ]),
      ];
      options.projectFence?.assertHeld(tx, ids);
      await lockNormalWorkProjects(tx, ids);
    } catch (error) {
      if (error instanceof ProjectDeletionStartedError)
        return refuseDeletion("project_is_being_deleted");
      throw error;
    }
  }
  if (
    occurrence.targetSubscriptionId &&
    (await subscriptionBacklogFull(tx, occurrence.targetSubscriptionId))
  ) {
    if (options.backlogFull === "return") return { refused: "backlog_full" };
    throw new IntegrationAdmissionRefused("backlog_full");
  }
  const [receipt] = await tx
    .insert(integrationReceipts)
    .values({
      accountId: occurrence.accountId,
      provider: occurrence.provider,
      connectionKey: occurrence.connectionKey,
      occurrenceId: occurrence.occurrenceId,
      payloadHash: occurrence.payloadHash,
      subjectKey: occurrence.subjectKey,
      eventClass: occurrence.eventClass,
      tombstone: occurrence.isDelete ?? false,
    })
    .returning();
  if (!receipt) throw new Error("Receipt insert failed");
  // Freeze mapped attribution at admission; the dispatcher resolves and rechecks it live.
  let actor = occurrence.envelope.actor;
  if (occurrence.eventClass === "capability_press" && !actor.machine && !actor.isBot) {
    const provider = getIntegrationProvider(occurrence.provider);
    const userId = provider.resolveSender
      ? narrowSenderResolution(
          await provider.resolveSender(
            tx,
            inboxRowFromOccurrence(occurrence, {
              kind: type.authorityKind,
              frozen: authority.frozen,
            }),
          ),
        )
      : actor.uncUserId;
    if (userId && actor.uncUserId === undefined) actor = { ...actor, uncUserId: userId };
  }
  const [inbox] = await tx
    .insert(integrationInbox)
    .values({
      ...occurrence,
      eventType: occurrence.envelope.type,
      eventSubtype: occurrence.envelope.subtype,
      actor,
      envelope: { ...occurrence.envelope, actor },
      accessTarget: { kind: type.authorityKind, frozen: authority.frozen },
    })
    .returning();
  if (!inbox) throw new Error("Inbox insert failed");
  let eventsLoopId: string | null = null;
  if (type.routing === "identity_only" && type.identityEventsLoop) {
    const anchorId = await type.identityEventsLoop(tx, occurrence);
    const [anchor] = anchorId
      ? await tx
          .select({ loop: projectLoops, project: projects })
          .from(projectLoops)
          .innerJoin(projects, eq(projects.id, projectLoops.projectId))
          .where(
            and(
              eq(projectLoops.id, anchorId),
              eq(projects.accountId, inbox.accountId),
              isNull(projectLoops.deletedAt),
            ),
          )
      : [];
    if (anchor) {
      const access = await getAuthorityKind(type.authorityKind).checkDestinationAccess(tx, {
        accessTarget: inbox.accessTarget,
        projectId: anchor.project.id,
        actor: inbox.actor,
      });
      if (!("refused" in access)) eventsLoopId = anchor.loop.id;
    }
  }
  const inserted = tx.$with("inbound_delivery_insert").as(
    tx
      .insert(integrationInboxDeliveries)
      .values({
        inboxId: inbox.id,
        accountId: inbox.accountId,
        receiptId: receipt.id,
        createProjectId,
        candidates,
        eventsLoopId,
        ...(projectRefusal
          ? { routingTrace: [{ step: "project_selection", reason: projectRefusal }] }
          : {}),
        subjectKey: inbox.subjectKey,
        decisionIntakeKey:
          inbox.eventClass === "fresh"
            ? (getIntegrationProvider(inbox.provider).eventTypes[
                inbox.eventType
              ]?.decisionGroup?.key(inbox) ?? null)
            : null,
        dueAt: dbNow(),
      })
      .returning(),
  );
  const [delivery] = await tx
    .with(inserted)
    .select({
      ...getColumns(inserted),
      externalObservation: sql<ReturnType<typeof inboundFailureObservationSql>["_"]["type"]>`(
      SELECT ${inboundFailureObservationSql(sql`${inserted.id}`, false)}
      FROM ${integrationInbox} WHERE ${integrationInbox.id} = ${inbox.id})`,
    })
    .from(inserted);
  if (!delivery) throw new Error("Delivery insert failed");
  ensureInboundFailureRegistry();
  if (inboundObservationNeedsSettlement(delivery.externalObservation))
    await gateInboundDelivery(tx, delivery, inbox, delivery.externalObservation);
  wakeDueWorkJobs(["integration-inbox-delivery"]);
  return {
    inboxId: inbox.id,
    deliveryId: delivery.id,
    receiptId: receipt.id,
    duplicate: false,
    conflict: false,
    decision: null,
    reason: null,
    taskId: null,
  };
}

const RECEIPT_DECISION_POLL_MS = 50;

/**
 * The receipt, re-read until it carries a decision or `deadline` passes. The
 * routing worker can lease a just-admitted delivery before the inline caller
 * processes it; the caller then waits for the worker's decision instead.
 */
async function awaitReceiptDecision(db: AppDb, receiptId: string, deadline: number) {
  for (;;) {
    const [receipt] = await db
      .select()
      .from(integrationReceipts)
      .where(eq(integrationReceipts.id, receiptId))
      .limit(1);
    const remaining = deadline - Date.now();
    if (receipt?.decision || remaining <= 0) return receipt;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(RECEIPT_DECISION_POLL_MS, remaining)),
    );
  }
}

/**
 * Admit and route an occurrence inline. `decisionWaitMs` bounds how long a
 * caller waits for a decision another routing worker owns; without it, an
 * undecided receipt throws `RoutingRetry("delivery_processing")` at once.
 */
export async function admitAndProcessNow(
  occurrence: NormalizedOccurrence,
  db: AppDb = getDb(),
  options: { decisionWaitMs?: number } = {},
): Promise<ProcessedAdmissionResult> {
  const deadline = Date.now() + (options.decisionWaitMs ?? 0);
  const admitted = await db.transaction(async (tx) => {
    await prepareInboxAdmissionAccount(tx, occurrence.accountId);
    return admitInboxOccurrence(tx, occurrence);
  });
  if (admitted.conflict)
    return {
      ...admitted,
      decision: "refused",
      reason: "payload_conflict",
      taskId: null,
      actionResult: null,
    };
  if (
    admitted.duplicate &&
    (occurrence.eventClass === "capability_press" || admitted.reason === "invalid_capability")
  ) {
    if (admitted.decision) return { ...admitted, decision: admitted.decision };
    const replayed = await awaitReceiptDecision(db, admitted.receiptId, deadline);
    if (!replayed?.decision) throw new RoutingRetry("delivery_processing");
    return {
      ...admitted,
      decision: replayed.decision,
      reason: replayed.reason ?? null,
      taskId: replayed.taskId ?? null,
      actionResult: replayed.actionResult,
    };
  }
  if (admitted.deliveryId && !admitted.decision)
    await processIntegrationDelivery(db, admitted.deliveryId);
  wakeIntegrationRouting(db);
  const receipt = await awaitReceiptDecision(db, admitted.receiptId, deadline);
  if (!receipt?.decision) throw new RoutingRetry("delivery_processing");
  return {
    ...admitted,
    decision: receipt.decision,
    reason: receipt.reason ?? null,
    taskId: receipt.taskId ?? null,
    actionResult: receipt.actionResult,
  };
}

export async function setConnectionDefaultProject(
  tx: Tx,
  connection: ConnectionIdentity,
  projectId: string | null,
): Promise<void> {
  if (projectId === null) {
    await tx
      .delete(integrationConnectionDefaults)
      .where(
        and(
          eq(integrationConnectionDefaults.accountId, connection.accountId),
          eq(integrationConnectionDefaults.provider, connection.provider),
          eq(integrationConnectionDefaults.connectionKey, connection.connectionKey),
        ),
      );
    return;
  }
  await assertAccountNotDeletingAuthorityHeld(tx, connection.accountId);
  await assertNormalWorkProjectAuthorityHeld(tx, projectId);
  const [project] = await tx
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, connection.accountId)))
    .limit(1)
    .for("share");
  if (!project) throw new Error("Connection default project is outside the account");
  await tx
    .insert(integrationConnectionDefaults)
    .values({ ...connection, defaultProjectId: projectId })
    .onConflictDoUpdate({
      target: [
        integrationConnectionDefaults.accountId,
        integrationConnectionDefaults.provider,
        integrationConnectionDefaults.connectionKey,
      ],
      set: { defaultProjectId: projectId },
    });
}

export {
  readForgeRepositoryDefaultProject,
  setForgeRepositoryDefaultProject,
} from "./forge-defaults";
