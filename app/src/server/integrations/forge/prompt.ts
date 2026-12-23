import { retainAccessRevision } from "@/server/git/remote-connection";
import { hasRetraction, readHeldOriginal } from "../routing/mutation-origin";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import {
  integrationInboxDeliveries as deliveries,
  integrationOutbox as journal,
  forgeIdentityPrompts as prompts,
} from "@/server/db/schema";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { stagedPrompt } from "../outbound/forge-lane";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import { readSenderLinkingUnavailable } from "../routing/sender-linking";
import type { InboxOccurrence, OutboxRow } from "../routing/registry";
import { loadEffectiveInbox } from "../routing/occurrence-preparation";
import { RoutingRefusal } from "../routing/settlement-errors";
import {
  forgePromptCoordinatesSchema,
  type ForgePromptCoordinates,
  type ForgeProvider,
} from "./contracts";
import { lockRemoteRouting } from "./remote-routing";
import {
  forgeRemoteRef,
  lockForgeRemoteTargets,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import { proofDigest, bindHeldRoute, heldTarget, isHeldRoute } from "./held-route";
import { prepareForgeWriteWitness } from "./sender";
import { createForgeRoutingRuntimeClient } from "./runtime-client";

export function promptMessage(provider: ForgeProvider) {
  return `Sign in to unc with your ${provider === "github" ? "GitHub" : "GitLab"} account to continue: ${resolvePublicOrigin()}/login`;
}

async function promptCoordinates(tx: Tx, id: string, i: InboxOccurrence, read: boolean) {
  await lockRemoteRouting(tx, i);
  const [d] = await tx.select().from(deliveries).where(eq(deliveries.id, id)).for("share");
  if (
    !d?.identityExpiresAt ||
    !d.identityKey ||
    !d.destinationProjectId ||
    !d.receiptId ||
    d.inboxId !== i.id ||
    (!read && !isHeldRoute(d)) ||
    i.actor.isBot ||
    i.actor.machine
  )
    return null;
  const c = heldTarget(i, d.destinationProjectId);
  if (read) {
    await lockForgeRemoteTargets(tx, [
      forgeRemoteRef(c.authority),
      forgeRemoteRef(c.sourceAuthority),
    ]);
    if (
      !(await revalidateForgeRemoteAuthority(tx, c.authority)) ||
      !(await revalidateForgeRemoteAuthority(tx, c.sourceAuthority))
    )
      return null;
  } else {
    if (
      d.status !== "awaiting_identity" ||
      !d.identityHoldActive ||
      (await hasRetraction(tx, { i, d })) ||
      (await readSenderLinkingUnavailable(tx, i))
    )
      return null;
    const binding = await bindHeldRoute(tx, i, d);
    if (binding.linkedKey || binding.key !== d.identityKey) return null;
  }
  retainAccessRevision(tx, c.authority.anchor);
  retainAccessRevision(tx, c.sourceAuthority.anchor);
  const a = c.authority.anchor;
  const credentialKey =
    "forge-remote:" + proofDigest([a.integrationId, a.lifecycleRevision, a.accessRevision, a.slot]);
  return forgePromptCoordinatesSchema.parse({
    ...c,
    prompt: {
      credentialKey,
      holdId: d.id,
      receiptId: d.receiptId,
      key: d.identityKey.split(".")[0],
      sender: i.actor.providerUserId,
      generation: d.identityGeneration,
      expiresAt: d.identityExpiresAt.toISOString(),
    },
  });
}
export async function authorizePrompt(
  tx: Tx,
  row: OutboxRow,
  purpose: "send" | "reconcile" | "enqueue",
  origin?: InboxOccurrence,
): Promise<ForgePromptCoordinates | null> {
  if (
    !row.identityHoldId ||
    row.resendCount !== 0 ||
    row.disclosureGrantId ||
    row.originChannel ||
    row.destination.kind !== "connection_user" ||
    !("op" in row.payload) ||
    row.payload.op !== "identity_prompt" ||
    row.payload.holdId !== row.identityHoldId
  )
    return null;
  try {
    const inbox = origin ?? (await loadIdentityHoldOrigin(tx, row.identityHoldId))?.inbox;
    if (!inbox) return null;
    const c = await promptCoordinates(tx, row.identityHoldId, inbox, purpose === "reconcile");
    if (
      !c ||
      !stagedPrompt({ ...row, destination: { ...row.destination, coordinates: c } }) ||
      !isDeepStrictEqual(row.destination.coordinates, purpose === "enqueue" ? {} : c) ||
      row.accountId !== c.authority.accountId ||
      row.destination.provider !== c.authority.provider ||
      row.destination.connection.connectionKey !== c.connectionKey ||
      row.recipientProviderUserId !== c.prompt.sender
    )
      return null;
    return c;
  } catch (error) {
    if (error instanceof RoutingRefusal) return null;
    throw error;
  }
}
/** Only for fenced, certified non-sends. Never dispose of a possible send. */
export async function promptRetracted(tx: Tx, row: OutboxRow) {
  if (!stagedPrompt(row) || !row.identityHoldId) return false;
  const original = await readHeldOriginal(tx, row.identityHoldId);
  if (!original) return false;
  await lockRemoteRouting(tx, original.i);
  return original.d.reason === "deleted_before_identity" || hasRetraction(tx, original);
}
export async function promptLinkingUnavailable(db: AppDb, row: OutboxRow) {
  if (!stagedPrompt(row) || !row.identityHoldId) return false;
  const hold = await loadIdentityHoldOrigin(db, row.identityHoldId);
  return hold?.status === "awaiting_identity" && readSenderLinkingUnavailable(db, hold.inbox);
}

export async function preparePromptWriter(
  db: AppDb,
  c: ForgePromptCoordinates,
  signal?: AbortSignal,
) {
  const [d] = await db.select().from(deliveries).where(eq(deliveries.id, c.prompt.holdId));
  if (d?.status !== "awaiting_identity" || d.identityKey !== c.prompt.key) return false;
  const i = await loadEffectiveInbox(db, d);
  if (!i) return false;
  const login = i.envelope.subject.actorLogin;
  const witness = await prepareForgeWriteWitness(
    db,
    c.sourceAuthority,
    c.prompt.sender,
    typeof login === "string" ? login : "",
    createForgeRoutingRuntimeClient,
    { signal },
  );
  return witness.canWrite && !witness.link;
}
export async function reservePrompt(tx: Tx, row: OutboxRow) {
  const c = forgePromptCoordinatesSchema.parse(row.destination.coordinates);
  const key = {
    accountId: row.accountId,
    host: c.host,
    repoId: c.repoId,
    targetKind: c.targetKind,
    number: c.number,
    providerUserId: c.prompt.sender,
  };
  await tx
    .insert(prompts)
    .values({ ...key, outboxOpId: row.id, coordinates: c })
    .onConflictDoNothing();
  const [owner] = await tx
    .select()
    .from(prompts)
    .where(
      and(
        eq(prompts.accountId, key.accountId),
        eq(prompts.host, key.host),
        eq(prompts.repoId, key.repoId),
        eq(prompts.targetKind, key.targetKind),
        eq(prompts.number, key.number),
        eq(prompts.providerUserId, key.providerUserId),
      ),
    )
    .for("update");
  if (owner?.state === "sent") return "duplicate";
  return owner?.outboxOpId === row.id &&
    owner.state === "reserved" &&
    isDeepStrictEqual(owner.coordinates, c)
    ? "owned"
    : "wait";
}
export async function supersedePrompt(tx: Tx, row: OutboxRow) {
  if (!stagedPrompt(row)) return;
  await tx
    .delete(prompts)
    .where(and(eq(prompts.outboxOpId, row.id), eq(prompts.state, "reserved")));
  await tx
    .update(journal)
    .set({
      status: "superseded",
      dueAt: null,
      retryAfter: null,
      claimToken: null,
      claimExpiresAt: null,
      reconcileDueAt: null,
      reconcileClaimToken: null,
      reconcileClaimExpiresAt: null,
      providerDispatchStartedAt: null,
      providerDispatchLeaseUntil: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(journal.id, row.id));
}
export async function disposeFailedPrompt(tx: Tx, row: OutboxRow) {
  if (!stagedPrompt(row)) return;
  const [live] = await tx
    .select()
    .from(journal)
    .where(and(eq(journal.id, row.id), eq(journal.status, "failed")))
    .for("update");
  if (live && !live.providerCheckpoint) await supersedePrompt(tx, live);
}
// Scan one ordered page of hold references, including already settled
// prompts. Advance past inactive history even if the whole page is a miss.
const promptPositions = new WeakMap<AppDb, { hold: string; id: string }>();
/** Pending is reachable only before mutation or after a certified non-send. */
export async function sweepInactivePrompts(db: AppDb, limit: number, signal?: AbortSignal) {
  const inactive = sql`${journal.op}='identity_prompt' and ${journal.destination}#>>'{coordinates,authority,mode}'='remote'
 and (${journal.providerCheckpoint} is null or ${journal.providerCheckpoint}->>'stage'='reply_preflight')
 and ${journal.status} in ('pending','failed') and ${journal.claimToken} is null and ${journal.reconcileClaimToken} is null
 and coalesce(${journal.providerDispatchLeaseUntil}<clock_timestamp(),true)
 and (${journal.status}='failed' or ${deliveries.status}<>'awaiting_identity' or ${deliveries.identityExpiresAt}<=clock_timestamp())`;
  const after = promptPositions.get(db);
  const pageSize = 100;
  const { rows } = await db.execute<{ id: string; hold: string; inactive: boolean }>(sql`
    WITH page AS MATERIALIZED (
      SELECT * FROM ${journal}
      WHERE ${
        after
          ? sql`(${journal.identityHoldId},${journal.id}) > (${after.hold}::uuid,${after.id}::uuid)`
          : sql`${journal.identityHoldId} >= '00000000-0000-0000-0000-000000000000'::uuid`
      }
      ORDER BY ${journal.identityHoldId},${journal.id} LIMIT ${pageSize}
    )
    SELECT ${journal.id}, ${journal.identityHoldId} AS hold,
      (SELECT ${inactive} FROM ${deliveries} WHERE ${deliveries.id}=${journal.identityHoldId}) AS inactive
    FROM page AS integration_outbox ORDER BY hold,${journal.id}`);
  if (signal?.aborted) return;
  const ids = rows.filter((row) => row.inactive).slice(0, limit);
  if (ids.length)
    await db.transaction(async (tx) => {
      const locked = await tx
        .select({ row: journal })
        .from(journal)
        .innerJoin(deliveries, eq(deliveries.id, journal.identityHoldId))
        .where(
          and(
            inArray(
              journal.id,
              ids.map((row) => row.id),
            ),
            inactive,
          ),
        )
        .for("update", { skipLocked: true });
      for (const { row } of locked) await supersedePrompt(tx, row);
    });
  if (signal?.aborted || promptPositions.get(db) !== after) return;
  const last =
    ids.length === limit ? ids.at(-1) : rows.length === pageSize ? rows.at(-1) : undefined;
  if (last) promptPositions.set(db, last);
  else promptPositions.delete(db);
}
