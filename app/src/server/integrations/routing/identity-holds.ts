import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import {
  exactTuple,
  remoteInbox,
  remoteInboxIds,
  repairCandidate,
  stagedRepairPage,
} from "./staged-repair";
import { bindHeldRoute, hasHeldRouteKey, isHeldRoute } from "../forge/held-route";
import { RoutingIdentityChanged, RoutingRefusal } from "./settlement-errors";
import { lockRemoteRouting, routingSubjectNamespace } from "../forge/remote-routing";
import { tryRecordOwnedSourceContext } from "./passive-context";
import { isAddressed } from "./address";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import type { AppDb } from "@/server/db/client";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationOutbox,
  integrationReceipts,
  integrationSubjects,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { effectiveInbox, loadEffectiveInbox } from "./occurrence-preparation";
import {
  getIntegrationProvider,
  scopedKey,
  type ConnectionIdentity,
  type InboxDelivery,
  type InboxOccurrence,
} from "./registry";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { enqueueOutboxOp } from "../outbound/enqueue";
import { lockIntegrationSubject } from "./subject-lock";
import { heldDisposition } from "./mutation-origin";
import { readSubject, readOriginalSubjectProjection, subjectWhere } from "./mutations";
import {
  IDENTITY_POLL_MS,
  deferHeldWithdrawal,
  lockRoutingDelivery,
  settleRoutingDelivery,
  RoutingRetry,
} from "./settlement";
import {
  processIntegrationDelivery,
  processStagedForgeDelivery,
  type RoutingStageHook,
} from "./processor";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { readSenderLinkingUnavailable, senderLinkUnavailableReason } from "./sender-linking";
import {
  isStagedForgeDelivery,
  routingDeliveryLaneSql,
  type RoutingDeliveryLane,
} from "./delivery-lane";

export interface IdentityHoldOrigin {
  holdId: string;
  status: InboxDelivery["status"];
  expiresAt: Date | null;
  generation: number;
  connection: ConnectionIdentity;
  senderProviderUserId: string;
  inbox: InboxOccurrence;
}

/** Provider-neutral snapshot; authority and handlers must recheck their own lifecycle fences. */
export async function loadIdentityHoldOrigin(
  db: AppDb | Tx,
  holdId: string,
): Promise<IdentityHoldOrigin | null> {
  const [row] = await db
    .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(eq(integrationInboxDeliveries.id, holdId))
    .limit(1);
  if (!row?.delivery.identityKey) return null;
  // Prompt coordinates remain stable across leader settlement within a generation.
  const [leader] =
    isStagedForgeDelivery(row.inbox) && hasHeldRouteKey(row.delivery)
      ? []
      : await db
          .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(
            and(
              eq(integrationInboxDeliveries.identityKey, row.delivery.identityKey),
              eq(integrationInboxDeliveries.identityGeneration, row.delivery.identityGeneration),
              eq(integrationInboxDeliveries.status, "awaiting_identity"),
            ),
          )
          .orderBy(
            sql`${integrationInboxDeliveries.identityGroupId} IS NULL DESC`,
            asc(integrationInboxDeliveries.id),
          )
          .limit(1);
  const origin = leader ?? row;
  return {
    holdId,
    status: origin.delivery.status,
    expiresAt: origin.delivery.identityExpiresAt,
    generation: origin.delivery.identityGeneration,
    connection: {
      accountId: origin.inbox.accountId,
      provider: origin.inbox.provider,
      connectionKey: origin.inbox.connectionKey,
    },
    senderProviderUserId: origin.inbox.actor.providerUserId,
    inbox: effectiveInbox(origin.inbox, origin.delivery),
  };
}

const HOLD_TTL_MS = 24 * 60 * 60 * 1000;

