import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationInbox as inbox, tasks } from "@/server/db/schema";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { Tx } from "@/server/task-state/tx";
import { digest } from "@/server/git/legacy-authority";
import { canonicalJson } from "@/server/task-state/effective-launch";
import type { InboxDelivery, InboxOccurrence } from "../routing/registry";
import { RoutingRefusal, RoutingRetry } from "../routing/settlement-errors";
import { forgeReleasePayloadSchema } from "./contracts";
import { forgeRoutingEvidenceSchema, type ForgeRoutingEvidence } from "./remote-ingress-contracts";
import { checkFrozenForgeCandidateRoute, checkFrozenForgeDestination } from "./remote-routing";
import { lockTagRepository, tagOwner } from "./tag-owner";
import { createForgeRoutingRuntimeClient } from "./runtime-client";
import { readTag, sourceLive, verifyWindow } from "./tag-proof";
import { DAY, tagStageSchema, type TagStage } from "./tag-stage";

const fresh = new WeakMap<
  InboxDelivery,
  { token: string; binding: string; head: string; refs: { id: string; hash: string }[] }
>();

async function load(db: AppDb | Tx, e: ForgeRoutingEvidence) {
  const proof = e.routing.tagProof;
  if (!proof) throw new RoutingRefusal("tag_commit_unverified");
  const [row] = await db.select().from(inbox).where(eq(inbox.id, proof.binding));
  const s = tagStageSchema.safeParse(row?.accessTarget.frozen).data;
  const p = forgeReleasePayloadSchema.safeParse(row?.payload).data;
  if (
    !row ||
    !s ||
    !p ||
    s.state !== "admitted" ||
    s.refusal ||
    s.binding !== proof.binding ||
    s.head !== proof.commit ||
    p.headSha !== proof.original ||
    p.tag !== proof.tag ||
    s.owner?.taskId !== e.routing.owner?.taskId ||
    s.owner?.witness !== proof.witness ||
    row.payloadHash !== digest([s.occurrence, canonicalJson(p)])
  )
    throw new RoutingRefusal("tag_commit_unverified");
  return { s, p, proof };
}

async function requireRoute(
  tx: Tx,
  row: InboxOccurrence,
  d: InboxDelivery,
  e: ForgeRoutingEvidence,
  lock = false,
) {
  const projectId = e.routing.owner?.projectId;
  if (!projectId || "refused" in (await checkFrozenForgeDestination(tx, e, { projectId }, lock)))
    throw new RoutingRefusal("destination_access_revoked");
  for (const candidate of d.candidates) {
    if (
      candidate.projectId === projectId &&
      candidate.action === "follow_up" &&
      "ok" in (await checkFrozenForgeCandidateRoute(tx, row, candidate, lock))
    )
      return;
  }
  throw new RoutingRefusal("destination_access_revoked");
}

// Never save the read as a prepared projection. The original follow-up already
// carries H; only this attempt's token may spend a live check.
export async function prepareTagDelivery(db: AppDb, row: InboxOccurrence, d: InboxDelivery) {
  const e = forgeRoutingEvidenceSchema.safeParse(row.accessTarget.frozen).data;
  if (!e?.routing.tagProof) return false;
  fresh.delete(d);
  if (!d.claimToken) throw new RoutingRetry("lost_lease");
  if (d.retryFirstFailedAt && +(await dueWorkTime(db)) >= +d.retryFirstFailedAt + DAY)
    throw new RoutingRefusal("tag_proof_expired");
  const { s, p, proof } = await load(db, e);
  await db.transaction(async (tx) => {
    if (!s.owner || !(await currentPin(tx, s.owner))) throw new RoutingRefusal("owner_changed");
    await requireRoute(tx, row, d, e);
  });
  const result = await readTag(
    db,
    s,
    p,
    createForgeRoutingRuntimeClient,
    AbortSignal.timeout(30000),
  );
  if (
    result.head !== proof.commit ||
    proof.observations.some((r) => !result.refs.some((n) => n.id === r.id && n.hash === r.hash))
  )
    throw new RoutingRefusal("stale_tag");
  fresh.set(d, { token: d.claimToken, binding: s.binding, ...result });
  return true;
}

export async function settleTagDelivery(tx: Tx, row: InboxOccurrence, d: InboxDelivery) {
  const e = forgeRoutingEvidenceSchema.safeParse(row.accessTarget.frozen).data;
  if (!e?.routing.tagProof) return;
  const local = fresh.get(d);
  if (
    !local ||
    local.token !== d.claimToken ||
    local.binding !== e.routing.tagProof.binding ||
    local.head !== e.routing.tagProof.commit
  )
    throw new RoutingRetry("lost_lease");
  const { s, p } = await load(tx, e);
  await requireRoute(tx, row, d, e, true);
  await lockTagRepository(tx, s.repo);
  if (
    !s.owner ||
    !(await sourceLive(tx, s)) ||
    !(await tagOwner(tx, s.target, p.tag, local.head, undefined, s.owner))
  )
    throw new RoutingRefusal("owner_changed");
  await verifyWindow(tx, s, p, local.refs);
  if (!d.claimUntil || d.claimUntil <= (await dueWorkTime(tx)))
    throw new RoutingRetry("lost_lease");
}

export async function retainedTagOwner(tx: Tx, e: ForgeRoutingEvidence, head: string | null) {
  const { s, proof } = await load(tx, e);
  if (
    !s.owner ||
    s.owner.epoch !== e.routing.owner?.codeTargetEpoch ||
    head !== proof.commit ||
    !(await sourceLive(tx, s))
  )
    return { refused: "owner_changed" };
  if (!(await currentPin(tx, s.owner))) return { refused: "owner_changed" };
  return { taskId: s.owner.taskId };
}

async function currentPin(tx: Tx, owner: NonNullable<TagStage["owner"]>) {
  const [task] = await tx
    .select({ remote: tasks.remoteId, epoch: tasks.codeTargetEpoch, project: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, owner.taskId));
  return (
    task?.remote === owner.remoteId &&
    task.project === owner.projectId &&
    task.epoch === owner.epoch
  );
}
