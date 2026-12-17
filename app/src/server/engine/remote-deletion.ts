import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  hardDeletionRequests as requests,
  projects,
  projectHookCleanups as cleanups,
} from "@/server/db/schema";
import { lockRemoteCoverage, type RemoteRef } from "@/server/git/remote-connection";
import {
  cleanup,
  pendingRemoteDependencies,
  residualHookCustody,
} from "@/server/git/remote-lifecycle";
import type { RemoteHookHardDeletion } from "@/server/git/remote-hook-cleanup";
import { HookTeardownPending } from "@/server/git/hook-cleanup";
import type { Tx } from "@/server/task-state/tx";
import { HardDeleteCleanupPending } from "./hard-delete";
import {
  completeHardDeletionRequest,
  createHardDeletionCompletionJob,
  deleteOrAcceptHardDeletion,
  type HardDeletionInput,
  type HardDeletionTarget,
} from "./hard-deletion";

type Row = typeof requests.$inferSelect;
export interface Claim {
  target: HardDeletionTarget;
  requestId: string;
  token: string;
}
type Drain =
  | { kind: "settled" }
  | { kind: "pending"; notBefore: Date | null }
  | { kind: "blocked" };

/** Both ends of every frozen route. Claim cancels proved-unsent work only.
 * Reconciliation is read-only under original authority, never a new send.
 * The owner retains work IDs, leases and witnesses across attempts, and
 * compares them again on settle, including any unresolved hook dispatch. */
export interface RemoteDeletionOwner<Work, Proof> {
  pending(tx: Tx, ref: RemoteRef): Promise<boolean>;
  claim(tx: Tx, claim: Claim): Promise<Work>;
  reconcile(claim: Claim, work: Work): Promise<Proof>;
  settle(tx: Tx, claim: Claim, work: Work, proof: Proof): Promise<Drain>;
  settled(tx: Tx, claim: Claim): Promise<boolean>;
}

async function current(tx: Tx, claim: Claim) {
  const { target, requestId, token } = claim;
  const [request] = await tx
    .select({ id: requests.id })
    .from(requests)
    .where(
      and(
        eq(requests.id, requestId),
        eq(requests.accountId, target.accountId),
        eq(requests.kind, target.kind),
        target.kind === "account"
          ? isNull(requests.projectId)
          : eq(requests.projectId, target.projectId),
        eq(requests.claimToken, token),
        isNull(requests.blockedReason),
        sql`${requests.claimUntil}>clock_timestamp()`,
      ),
    )
    .for("no key update");
  if (!request) throw new HardDeleteCleanupPending();
}

async function checkProject(tx: Tx, target: Extract<HardDeletionTarget, { kind: "project" }>) {
  const [p] = await tx
    .select({ clock: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.id, target.projectId), eq(projects.accountId, target.accountId)))
    .for("no key update");
  if (!p?.clock) throw new HardDeleteCleanupPending();
}

export async function prefix(tx: Tx, claim: Claim, final = false) {
  const { target } = claim;
  const account = await lockRemoteCoverage(tx, target.accountId, { deletionOwned: true });
  if (target.kind === "project") {
    if (account.deletionStartedAt) throw new HardDeleteCleanupPending();
    // In final preparation Canvas must lock provider owners before projects.
    if (!final) await checkProject(tx, target);
  } else {
    if (!account.deletionStartedAt) throw new HardDeleteCleanupPending();
    const [child] = await tx
      .select({ until: requests.claimUntil })
      .from(requests)
      .where(
        and(
          eq(requests.accountId, target.accountId),
          eq(requests.kind, "project"),
          sql`${requests.claimUntil}>clock_timestamp()`,
        ),
      )
      .limit(1);
    if (child) throw new HookTeardownPending(child.until);
  }
  await current(tx, claim);
}

/** @public Only from owner.settle after positive original-authority readback.
 * Absence, an expired lease or an unconfirmed reply is not proof of deletion. */