export function identityHoldKey(
  inbox: ConnectionIdentity & {
    actor: { providerUserId: string };
    conversationKey?: string | null;
    subjectKey?: string | null;
    occurrenceId: string;
    accessTarget?: InboxOccurrence["accessTarget"];
  },
): string {
  const staged = inbox.accessTarget && isStagedForgeDelivery({ accessTarget: inbox.accessTarget });
  return scopedKey(
    inbox,
    staged ? "staged-forge-identity" : "identity",
    JSON.stringify([
      inbox.actor.providerUserId,
      staged
        ? inbox.occurrenceId
        : (inbox.conversationKey ?? inbox.subjectKey ?? inbox.occurrenceId),
    ]),
  );
}

export async function lockIdentityHoldKey(tx: Tx, key: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** Group gate precedes sorted delivery rows, then subject arbitration. */
export async function lockIdentityHoldGroup(
  tx: Tx,
  key: string,
  lane?: RoutingDeliveryLane,
): Promise<InboxDelivery[]> {
  await lockIdentityHoldKey(tx, key);
  const members = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(
      and(eq(integrationInboxDeliveries.identityKey, key), lane && routingDeliveryLaneSql(lane)),
    )
    .orderBy(asc(integrationInboxDeliveries.id))
    .for("update");
  const active = members.filter((row) => row.status === "awaiting_identity");
  for (const generation of new Set(active.map((row) => row.identityGeneration))) {
    const live = active.filter((row) => row.identityGeneration === generation);
    if (live.some((row) => !row.identityGroupId)) continue;
    const leader = live[0];
    if (!leader) continue;
    await tx
      .update(integrationInboxDeliveries)
      .set({ identityGroupId: leader.id })
      .where(
        and(
          eq(integrationInboxDeliveries.identityKey, key),
          eq(integrationInboxDeliveries.identityGeneration, generation),
          lane && routingDeliveryLaneSql(lane),
        ),
      );
    await tx
      .update(integrationInboxDeliveries)
      .set({ identityGroupId: null, dueAt: dbNow() })
      .where(eq(integrationInboxDeliveries.id, leader.id));
    for (const member of members.filter((row) => row.identityGeneration === generation))
      member.identityGroupId = member.id === leader.id ? null : leader.id;
  }
  return members;
}

export async function settleIdentityHeldDelivery(
  tx: Tx,
  delivery: InboxDelivery,
  reason: string,
): Promise<void> {
  if (delivery.identityKey) await lockIdentityHoldGroup(tx, delivery.identityKey);
  await writeIdentitySettlement(tx, delivery, reason, "scalar");
  if (delivery.identityKey) await lockIdentityHoldGroup(tx, delivery.identityKey);
}

// Forge digests bind the delivery ID: no sibling can need leader promotion.
export async function settleStagedHold(tx: Tx, delivery: InboxDelivery, reason: string) {
  if (delivery.identityKey) await lockIdentityHoldKey(tx, delivery.identityKey);
  await writeIdentitySettlement(tx, delivery, reason, "staged-forge");
}

async function writeIdentitySettlement(
  tx: Tx,
  delivery: InboxDelivery,
  reason: string,
  lane: RoutingDeliveryLane,
) {
  const staged = lane === "staged-forge";
  const decision = ["deleted_before_identity", "identity_required_unaddressed"].includes(reason)
    ? "ignored"
    : "refused";
  await tx
    .update(integrationInboxDeliveries)
    .set({
      status: "settled",
      identityHoldActive: false,
      decision,
      reason,
      settledAt: dbNow(),
      dueAt: null,
      claimToken: null,
      claimUntil: null,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, delivery.id),
        staged ? exactTuple(sql`integration_inbox_deliveries`, delivery.id) : undefined,
      ),
    );
  if (delivery.receiptId) {
    const receipt = tx.update(integrationReceipts).set({ decision, reason, updatedAt: dbNow() });
    const id = eq(integrationReceipts.id, delivery.receiptId);
    if (!staged) await receipt.where(id);
    else {
      // A concurrent receipt rewrite can invalidate a physical locator.
      // Never commit a terminal delivery without its matching disposition.
      const [updated] = await receipt
        .where(and(id, exactTuple(sql`integration_receipts`, delivery.receiptId)))
        .returning({ id: integrationReceipts.id });
      if (!updated) throw new RoutingRetry("identity_changed");
    }
  }
}

