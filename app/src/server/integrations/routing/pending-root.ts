import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { claimProof } from "../forge/held-route";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { isStagedForgeDelivery, routingDeliveryLaneSql } from "./delivery-lane";
import { readRoutingProfile } from "./claim-profile";
import { createHash } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { jsonValueSchema } from "@/lib/json-value";
import type { IntegrationScopedKey } from "@/server/db/json-types";
import {
  integrationInbox,
  integrationInboxDeliveries,
  taskChannels,
  projects,
  tasks,
  taskSubscriptions,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { registerPendingRootHold, routeExistingClaims, type PendingRootHoldResult } from "./claims";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import {
  getIntegrationProvider,
  getAuthorityKind,
  readSendAuthorityProof,
  type SendAuthorityProof,
  scopedKey,
  type InboxDelivery,
  type InboxOccurrence,
  type RoutingTask,
  type ConnectionIdentity,
} from "./registry";
import { registerRoutingStage, type RoutingStageContext } from "./processor";
import {
  lockRoutingDelivery,
  RoutingRefusal,
  RoutingRetry,
  settleRoutingDelivery,
} from "./settlement";
import type { AppDb } from "@/server/db/client";

export const PENDING_ROOT_HOLD_MS = 10 * 60_000;
const unresolved = { decision: "ignored", reason: "parent_unresolved" } as const;

/** Confirmation moves the claim out of its canonical pending-marker scope. */
export function isUnconfirmedRootClaim(
  claim: typeof taskSubscriptions.$inferSelect | null | undefined,
): boolean {
  if (claim?.purpose !== "continuation" || !claim.triggerProvider || !claim.triggerConnectionKey)
    return false;
  const connection = {
    accountId: claim.accountId,
    provider: claim.triggerProvider,
    connectionKey: claim.triggerConnectionKey,
  };
  const marker =
    claim.acceptance.pendingRootMarker ??
    (claim.keyScope === scopedKey(connection, "pending-root", claim.key) ? claim.key : null);
  return (
    !!marker &&
    claim.key === marker &&
    claim.keyScope === scopedKey(connection, "pending-root", marker)
  );
}

function conversationScopeMatches(identity: ConnectionIdentity, scope: string): boolean {
  try {
    const value = jsonValueSchema.parse(JSON.parse(scope));
    return (
      Array.isArray(value) &&
      value.length === 5 &&
      value[0] === identity.accountId &&
      value[1] === identity.provider &&
      value[2] === identity.connectionKey &&
      value[3] === "conversation" &&
      typeof value[4] === "string" &&
      scope === scopedKey(identity, "conversation", value[4])
    );
  } catch {
    return false;
  }
}

async function resolvedKey(
  tx: Tx,
  inbox: InboxOccurrence,
  key: string,
  allowUnclaimed: boolean,
): Promise<IntegrationScopedKey | null> {
  const known = inbox.routingKeys.filter((item) => conversationScopeMatches(inbox, item.scope));
  const [first] = known;
  const claims = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.accountId, inbox.accountId),
        eq(taskSubscriptions.triggerProvider, inbox.provider),
        eq(taskSubscriptions.triggerConnectionKey, inbox.connectionKey),
        eq(taskSubscriptions.key, key),
        eq(taskSubscriptions.purpose, "continuation"),
        inArray(taskSubscriptions.status, ["open", "reopenable"]),
      ),
    );
  const scopes = [
    ...new Set(
      claims
        .map((claim) => claim.keyScope)
        .filter((scope) => conversationScopeMatches(inbox, scope)),
    ),
  ];
  if (scopes.length === 1 && scopes[0]) return { scope: scopes[0], key };
  if (
    known.length === 1 &&
    first &&
    ((scopes.length === 0 && allowUnclaimed) || scopes.includes(first.scope))
  )
    return { scope: first.scope, key };
  return null;
}

export async function readPendingRootDisposition(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  marker?: string,
): Promise<
  | { decision: "ignored"; reason: "root_echo" | "parent_unresolved" }
  | { held: true }
  | { resolved: IntegrationScopedKey }
  | { unrelated: true }
> {
  if (
    marker &&
    (inbox.subjectKey === marker || (inbox.ownRootEcho && inbox.parentRootMarker === marker))
  )
    return { decision: "ignored", reason: "root_echo" };
  const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
  const result = (await type?.resolveParentRoot?.(tx, inbox)) ?? { unknown: true };
  if ("unrelated" in result) return result;
  const now = await dueWorkTime(tx);
  const until =
    delivery.holdUntil ?? new Date(delivery.admittedAt.getTime() + PENDING_ROOT_HOLD_MS);
  if (now >= until) return unresolved;
  if ("resolved" in result) {
    const key = await resolvedKey(tx, inbox, result.resolved, marker === undefined);
    return key ? { resolved: key } : unresolved;
  }
  if (!("pending" in result)) return unresolved;
  return { held: true };
}