export async function settleVerifiedHookDeletion(
  tx: Tx,
  claim: Claim,
  snapshot: typeof cleanups.$inferSelect,
) {
  if (
    snapshot.deletionRequestId !== claim.requestId ||
    snapshot.accountId !== claim.target.accountId ||
    !snapshot.remoteId ||
    !snapshot.remoteProjectId ||
    snapshot.remoteProjectId !== snapshot.projectId ||
    (claim.target.kind === "project" && snapshot.projectId !== claim.target.projectId) ||
    snapshot.registrationId ||
    !snapshot.providerDispatchStartedAt ||
    !snapshot.credentialWitness ||
    snapshot.completedAt ||
    (!snapshot.claimToken && snapshot.retryLastError !== "deletion_dispatch_unknown")
  )
    return false;
  await current(tx, claim);
  const [locked] = await tx
    .select()
    .from(cleanups)
    .where(
      and(
        eq(cleanups.id, snapshot.id),
        sql`(greatest(${cleanups.claimUntil}, ${cleanups.providerDispatchLeaseUntil}) > clock_timestamp()) IS NOT TRUE`,
      ),
    )
    .for("update");
  if (!locked || !isDeepStrictEqual(snapshot, locked)) return false;
  await tx
    .update(cleanups)
    .set({
      outcome: "deleted",
      completedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
      claimToken: null,
      claimUntil: null,
      manualBlock: null,
      retryLastError: null,
      dueAt: null,
    })
    .where(eq(cleanups.id, locked.id));
  await current(tx, claim);
  return true;
}

/** @public Isolated admission and completion. No scalar fallback. */
export function createRemoteDeletion<Work, Proof>(
  db: AppDb,
  owner: RemoteDeletionOwner<Work, Proof>,
) {
  for (const key of ["pending", "claim", "reconcile", "settle", "settled"] as const)
    if (typeof owner[key] !== "function") throw new Error("Remote deletion drain is unavailable");

  function bind(target: HardDeletionTarget, token: string): RemoteHookHardDeletion {
    const claim = {
      target,
      token,
      requestId: target.kind === "account" ? target.accountId : target.projectId,
    };
    return {
      deletionClaim: token,
      prefix: (tx) => prefix(tx, claim, true),
      async drain() {
        const work = await db.transaction(async (tx) => {
          await prefix(tx, claim);
          const work = await owner.claim(tx, claim);
          await current(tx, claim);
          return work;
        });
        const proof = await owner.reconcile(claim, work);
        const result = await db.transaction(async (tx) => {
          await prefix(tx, claim);
          const result = await owner.settle(tx, claim, work, proof);
          await current(tx, claim);
          return result;
        });
        if (result.kind === "blocked")
          throw new Error("Remote deletion requires downstream reconciliation");
        if (result.kind === "pending") throw new HookTeardownPending(result.notBefore);
      },
      async teardownForDeletion(db, input) {
        if (
          await db.transaction(async (tx) => {
            await prefix(tx, claim);
            return residualHookCustody(tx, [input.projectId]);
          })
        )
          return { settled: false, notBefore: null };
        return cleanup.teardownForDeletion(db, input);
      },
      async settledForDeletion(tx, ids) {
        if (target.kind === "project") await checkProject(tx, target);
        if (
          (await residualHookCustody(tx, ids)) ||
          !(await cleanup.settledForDeletion(tx, ids)) ||
          (await pendingRemoteDependencies(tx, target.accountId, ids, (tx, ref) =>
            owner.pending(tx, ref),
          )) ||
          !(await owner.settled(tx, claim))
        )
          return false;
        await current(tx, claim);
        return true;
      },
    };
  }
  function resume(row: Row) {
    if (!row.claimToken) throw new HardDeleteCleanupPending();
    return bind(
      row.kind === "project" && row.projectId
        ? { kind: "project", accountId: row.accountId, projectId: row.projectId }
        : { kind: "account", accountId: row.accountId },
      row.claimToken,
    );
  }
  return {
    remove: (input: HardDeletionInput) =>
      deleteOrAcceptHardDeletion(db, input, bind(input.target, randomUUID())),
    complete: (row: Row) => completeHardDeletionRequest(db, row, resume(row)),
    job: createHardDeletionCompletionJob(db, undefined, resume),
  };
}