/** Demand is durable before provider authority is acquired in a separately ordered transaction. */
async function enqueueIdentityPrompt(db: AppDb, holdId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const hold = await loadIdentityHoldOrigin(tx, holdId);
      if (hold?.status !== "awaiting_identity" || !isAddressed(hold.inbox)) return;
      const staged = isStagedForgeDelivery(hold.inbox);
      const [anchor] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(
          staged
            ? exactTuple(sql`integration_inbox_deliveries`, holdId)
            : eq(integrationInboxDeliveries.id, holdId),
        );
      if (!anchor?.identityKey) return;
      // An existing operation retains sent/ambiguous/pending state through promotion.
      const [existing] =
        staged && hasHeldRouteKey(anchor)
          ? await tx
              // Only identity prompts carry a hold ID. Stop on the first
              // greater ID on misses, without walking unrelated prompts.
              .select({
                id: sql<string | null>`CASE WHEN ${integrationOutbox.identityHoldId} = ${holdId}
                  AND ${integrationOutbox.op} = 'identity_prompt' THEN ${integrationOutbox.id} END`,
              })
              .from(integrationOutbox)
              .where(sql`${integrationOutbox.identityHoldId} >= (SELECT ${holdId}::uuid)`)
              .orderBy(asc(integrationOutbox.identityHoldId))
              .limit(1)
          : await tx
              .select({ id: integrationOutbox.id })
              .from(integrationOutbox)
              .innerJoin(
                integrationInboxDeliveries,
                eq(integrationInboxDeliveries.id, integrationOutbox.identityHoldId),
              )
              .where(
                and(
                  eq(integrationInboxDeliveries.identityKey, anchor.identityKey),
                  eq(integrationInboxDeliveries.identityGeneration, hold.generation),
                  eq(integrationOutbox.op, "identity_prompt"),
                ),
              )
              .limit(1);
      if (existing?.id) return;
      await enqueueOutboxOp(tx, {
        subject: {
          kind: "connection_user",
          connection: hold.connection,
          recipientProviderUserId: hold.senderProviderUserId,
          authorization: { identity_hold: holdId },
          originChannel: null,
        },
        op: "identity_prompt",
        payload: { op: "identity_prompt", holdId, reason: "identity_required" },
        actor: { kind: "system" },
        idempotencyKey: `identity-prompt:${createHash("sha256").update(anchor.identityKey).digest("hex")}:${String(hold.generation)}`,
      });
    });
  } catch {
    // The held delivery is the durable demand; its next poll retries prompt publication.
  }
}