async function disposition(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  marker?: string,
): Promise<PendingRootHoldResult | { resolved: IntegrationScopedKey } | { unrelated: true }> {
  const result = await readPendingRootDisposition(tx, inbox, delivery, marker);
  if (!("held" in result)) return result;
  const now = await dueWorkTime(tx);
  const until =
    delivery.holdUntil ?? new Date(delivery.admittedAt.getTime() + PENDING_ROOT_HOLD_MS);
  const attempts = delivery.routingTrace.filter((item) => item.step === "pending_root").length;
  const next = new Date(
    Math.min(until.getTime(), now.getTime() + Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6))),
  );
  if (waitsForRemoval(delivery))
    await setInboxRetentionOwner(tx, delivery.inboxId, delivery.taskId);
  await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "held",
      ...(waitsForRemoval(delivery) ? { failureOwnerTaskId: null } : {}),
      holdUntil: until,
      dueAt: next,
      retryNotBefore: next,
      routingTrace: [
        ...delivery.routingTrace.slice(-63),
        { step: "pending_root", reason: "pending" },
      ],
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.claimToken, delivery.claimToken ?? ""),
      ),
    );
  return { held: true };
}

/** The owner-delivery hook already holds authority, task, live-delivery and sorted claim-key locks. */
async function holdClaim(
  tx: Tx,
  input: Parameters<Parameters<typeof registerPendingRootHold>[0]>[1],
): Promise<PendingRootHoldResult> {
  const result = await disposition(tx, input.inbox, input.delivery, input.claim.key);
  if ("resolved" in result) {
    input.inbox.routingKeys = [result.resolved];
    input.inbox.parentSubjectKey = null;
    throw new RoutingRetry("parent_root_resolved");
  }
  return "unrelated" in result ? unresolved : result;
}

/** Replay the canonical root handoff retained on a confirmed held delivery. */
export function readConfirmedRootInbox(
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
): InboxOccurrence {
  const confirmed = delivery.routingTrace.find((item) => item.step === "pending_root_confirmed");
  if (confirmed?.reason) {
    const value = jsonValueSchema.parse(JSON.parse(confirmed.reason));
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.scope === "string" &&
      typeof value.key === "string" &&
      conversationScopeMatches(inbox, value.scope)
    ) {
      return {
        ...inbox,
        routingKeys: [{ scope: value.scope, key: value.key }],
        parentSubjectKey: null,
      };
    }
  }

  return inbox;
}

/** Prepared markers are provider-verified content, scoped again to the posting connection. */
export async function isRoutingRootEcho(db: AppDb | Tx, inbox: InboxOccurrence): Promise<boolean> {
  const marker =
    inbox.ownRootEcho && inbox.parentRootMarker ? inbox.parentRootMarker : inbox.subjectKey;
  if (!marker) return false;
  const rows = await db
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.accountId, inbox.accountId),
        eq(taskSubscriptions.triggerProvider, inbox.provider),
        eq(taskSubscriptions.triggerConnectionKey, inbox.connectionKey),
        or(
          and(
            eq(taskSubscriptions.keyScope, scopedKey(inbox, "pending-root", marker)),
            eq(taskSubscriptions.key, marker),
          ),
          inbox.ownRootEcho && inbox.parentRootMarker
            ? sql`${taskSubscriptions.acceptance}->>'pendingRootMarker' = ${marker}`
            : undefined,
        ),
      ),
    );
  return rows.some(
    (row) =>
      isUnconfirmedRootClaim(row) ||
      (inbox.ownRootEcho && row.acceptance.pendingRootMarker === marker),
  );
}

/** A staged hold has one deadline. Only an authenticated root confirmation can shorten it. */
export async function holdForgeInput(
  tx: Tx,
  delivery: InboxDelivery,
  reason: "parent_unresolved" | "decision_unavailable",
) {
  const until =
    delivery.holdUntil ?? new Date(delivery.admittedAt.getTime() + PENDING_ROOT_HOLD_MS);
  if (until <= (await dueWorkTime(tx))) {
    await settleRoutingDelivery(tx, delivery, "ignored", reason);
    return;
  }
  if (waitsForRemoval(delivery))
    await setInboxRetentionOwner(tx, delivery.inboxId, delivery.taskId);
  await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "held",
      ...(waitsForRemoval(delivery) ? { failureOwnerTaskId: null } : {}),
      reason,
      holdUntil: until,
      dueAt: until,
      retryNotBefore: until,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        eq(integrationInboxDeliveries.claimToken, delivery.claimToken ?? ""),
      ),
    );
}

