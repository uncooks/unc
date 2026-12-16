import {
  lockRemoteRouting,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "../forge/remote-routing";
import { readForgeConversationClaims } from "../forge/remote-routing-owner";
import { routingKeyRank, deriveHolderKeys, type HolderKey } from "./holder-keys";
import { RoutingRefusal, RoutingRetry } from "./settlement";
import { tasks, projects, taskSubscriptions } from "@/server/db/schema";
import { routeToOwner } from "./owner-delivery";
import { readClaimRoutingProfile } from "./claim-profile";
import { selectClaimProfile } from "./decision";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { IntegrationScopedKey } from "@/server/db/json-types";
import type { Tx } from "@/server/task-state/tx";
import { ensureRoutingProviders } from "./providers";

export type PendingRootHoldResult =
  | { decision: import("@/server/db/schema").IntegrationDecision; reason: string | null }
  | { held: true };
export type PendingRootHoldHook = (
  tx: Tx,
  input: {
    inbox: import("./registry").InboxOccurrence;
    delivery: import("./registry").InboxDelivery;
    claim: typeof taskSubscriptions.$inferSelect;
    task: import("./registry").RoutingTask;
  },
) => Promise<PendingRootHoldResult>;
let pendingRootHold: PendingRootHoldHook | undefined;
export function registerPendingRootHold(hook: PendingRootHoldHook): void {
  if (pendingRootHold) throw new Error("Pending-root hold already registered");
  pendingRootHold = hook;
}
/** A held result means the hook persisted its due demand under the live delivery fence. */
export function runPendingRootHold(
  tx: Tx,
  input: Parameters<PendingRootHoldHook>[1],
): Promise<PendingRootHoldResult> {
  ensureRoutingProviders();
  return pendingRootHold
    ? pendingRootHold(tx, input)
    : Promise.resolve({ decision: "refused", reason: "parent_unresolved" });
}

export async function lockRoutingKeys(
  tx: Tx,
  keys: readonly IntegrationScopedKey[],
): Promise<void> {
  const ordered = [
    ...new Set(
      keys.map((key) =>
        JSON.stringify([
          key.scope.startsWith("loop:") ? "dedupe" : "continuation",
          key.scope,
          key.key,
        ]),
      ),
    ),
  ].sort();
  for (const key of ordered)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export async function findRoutingHolder(
  tx: Tx,
  keys: readonly HolderKey[],
  accountId: string,
  inbox?: import("./registry").InboxOccurrence,
) {
  const ordered = [...keys].sort((a, b) =>
    inbox ? routingKeyRank(inbox, a.scope) - routingKeyRank(inbox, b.scope) : 0,
  );
  const found: (typeof taskSubscriptions.$inferSelect)[] = [];
  let winningRank: number | undefined;
  for (const key of ordered) {
    const rank = inbox ? routingKeyRank(inbox, key.scope) : ordered.indexOf(key);
    if (winningRank !== undefined && rank !== winningRank) break;
    const rows = await tx
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.accountId, accountId),
          eq(taskSubscriptions.keyScope, key.scope),
          eq(taskSubscriptions.key, key.key),
          key.loopRevisionId ? eq(taskSubscriptions.loopRevisionId, key.loopRevisionId) : undefined,
          inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
        ),
      );
    if (rows.length) {
      winningRank = rank;
      for (const row of rows)
        if (!found.some((existing) => existing.id === row.id)) found.push(row);
    }
  }
  return found;
}

export async function releaseRoutingClaim(tx: Tx, id: string, reason: string): Promise<void> {
  await tx
    .update(taskSubscriptions)
    .set({
      status: "closed",
      closureReason: reason,
      closedAt: sql`date_trunc('milliseconds', now())`,
    })
    .where(eq(taskSubscriptions.id, id));
}

export async function routeExistingClaims(
  db: import("@/server/db/client").AppDb,
  context: import("./processor").RoutingStageContext,
): Promise<boolean> {
  const evidence = remoteRoutingEvidence(context.inbox);
  if (evidence) {
    const claims = await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, context.inbox);
      const owner = await readFrozenForgeOwner(tx, context.inbox);
      if (owner && "refused" in owner) throw new RoutingRefusal(owner.refused);
      return readForgeConversationClaims(tx, evidence.authority, context.inbox.conversationKey);
    });
    if (claims.length) return routeClaimProfiles(db, context, claims, true);
  }
  const keys = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, context.inbox);
    return deriveHolderKeys(tx, context.inbox);
  });
  const ranks = [...new Set(keys.map((key) => routingKeyRank(context.inbox, key.scope)))].sort(
    (a, b) => a - b,
  );
  for (const rank of ranks) {
    const claims = await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, context.inbox);
      return findRoutingHolder(
        tx,
        keys.filter((key) => routingKeyRank(context.inbox, key.scope) === rank),
        context.inbox.accountId,
        context.inbox,
      );
    });
    if (claims.length && (await routeClaimProfiles(db, context, claims, false))) return true;
  }
  return false;
}

/** Shared frozen claim selection for ordinary delivery and transactional decision drains. */
export async function readRoutingClaimProfile(
  tx: Tx,
  inbox: import("./registry").InboxOccurrence,
  claims: (typeof taskSubscriptions.$inferSelect)[],
  holderFinal: boolean,
): Promise<import("./owner-delivery").OwnerRoutingProfile | null> {
  const { rejected, ambiguous, claim } = selectClaimProfile(claims, inbox);
  if (rejected && !holderFinal) {
    return null;
  }
  if (ambiguous) throw new RoutingRefusal("ambiguous");
  if (!claim) throw new RoutingRetry("holder_changed");
  const [owner] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, claim.taskId), eq(projects.accountId, inbox.accountId)));
  if (!owner) throw new RoutingRefusal("owner_unauthorized");
  const revision = await readClaimRoutingProfile(tx, claim);
  if (!revision) throw new RoutingRefusal("holder_profile_rejects");
  return {
    task: owner.task,
    revision,
    claim,
    holderFinal,
    rejectAcceptance: rejected,
  };
}

async function routeClaimProfiles(
  db: import("@/server/db/client").AppDb,
  context: import("./processor").RoutingStageContext,
  claims: (typeof taskSubscriptions.$inferSelect)[],
  holderFinal: boolean,
): Promise<boolean> {
  const profile = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, context.inbox);
    return readRoutingClaimProfile(tx, context.inbox, claims, holderFinal);
  });
  if (!profile) {
    context.claimFilterMismatch = true;
    return false;
  }
  return routeToOwner(db, context, profile);
}

export async function settleRoutingHolderHandoff(
  db: import("@/server/db/client").AppDb,
  context: import("./processor").RoutingStageContext,
  claimIds: string[],
): Promise<void> {
  const claims = claimIds.length
    ? await db
        .select()
        .from(taskSubscriptions)
        .where(
          and(
            inArray(taskSubscriptions.id, claimIds),
            eq(taskSubscriptions.accountId, context.inbox.accountId),
            inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
          ),
        )
    : [];
  if (!claims.length) throw new RoutingRetry("holder_changed");
  if (!(await routeClaimProfiles(db, context, claims, true))) {
    context.createOnly = true;
    throw new RoutingRetry("holder_released");
  }
}
