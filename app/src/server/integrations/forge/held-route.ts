import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { jsonValueSchema } from "@/lib/json-value";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import { integrationInboxDeliveries as deliveries, taskSubscriptions } from "@/server/db/schema";
import { selectHeldForgeRoute } from "../routing/decision";
import { isEligibleUncUser } from "../routing/eligibility";
import { inboundForgeClient } from "../routing/external-failure";
import { RoutingRefusal } from "../routing/settlement-errors";
import { loadEffectiveInboxByDeliveryId } from "../routing/occurrence-preparation";
import type { InboxDelivery, InboxOccurrence } from "../routing/registry";
import type { RoutingStageContext, RoutingPlan } from "../routing/processor";
import type { OwnerRoutingProfile } from "../routing/owner-delivery";
import { forgePayloadSchema, forgeConversationKey } from "./contracts";
import { createForgeRoutingRuntimeClient } from "./runtime-client";
import {
  checkFrozenForgeCandidateRoute,
  checkFrozenForgeDestination,
  frozenForgeDestination,
  remoteRoutingEvidence,
} from "./remote-routing";
import { resolveForgeIdentity, FORGE_WITNESS_TTL_MS } from "./sender";

export function proofDigest(value: object) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalJson(jsonValueSchema.parse(JSON.parse(JSON.stringify(value))))))
    .digest("hex");
}
export function claimProof(c: typeof taskSubscriptions.$inferSelect) {
  return proofDigest([
    c.id,
    c.accountId,
    c.taskId,
    c.projectId,
    c.projectSubscriptionId,
    c.loopId,
    c.loopRevisionId,
    c.purpose,
    c.followupRow,
    c.keyScope,
    c.key,
    c.channelId,
    c.generation,
    c.acceptance,
    c.triggerProvider,
    c.triggerConnectionKey,
    c.triggerEventTypes,
  ]);
}
function refuse(): never {
  throw new RoutingRefusal("destination_access_revoked");
}
export function heldTarget(i: InboxOccurrence, projectId: string) {
  const e = remoteRoutingEvidence(i);
  const a = e && frozenForgeDestination(e, projectId);
  const p = forgePayloadSchema.safeParse(i.payload).data;
  if (
    !e ||
    !a ||
    !p ||
    !("target" in p) ||
    p.repository.id !== a.repository.id ||
    p.repository.host !== a.repository.host ||
    forgeConversationKey(a.repository, p.target) !== i.conversationKey
  )
    refuse();
  return {
    host: a.repository.host,
    repoId: a.repository.id,
    repoPath: a.repository.fullPath,
    connectionKey: i.connectionKey,
    authority: a,
    sourceAuthority: e.authority,
    targetKind: p.target.kind,
    number: p.target.number,
    confidential: p.confidential,
  };
}
// Rearming ends hold eligibility, not the persisted key's per-delivery identity.
export function hasHeldRouteKey(d: InboxDelivery) {
  return !!d.identityKey?.startsWith("forge-hold:");
}
export function isHeldRoute(d: InboxDelivery) {
  return hasHeldRouteKey(d) && !d.inputRearmedAt;
}
export async function assertHoldTime(tx: Tx, d: InboxDelivery) {
  if (
    !d.identityExpiresAt ||
    !(
      await tx.execute<{ ok: boolean }>(
        sql`select clock_timestamp() < ${d.identityExpiresAt.toISOString()}::timestamptz as ok`,
      )
    ).rows[0]?.ok
  )
    throw new RoutingRefusal("identity_expired");
}
export async function bindHeldRoute(
  tx: Tx,
  i: InboxOccurrence,
  d: InboxDelivery,
  purpose: "poll" | "authorize" = "authorize",
) {
  const e = remoteRoutingEvidence(i);
  if (
    !e ||
    !d.receiptId ||
    !d.identityExpiresAt ||
    d.inboxId !== i.id ||
    i.parentSubjectKey ||
    i.actor.uncUserId
  )
    refuse();
  const { candidate, revision, taskId, claim } = await selectHeldForgeRoute(tx, d, i, purpose);
  const projectId = revision.projectId;
  const coordinates = heldTarget(i, projectId);
  if (
    "refused" in
    (await checkFrozenForgeDestination(
      tx,
      e,
      {
        projectId,
        subscriptionId: candidate?.subscriptionId ?? claim?.projectSubscriptionId ?? undefined,
      },
      true,
    ))
  )
    refuse();
  if (candidate && "refused" in (await checkFrozenForgeCandidateRoute(tx, i, candidate, true)))
    refuse();
  if (
    revision.runAsUserId &&
    !(await isEligibleUncUser(tx, {
      projectId,
      accountId: i.accountId,
      userId: revision.runAsUserId,
    }))
  )
    refuse();
  const fields = {
    destinationProjectId: projectId,
    selectedSubscriptionId: candidate?.subscriptionId ?? claim?.projectSubscriptionId ?? null,
    selectedLoopId: revision.loopId,
    selectedRevisionId: revision.id,
  };
  const key =
    "forge-hold:" +
    proofDigest([
      d.id,
      d.inboxId,
      d.receiptId,
      d.identityGeneration,
      d.identityExpiresAt,
      i.accountId,
      i.provider,
      i.actor.providerUserId,
      i.occurrenceId,
      i.subjectKey,
      i.conversationKey,
      coordinates,
      e.routing.semanticId,
      e.routing.semanticHash,
      e.routing.owner,
      fields,
      revision.runAsUserId,
      taskId,
      claim && claimProof(claim),
    ]);
  if (
    d.identityKey &&
    (d.identityKey.split(".")[0] !== key ||
      d.destinationProjectId !== projectId ||
      d.selectedRevisionId !== revision.id ||
      d.selectedSubscriptionId !== fields.selectedSubscriptionId)
  )
    refuse();
  const link = await resolveForgeIdentity(tx, e.authority, i.actor.providerUserId, true);
  const linkedKey = link
    ? key + "." + proofDigest([link.providerId, link.id, link.userId, link.updatedAt])
    : null;
  if (
    link &&
    !(await isEligibleUncUser(tx, { accountId: i.accountId, projectId, userId: link.userId }))
  )
    refuse();
  await assertHoldTime(tx, d);
  return { fields, key, linkedKey, coordinates, taskId, claim };
}
export async function prepareHeldPrivacy(db: AppDb, ctx: RoutingStageContext) {
  const d = ctx.delivery;
  if (!isHeldRoute(d) || !d.identityKey || !d.destinationProjectId) return;
  const c = heldTarget(ctx.inbox, d.destinationProjectId);
  const client = inboundForgeClient(db, c.authority, createForgeRoutingRuntimeClient);
  if (!client.getCommentTarget) refuse();
  const checkedAt = Date.now();
  const target = await client.getCommentTarget({
    target: { kind: c.targetKind, number: c.number },
  });
  if (target.confidential !== c.confidential || target.state !== "open" || target.locked) refuse();
  ctx.heldPrivacy = { key: d.identityKey, token: d.claimToken, checkedAt };
}
const accepted = new WeakMap<Tx, Map<string, number>>();
export async function checkHeldWriter(
  tx: Tx,
  ctx: RoutingStageContext,
  actual: RoutingPlan | OwnerRoutingProfile,
) {
  const d = ctx.delivery;
  if (!isHeldRoute(d)) return;
  const proof = ctx.heldPrivacy;
  if (!proof || proof.key !== d.identityKey || proof.token !== d.claimToken) refuse();
  const original = await loadEffectiveInboxByDeliveryId(tx, d.id);
  if (!original) refuse();
  const b = await bindHeldRoute(tx, original, d);
  const owner = "task" in actual ? actual : null;
  if (
    b.linkedKey !== d.identityKey ||
    b.taskId !== (owner?.task.id ?? null) ||
    b.fields.selectedRevisionId !== actual.revision?.id ||
    (actual.candidate?.subscriptionId ?? owner?.claim?.projectSubscriptionId ?? null) !==
      b.fields.selectedSubscriptionId ||
    (b.claim && claimProof(b.claim)) !== (owner?.claim && claimProof(owner.claim))
  )
    refuse();
  const map = accepted.get(tx) ?? new Map<string, number>();
  map.set(d.id, proof.checkedAt);
  accepted.set(tx, map);
}
export async function finishHeldWriter(tx: Tx, d: InboxDelivery) {
  if (!isHeldRoute(d)) return;
  const checked = accepted.get(tx)?.get(d.id);
  if (!checked || Date.now() - checked > FORGE_WITNESS_TTL_MS || Date.now() < checked) refuse();
  const [live] = await tx.select().from(deliveries).where(eq(deliveries.id, d.id));
  if (
    !live ||
    live.identityKey !== d.identityKey ||
    live.identityExpiresAt?.getTime() !== d.identityExpiresAt?.getTime()
  )
    refuse();
  await assertHoldTime(tx, live);
}