/** Reactivate the frozen delivery, never reconstruct candidates or reset its retry budget. */
export async function resumeIdentityHolds(
  db: AppDb,
  connection: ConnectionIdentity,
  providerUserId: string,
  staged?: InboxDelivery,
): Promise<void> {
  if (staged) {
    if (!hasHeldRouteKey(staged) || !staged.identityKey) return;
    // The staged worker owns the transition from awaiting_identity to a linked
    // pending row. Wake the original occurrence without touching its activation,
    // sender witness, lease, retry budget or frozen destination.
    const [armed] = await db
      .update(integrationInboxDeliveries)
      .set({ dueAt: dbNow() })
      .where(
        and(
          eq(integrationInboxDeliveries.id, staged.id),
          eq(integrationInboxDeliveries.inboxId, staged.inboxId),
          eq(integrationInboxDeliveries.identityKey, staged.identityKey),
          eq(integrationInboxDeliveries.status, "awaiting_identity"),
          isNull(integrationInboxDeliveries.claimToken),
          routingDeliveryLaneSql("staged-forge"),
        ),
      )
      .returning({ id: integrationInboxDeliveries.id });
    if (armed) {
      try {
        // Poll the link here; a separately leased worker revalidates it
        // against the original route before accepting it.
        await processStagedForgeDelivery(db, armed.id);
      } finally {
        wakeDueWorkJobs(["staged-forge-inbox-delivery"]);
      }
    }
    return;
  }
  const snapshots = await db
    .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, connection.accountId),
        eq(integrationInbox.provider, connection.provider),
        eq(integrationInbox.connectionKey, connection.connectionKey),
        eq(integrationInboxDeliveries.status, "awaiting_identity"),
        routingDeliveryLaneSql("scalar"),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.admittedAt), asc(integrationInboxDeliveries.id));
  const keys = [
    ...new Set(
      snapshots
        .filter((row) => row.inbox.actor.providerUserId === providerUserId)
        .map((row) => row.delivery.identityKey)
        .filter((key): key is string => key !== null),
    ),
  ].sort();
  const activated: string[] = [];
  for (const key of keys) {
    await db.transaction(async (tx) => {
      const rows = await lockIdentityHoldGroup(tx, key, "scalar");
      const now = await dueWorkTime(tx);
      for (const row of rows.filter((row) => row.status === "awaiting_identity")) {
        const inbox = await loadEffectiveInbox(tx, row);
        if (
          !inbox ||
          inbox.accountId !== connection.accountId ||
          inbox.provider !== connection.provider ||
          inbox.connectionKey !== connection.connectionKey ||
          inbox.actor.providerUserId !== providerUserId
        )
          continue;
        if (row.identityExpiresAt && row.identityExpiresAt <= now) {
          await settleIdentityHeldDelivery(tx, row, "identity_expired");
          continue;
        }
        const sender =
          inbox.actor.uncUserId ??
          (await getIntegrationProvider(inbox.provider).resolveSender?.(tx, inbox));
        if (sender && typeof sender === "object") continue;
        // Null after a mapping removal is context-only on the ordinary admission path.
        await tx
          .update(integrationInboxDeliveries)
          .set({
            status: "pending",
            identityHoldActive: false,
            decision: null,
            reason: null,
            dueAt: dbNow(),
            claimToken: null,
            claimUntil: null,
          })
          .where(eq(integrationInboxDeliveries.id, row.id));
        if (row.receiptId)
          await tx
            .update(integrationReceipts)
            .set({ decision: null, reason: null, updatedAt: dbNow() })
            .where(eq(integrationReceipts.id, row.receiptId));
        activated.push(row.id);
      }
    });
  }
  const order = new Map(snapshots.map((row, i) => [row.delivery.id, i]));
  activated.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  for (const id of activated) await processIntegrationDelivery(db, id);
}