/** Parent-bearing occurrences cannot fall through to loops while their root is unknown. */
export async function routePendingRoot(db: AppDb, context: RoutingStageContext): Promise<boolean> {
  const { inbox } = context;
  if (isStagedForgeDelivery(inbox)) {
    if (inbox.parentSubjectKey || context.delivery.status === "held") {
      const confirmed = readConfirmedRootInbox(inbox, context.delivery);
      if (
        !confirmed.parentSubjectKey &&
        context.delivery.routingTrace.some((t) => t.step === "pending_root_confirmed")
      ) {
        inbox.routingKeys = confirmed.routingKeys;
        inbox.parentSubjectKey = null;
        if (await routeExistingClaims(db, context)) return true;
        throw new RoutingRefusal("owner_unauthorized");
      }
      await db.transaction(async (tx) =>
        holdForgeInput(tx, await lockRoutingDelivery(tx, context.delivery), "parent_unresolved"),
      );
      return true;
    }
    return routeExistingClaims(db, context);
  }
  const confirmed = readConfirmedRootInbox(inbox, context.delivery);
  inbox.routingKeys = confirmed.routingKeys;
  inbox.parentSubjectKey = confirmed.parentSubjectKey;
  if (
    context.delivery.status === "held" &&
    context.delivery.holdUntil &&
    context.delivery.holdUntil <= (await dueWorkTime(db))
  ) {
    await db.transaction(async (tx) => {
      const live = await lockRoutingDelivery(tx, context.delivery);
      await settleRoutingDelivery(tx, live, "ignored", "parent_unresolved");
    });
    return true;
  }

  if (await isRoutingRootEcho(db, inbox)) {
    await db.transaction(async (tx) => {
      const live = await lockRoutingDelivery(tx, context.delivery);
      await settleRoutingDelivery(tx, live, "ignored", "root_echo");
    });
    return true;
  }
  if (await routeExistingClaims(db, context)) return true;
  if (!inbox.parentSubjectKey) return false;
  const markerKey = {
    scope: scopedKey(inbox, "pending-root", inbox.parentSubjectKey),
    key: inbox.parentSubjectKey,
  };
  if (
    !inbox.routingKeys.some((key) => key.scope === markerKey.scope && key.key === markerKey.key)
  ) {
    inbox.routingKeys = [...inbox.routingKeys, markerKey];
    if (await routeExistingClaims(db, context)) return true;
  }
  const result = await db.transaction(async (tx) => {
    const live = await lockRoutingDelivery(tx, context.delivery);
    const result = await disposition(tx, inbox, live);
    if ("decision" in result) await settleRoutingDelivery(tx, live, result.decision, result.reason);
    return result;
  });
  if ("unrelated" in result) return false;
  if ("resolved" in result) {
    inbox.routingKeys = [result.resolved];
    inbox.parentSubjectKey = null;
    return routeExistingClaims(db, context);
  }
  return true;
}

export interface PendingRootMarker {
  connection: ConnectionIdentity;
  marker: string;
  eventTypes?: string[];
  channelId?: string;
}

/** C2 calls before task locks: authority → task → sorted claim keys. No trigger identity is inferred. */
export async function installPendingRootClaim(tx: Tx, task: RoutingTask, input: PendingRootMarker) {
  const [channel] = input.channelId
    ? await tx
        .select()
        .from(taskChannels)
        .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, task.id)))
        .limit(1)
    : [];
  return installRootClaim(
    tx,
    task,
    input,
    input.channelId ? (channel?.loopRevisionId ?? null) : task.loopRevisionId,
  );
}

/** The destination's outbound authority is already held; inbound authority is not reacquired. */
export async function installPendingRootClaimWithSendAuthority(
  tx: Tx,
  proof: SendAuthorityProof,
  task: RoutingTask,
  input: PendingRootMarker,
) {
  const scope = readSendAuthorityProof(tx, proof);
  if (
    scope.subject !== "task_channel" ||
    scope.channelRow.taskId !== task.id ||
    scope.channelRow.id !== input.channelId ||
    scope.projectId !== task.projectId ||
    JSON.stringify(scope.outboxRow.destination.connection) !== JSON.stringify(input.connection)
  )
    throw new RoutingRefusal("pending_root_connection_mismatch");
  return installRootClaim(tx, task, input, scope.channelRow.loopRevisionId, proof);
}