export const routeIdentityHold: RoutingStageHook = async (db, context) => {
  const { inbox, delivery } = context;
  const provider = getIntegrationProvider(inbox.provider);
  const staged = isStagedForgeDelivery(inbox);
  const linkedWait =
    delivery.status === "pending" && isHeldRoute(delivery) && context.senderLinkingUnavailable;
  if (staged && (delivery.status === "awaiting_identity" || linkedWait)) {
    // A staged hold is per occurrence; scalar cohorts never acquire its delivery.
    const prompt = await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      const live = await lockRoutingDelivery(tx, delivery);
      const now = await dueWorkTime(tx);
      if (!live.identityExpiresAt || live.identityExpiresAt <= now) {
        await settleStagedHold(tx, live, "identity_expired");
        return false;
      }
      if (!isAddressed(inbox)) {
        await settleStagedHold(tx, live, "identity_required_unaddressed");
        return false;
      }
      if (!isHeldRoute(live)) throw new RoutingRefusal("destination_access_revoked");
      if (await deferHeldWithdrawal(tx, live, inbox)) return false;
      const binding = await bindHeldRoute(tx, inbox, live, "poll");
      if (linkedWait && binding.linkedKey !== live.identityKey)
        throw new RoutingRefusal("destination_access_revoked");
      if (linkedWait || !binding.linkedKey || (await readSenderLinkingUnavailable(tx, inbox))) {
        await tx
          .update(integrationInboxDeliveries)
          .set({
            dueAt: new Date(
              Math.min(live.identityExpiresAt.getTime(), now.getTime() + IDENTITY_POLL_MS),
            ),
          })
          .where(eq(integrationInboxDeliveries.id, live.id));
        return true;
      }
      await tx
        .update(integrationInboxDeliveries)
        .set({
          status: "pending",
          identityKey: binding.linkedKey,
          identityHoldActive: false,
          decision: null,
          reason: null,
          dueAt: dbNow(),
        })
        .where(eq(integrationInboxDeliveries.id, live.id));
      if (live.receiptId)
        await tx
          .update(integrationReceipts)
          .set({ decision: null, reason: null, updatedAt: dbNow() })
          .where(eq(integrationReceipts.id, live.receiptId));
      return false;
    });

    if (prompt && !linkedWait) await enqueueIdentityPrompt(db, delivery.id);
    return true;
  }
  if (staged && isHeldRoute(delivery)) {
    if (typeof context.senderResolution !== "string") throw new RoutingRefusal("context_only");
    return false;
  }
  if (delivery.status === "awaiting_identity" && !isAddressed(inbox)) {
    await db.transaction(async (tx) => {
      await settleIdentityHeldDelivery(tx, delivery, "identity_required_unaddressed");
    });
    return true;
  }
  if (delivery.status === "awaiting_identity") {
    await resumeIdentityHolds(db, inbox, inbox.actor.providerUserId);
    const [current] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, delivery.id));
    if (current?.status === "awaiting_identity") {
      await enqueueIdentityPrompt(db, current.identityGroupId ?? current.id);
      await db.transaction(async (tx) => {
        await lockIdentityHoldGroup(tx, current.identityKey ?? identityHoldKey(inbox));
        const live = await lockRoutingDelivery(tx, delivery);
        const now = await dueWorkTime(tx);
        await tx
          .update(integrationInboxDeliveries)
          .set({
            dueAt: new Date(
              Math.min(
                live.identityExpiresAt?.getTime() ?? now.getTime(),
                now.getTime() + IDENTITY_POLL_MS,
              ),
            ),
          })
          .where(eq(integrationInboxDeliveries.id, live.id));
      });
    }
    return true;
  }
  if (
    !provider.supportsPendingIdentity ||
    !context.senderResolution ||
    typeof context.senderResolution !== "object" ||
    inbox.actor.machine ||
    inbox.actor.isBot ||
    (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact")
  )
    return false;
  const addressed = isAddressed(inbox);
  if (!addressed && (await tryRecordOwnedSourceContext(db, context))) return true;
  const unavailable =
    context.senderLinkingUnavailable ?? (await readSenderLinkingUnavailable(db, inbox));
  if (!addressed || unavailable) {
    await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      const live = await lockRoutingDelivery(tx, delivery);
      await settleRoutingDelivery(
        tx,
        live,
        "ignored",
        unavailable ? senderLinkUnavailableReason : "identity_required_unaddressed",
      );
    });
    return true;
  }
  const key = identityHoldKey(inbox);
  const holdId = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    if (staged && inbox.subjectKey) {
      const subject = await readSubject(tx, inbox);
      const disposition = await heldDisposition(
        tx,
        inbox,
        delivery.id,
        subject?.canonicalDeliveryId ?? null,
      );
      if (disposition) {
        const live = await lockRoutingDelivery(tx, delivery);
        if (disposition === "duplicate")
          await settleRoutingDelivery(tx, live, "deduped", "forge_semantic_duplicate");
        else await settleRoutingDelivery(tx, live, "ignored", "tombstoned");
        return null;
      }
    }
    const now = await dueWorkTime(tx);
    const defaultExpiry = new Date(now.getTime() + HOLD_TTL_MS);
    // Staged admission locks the provisional occurrence key but persists
    // only the delivery-bound digest from bindHeldRoute.
    const observed = staged
      ? []
      : await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.identityKey, key));
    const observedRoot = observed.find(
      (row) =>
        row.status === "awaiting_identity" &&
        !row.identityGroupId &&
        row.identityExpiresAt &&
        row.identityExpiresAt > now,
    );
    const observedGeneration =
      observedRoot?.identityGeneration ??
      Math.max(0, ...observed.map((row) => row.identityGeneration)) + 1;
    // Provider installation/claim authority precedes the group and delivery locks.
    const armed = await provider.armIdentityPending?.(tx, {
      inbox,
      delivery,
      holdId: observedRoot?.id ?? delivery.id,
      generation: observedGeneration,
      expiresAt: observedRoot?.identityExpiresAt ?? defaultExpiry,
      witness: context.witness,
    });
    if (staged) await lockIdentityHoldKey(tx, key);
    const members = staged ? [] : await lockIdentityHoldGroup(tx, key);
    const live = await lockRoutingDelivery(tx, delivery);
    const sender = inbox.actor.uncUserId ?? (await provider.resolveSender?.(tx, inbox));
    if (!sender || typeof sender === "string") {
      if (staged) throw new RoutingIdentityChanged("identity_changed");
      return null;
    }
    for (const member of members.filter(
      (row) =>
        row.status === "awaiting_identity" && row.identityExpiresAt && row.identityExpiresAt <= now,
    ))
      await settleIdentityHeldDelivery(tx, member, "identity_expired");
    const root = members.find(
      (row) =>
        row.status === "awaiting_identity" &&
        !row.identityGroupId &&
        row.identityExpiresAt &&
        row.identityExpiresAt > now,
    );
    const generation =
      root?.identityGeneration ?? Math.max(0, ...members.map((row) => row.identityGeneration)) + 1;
    if ((root?.id ?? null) !== (observedRoot?.id ?? null) || generation !== observedGeneration)
      throw new RoutingRetry("identity_group_changed");
    const expiresAt =
      root?.identityExpiresAt ??
      new Date(
        Math.min(defaultExpiry.getTime(), armed?.expiresAt?.getTime() ?? defaultExpiry.getTime()),
      );
    const binding = staged
      ? await bindHeldRoute(tx, inbox, {
          ...live,
          identityGeneration: generation,
          identityExpiresAt: expiresAt,
        })
      : null;
    if (inbox.subjectKey) {
      await lockIntegrationSubject(tx, {
        ...inbox,
        connectionKey: routingSubjectNamespace(inbox),
        subjectKey: inbox.subjectKey,
      });
      const [slot] = await tx.select().from(integrationSubjects).where(subjectWhere(inbox));
      const tombstone =
        staged && slot && !slot.taskId
          ? (await readOriginalSubjectProjection(tx, inbox, live.id, slot)).slot.tombstone
          : slot?.tombstone;
      if (tombstone) {
        await settleRoutingDelivery(tx, live, "ignored", "tombstoned");
        return null;
      }
      if (
        (staged && slot?.taskId && slot.canonicalDeliveryId !== live.id) ||
        (!staged && slot?.canonicalDeliveryId && slot.canonicalDeliveryId !== live.id)
      ) {
        await settleRoutingDelivery(tx, live, "ignored", "subject_already_routed");
        return null;
      }
      await tx
        .insert(integrationSubjects)
        .values({
          accountId: inbox.accountId,
          provider: inbox.provider,
          connectionKey: routingSubjectNamespace(inbox),
          subjectKey: inbox.subjectKey,
          canonicalDeliveryId: live.id,
          handoff: "awaiting_identity",
          reopenAuthority: inbox.reopenAuthority,
        })
        .onConflictDoNothing();
      if (!staged || !slot?.canonicalDeliveryId)
        await tx
          .update(integrationSubjects)
          .set({ canonicalDeliveryId: live.id, handoff: "awaiting_identity", updatedAt: dbNow() })
          .where(subjectWhere(inbox));
    }
    await tx
      .update(integrationInboxDeliveries)
      .set({
        status: "awaiting_identity",
        ...(waitsForRemoval(live) ? { failureOwnerTaskId: null } : {}),
        identityHoldActive: true,
        decision: "awaiting_identity",
        ...binding?.fields,
        identityKey: binding?.key ?? key,
        identityGroupId: root?.id ?? null,
        identityGeneration: generation,
        identityExpiresAt: expiresAt,
        dueAt: new Date(Math.min(expiresAt.getTime(), now.getTime() + IDENTITY_POLL_MS)),
      })
      .where(eq(integrationInboxDeliveries.id, live.id));
    if (waitsForRemoval(live)) await setInboxRetentionOwner(tx, live.inboxId, live.taskId);
    if (live.receiptId)
      await tx
        .update(integrationReceipts)
        .set({ decision: "awaiting_identity", reason: null, updatedAt: dbNow() })
        .where(eq(integrationReceipts.id, live.receiptId));
    return root?.id ?? live.id;
  });
  if (holdId) await enqueueIdentityPrompt(db, holdId);
  if (staged) return holdId !== null;
  // A mapping committed before the hold, even if its wake observed no demand.
  await resumeIdentityHolds(db, inbox, inbox.actor.providerUserId);
  const [live] = await db
    .select({ status: integrationInboxDeliveries.status })
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, delivery.id));
  return live?.status === "awaiting_identity" || live?.status === "settled";
};

const openHold = sql`identity_key LIKE 'forge-hold:%' AND status IN ('pending','held','awaiting_identity')
  AND input_rearmed_at IS NULL AND task_id IS NULL AND identity_expires_at IS NOT NULL`;
const expired = sql`${openHold} AND identity_expires_at <= clock_timestamp()`;
const expiryPage = stagedRepairPage({
  table: sql`integration_inbox_deliveries`,
  fields: sql`inbox_id`,
  predicate: sql`${openHold} AND identity_expires_at <= statement_timestamp()`,
  key: "identity_expires_at",
  eligible: sql`page.inbox_id IN (${remoteInboxIds(sql`page`)})`,
});

export async function expireStagedIdentities(db: AppDb, limit: number, signal?: AbortSignal) {
  const d = integrationInboxDeliveries;
  for (const id of await expiryPage(db, Math.min(4, limit), signal))
    await repairCandidate(db, signal, async (tx) => {
      const target = exactTuple(sql`integration_inbox_deliveries`, id);
      const [row] = await tx.select().from(d).where(target);
      if (!row?.identityKey) return;
      const [origin] = await tx
        .select()
        .from(integrationInbox)
        .where(exactTuple(sql`integration_inbox`, row.inboxId));
      if (!origin) return;
      const inbox = effectiveInbox(origin, row);
      if (!isStagedForgeDelivery(inbox)) return;
      await lockRemoteRouting(tx, inbox);
      await lockIdentityHoldKey(tx, row.identityKey);
      const [live] = await tx
        .select()
        .from(d)
        .where(
          and(
            target,
            eq(d.inboxId, row.inboxId),
            eq(d.identityKey, row.identityKey),
            expired,
            remoteInbox(sql`${d.inboxId}`),
          ),
        )
        .for("update", { skipLocked: true });
      if (live) await writeIdentitySettlement(tx, live, "identity_expired", "staged-forge");
    });
}

/** A linked retry can reach preparation before the expiry page reaches its ID. */
export async function expireLeasedHold(db: AppDb, inbox: InboxOccurrence, delivery: InboxDelivery) {
  return db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    if (delivery.identityKey) await lockIdentityHoldKey(tx, delivery.identityKey);
    const live = await lockRoutingDelivery(tx, delivery);
    if (live.identityKey !== delivery.identityKey || live.inboxId !== inbox.id)
      throw new RoutingRetry("identity_changed");
    const target = exactTuple(sql`integration_inbox_deliveries`, live.id);
    const [due] = await tx
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .where(and(target, expired, remoteInbox(sql`${integrationInboxDeliveries.inboxId}`)));
    if (!due) return false;
    await writeIdentitySettlement(tx, live, "identity_expired", "staged-forge");
    return true;
  });
}