async function installRootClaim(
  tx: Tx,
  task: RoutingTask,
  input: PendingRootMarker,
  loopRevisionId: string | null,
  sendProof?: SendAuthorityProof,
) {
  const { connection: identity, marker } = input;
  if (!marker || marker.length > 512 || !loopRevisionId)
    throw new RoutingRefusal("pending_root_profile_missing");
  const [project] = await tx
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project || identity.accountId !== project.accountId)
    throw new RoutingRefusal("pending_root_connection_mismatch");
  const provider = getIntegrationProvider(identity.provider);
  const acceptance = [
    ...new Set(
      input.eventTypes ??
        Object.values(provider.channelKinds ?? {}).flatMap((kind) => kind.replyEventTypes),
    ),
  ];
  const types = acceptance.map((type) => provider.eventTypes[type]);
  const [type] = types;
  if (
    !type ||
    types.some((candidate) => !candidate || candidate.authorityKind !== type.authorityKind)
  )
    throw new RoutingRefusal("pending_root_authority_unknown");
  if (!sendProof) {
    const kind = getAuthorityKind(type.authorityKind);
    const now = await dueWorkTime(tx);
    const authority = await kind.admit(tx, {
      accountId: identity.accountId,
      occurrence: {
        ...identity,
        occurrenceId: marker,
        payloadHash: createHash("sha256").update("{}").digest("hex"),
        eventClass: type.eventClass,
        receivedAt: now,
        routingKeys: [],
        payload: {},
        envelope: {
          provider: identity.provider,
          type: type.type,
          receivedAt: now.toISOString(),
          actor: { providerUserId: "pending-root", isBot: true, machine: true },
          subject: {},
        },
      },
    });
    if ("refused" in authority) throw new RoutingRefusal(authority.refused);
    const access = await kind.lockForDestination(tx, {
      accountId: identity.accountId,
      frozen: authority.frozen,
      projectId: task.projectId,
      stage: "pending_root_install",
    });
    if ("refused" in access) throw new RoutingRefusal(access.refused);
  }
  const [live] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (input.channelId) {
    const [channel] = await tx
      .select()
      .from(taskChannels)
      .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, task.id)));
    if (!channel || channel.status === "closed") throw new RoutingRefusal("channel_closed");
  }
  const revision = await readRoutingProfile(tx, loopRevisionId, task.projectId);
  if (!live || !revision) throw new RoutingRefusal("pending_root_profile_missing");
  const key = { scope: scopedKey(identity, "pending-root", marker), key: marker };
  await lockTaskRoutingKeys(tx, task.id, [key]);
  const [row] = await tx
    .insert(taskSubscriptions)
    .values({
      accountId: project.accountId,
      projectId: task.projectId,
      taskId: task.id,
      loopId: revision.loopId,
      loopRevisionId: revision.id,
      triggerProvider: identity.provider,
      triggerConnectionKey: identity.connectionKey,
      triggerEventTypes: acceptance,
      purpose: "continuation",
      followupRow: "replies",
      keyScope: key.scope,
      key: key.key,
      status: "pending_root",
      channelId: input.channelId,
      acceptance: { eventTypes: acceptance, pendingRootMarker: marker },
    })
    .onConflictDoNothing()
    .returning();
  if (row) return row;
  const [existing] = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.keyScope, key.scope),
        eq(taskSubscriptions.key, key.key),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    )
    .limit(1);
  if (!existing || existing.taskId !== task.id) throw new RoutingRefusal("conversation_claimed");
  return existing;
}

/** The C2 port supplies the same canonical conversation key as channelRoutingKey. */
export async function confirmPendingRoot(
  tx: Tx,
  claimId: string,
  conversationKey: IntegrationScopedKey,
): Promise<void> {
  const [identity] = await tx
    .select()
    .from(taskSubscriptions)
    .where(eq(taskSubscriptions.id, claimId))
    .limit(1);
  if (!identity?.triggerProvider || !identity.triggerConnectionKey)
    throw new RoutingRefusal("pending_root_missing");
  const connection = {
    accountId: identity.accountId,
    provider: identity.triggerProvider,
    connectionKey: identity.triggerConnectionKey,
  };
  if (
    !conversationKey.key ||
    conversationKey.key.length > 512 ||
    !conversationScopeMatches(connection, conversationKey.scope)
  )
    throw new RoutingRefusal("pending_root_connection_mismatch");
  await tx.select().from(tasks).where(eq(tasks.id, identity.taskId)).for(TASK_ROW_LOCK);
  await lockTaskRoutingKeys(tx, identity.taskId, [
    { scope: identity.keyScope, key: identity.key },
    conversationKey,
  ]);
  const [claim] = await tx
    .select()
    .from(taskSubscriptions)
    .where(eq(taskSubscriptions.id, claimId))
    .for("update")
    .limit(1);
  if (!claim) throw new RoutingRefusal("pending_root_missing");
  // A confirmed-key replay requires retained root provenance, not an ordinary conversation claim.
  const marker =
    claim.acceptance.pendingRootMarker ??
    (claim.keyScope === scopedKey(connection, "pending-root", claim.key) ? claim.key : null);
  if (!marker || claim.purpose !== "continuation" || claim.followupRow !== "replies")
    throw new RoutingRefusal("pending_root_missing");
  if (
    claim.acceptance.pendingRootMarker === marker &&
    claim.keyScope === conversationKey.scope &&
    claim.key === conversationKey.key
  )
    return;
  if (claim.key !== marker || claim.keyScope !== scopedKey(connection, "pending-root", marker))
    throw new RoutingRefusal("pending_root_missing");
  const [holder] = await tx
    .select({ id: taskSubscriptions.id })
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.keyScope, conversationKey.scope),
        eq(taskSubscriptions.key, conversationKey.key),
        eq(taskSubscriptions.purpose, "continuation"),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    )
    .limit(1);
  if (claim.status !== "closed" && holder && holder.id !== claim.id)
    throw new RoutingRefusal("conversation_claimed");
  await tx
    .update(taskSubscriptions)
    .set({
      status: claim.status === "pending_root" ? "open" : claim.status,
      keyScope: conversationKey.scope,
      key: conversationKey.key,
      acceptance: { ...claim.acceptance, pendingRootMarker: marker },
    })
    .where(eq(taskSubscriptions.id, claim.id));
  const waiting = await tx
    .select({
      id: integrationInboxDeliveries.id,
      staged: routingDeliveryLaneSql("staged-forge").mapWith(Boolean),
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, connection.accountId),
        eq(integrationInbox.provider, connection.provider),
        eq(integrationInbox.connectionKey, connection.connectionKey),
        eq(integrationInboxDeliveries.status, "held"),
        or(
          routingDeliveryLaneSql("scalar"),
          and(
            eq(integrationInboxDeliveries.reason, "parent_unresolved"),
            eq(integrationInbox.conversationKey, conversationKey.key),
            sql`${integrationInbox.accessTarget}#>>'{frozen,routing,owner,taskId}'=${claim.taskId}`,
          ),
        ),
        or(
          eq(integrationInbox.parentSubjectKey, claim.key),
          sql`${integrationInboxDeliveries.preparedOccurrence}->>'parentRootMarker' = ${claim.key}`,
          sql`${integrationInbox.routingKeys} @> ${JSON.stringify([{ scope: claim.keyScope, key: claim.key }])}::jsonb`,
        ),
      ),
    );
  if (waiting.length) {
    // UPDATE can evaluate its predicate before waiting for a row lock.
    // Take staged locks first so the wake deadline is checked after contention.
    const staged = waiting.filter((row) => row.staged).map((row) => row.id);
    if (staged.length)
      await tx
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .where(inArray(integrationInboxDeliveries.id, staged))
        .orderBy(integrationInboxDeliveries.id)
        .for("update");

    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "pending",
        holdUntil: null,
        dueAt: dbNow(),
        retryNotBefore: null,
        routingTrace: sql`${integrationInboxDeliveries.routingTrace} || case when ${routingDeliveryLaneSql("staged-forge")} then ${JSON.stringify([{ step: "pending_root_confirmed", reason: JSON.stringify({ ...conversationKey, claim: claimProof({ ...claim, keyScope: conversationKey.scope, key: conversationKey.key, acceptance: { ...claim.acceptance, pendingRootMarker: marker } }) }) }])}::jsonb else ${JSON.stringify([{ step: "pending_root_confirmed", reason: JSON.stringify(conversationKey) }])}::jsonb end`,
      })
      .where(
        and(
          eq(integrationInboxDeliveries.status, "held"),
          sql`${integrationInboxDeliveries.holdUntil} > case when ${routingDeliveryLaneSql("staged-forge")} then clock_timestamp() else ${dbNow()} end`,
          inArray(
            integrationInboxDeliveries.id,
            waiting.map((row) => row.id),
          ),
        ),
      );
    wakeDueWorkJobs(["integration-inbox-delivery", "staged-forge-inbox-delivery"]);
  }
}
let registered = false;
export function registerPendingRootRouting(): void {
  if (registered) return;
  registerPendingRootHold(holdClaim);
  registerRoutingStage("claims", routePendingRoot);
  registered = true;
}
