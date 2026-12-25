import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { taskSubscriptions, integrationInboxDeliveries } from "@/server/db/schema";
import { and, asc, eq, or, inArray, type SQL } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { DecisionGroupPolicy, IntegrationDecisionGroup } from "@/server/db/json-types";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { InboxDelivery } from "./registry";
import { assertDecisionGroupLocked } from "./decision-lock";
import { expireRoutingDelivery, RoutingRefusal, RoutingRetry } from "./settlement";
import { lockRoutingKeys, releaseRoutingClaim } from "./claims";
import { armTaskInputMailbox } from "./mailbox";

/** Commit with terminal progress: even a crash before scheduler completion leaves no retry lease. */
export const finishedDecisionGroupDemand = {
  decisionDueAt: null,
  decisionClaimToken: null,
  decisionClaimUntil: null,
  decisionRetryAttempts: 0,
  decisionRetryNotBefore: null,
  decisionRetryLastError: null,
  decisionRetryFirstFailedAt: null,
  decisionRetryGaveUpAt: null,
};

/** The routing destination may resolve a Start-new choice through an ordinary frozen holder. */
export function decisionRoutingOutcome(state: IntegrationDecisionGroup | null | undefined) {
  return state?.holder?.outcome ?? state?.outcome ?? null;
}

export const DEFAULT_DECISION_GROUP_POLICY: DecisionGroupPolicy = {
  durationMs: 24 * 60 * 60 * 1000,
  expiry: "fixed",
  maxMessages: 100,
  maxBytes: 1_000_000,
};

export function initialDecisionGroup(policy: DecisionGroupPolicy): IntegrationDecisionGroup {
  if (
    ![policy.durationMs, policy.maxMessages, policy.maxBytes].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    throw new Error("invalid_decision_policy");
  return {
    phase: "awaiting",
    policy,
    nextSequence: 1,
    drainedThrough: 0,
    runtimeThrough: 0,
    fallbackThrough: 0,
    fallbackRootId: null,
    renderRevision: 1,
    outcome: null,
    actor: null,
    failure: null,
  };
}

export function decisionGroupDeadline(
  policy: DecisionGroupPolicy,
  now: Date,
  previous?: Date | null,
): Date {
  return previous && policy.expiry === "fixed"
    ? previous
    : new Date(now.getTime() + policy.durationMs);
}

/** The lease belongs to the group anchor, not its possibly deleted source message. */
export function assertDecisionGroupLease(root: InboxDelivery, token: string, now: Date): void {
  if (
    root.decisionClaimToken !== token ||
    !root.decisionClaimUntil ||
    root.decisionClaimUntil <= now
  )
    throw new RoutingRetry("decision_lease_lost");
}

export function assertDecisionPredecessor(root: InboxDelivery, member: InboxDelivery): void {
  if (
    !root.decisionState ||
    !member.decisionSequence ||
    member.decisionSequence > root.decisionState.drainedThrough + 1
  )
    throw new RoutingRetry("decision_predecessor_pending");
}

export const decisionMembersWhere = (rootId: string) =>
  or(
    eq(integrationInboxDeliveries.id, rootId),
    eq(integrationInboxDeliveries.decisionGroupId, rootId),
  );

/** Caller acquires the gate before any task or delivery locks. */
export async function lockDecisionMembers(
  tx: Tx,
  root: InboxDelivery,
  options?: { skipLocked: true },
): Promise<InboxDelivery[]> {
  if (!root.decisionKey) throw new RoutingRefusal("decision_missing");
  assertDecisionGroupLocked(tx, root.decisionKey);
  const rows = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(decisionMembersWhere(root.id))
    .orderBy(asc(integrationInboxDeliveries.id))
    .for("update", options);
  const live = rows.find((row) => row.id === root.id);
  // Expiry checks the current cohort and defers when it cannot lock the root.
  if (!live && options?.skipLocked) return [];
  if (
    !live ||
    live.decisionKey !== root.decisionKey ||
    live.decisionGeneration !== root.decisionGeneration
  )
    throw new RoutingRetry("decision_group_changed");
  return rows;
}

/** Advance over removed members without letting a surviving predecessor be skipped. */
export function skipExpiredDecisionSequences(
  state: IntegrationDecisionGroup,
  through: number,
): number {
  const expired = new Set(state.expiredSequences);
  while (expired.has(through + 1)) through++;
  return through;
}

export function advancePastExpiredDecisions(
  state: IntegrationDecisionGroup,
  through: number,
): IntegrationDecisionGroup {
  const drainedThrough = skipExpiredDecisionSequences(state, through);
  return {
    ...state,
    drainedThrough,
    expiredSequences: (state.expiredSequences ?? []).filter((seq) => seq > drainedThrough),
  };
}

/** Advance a group over its settled or explicitly expired prefix. */
export async function advanceDecisionFrontier(tx: Tx, rootId: string): Promise<number> {
  const [root] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, rootId));
  if (!root?.decisionState || !root.decisionKey) throw new RoutingRetry("decision_missing");
  assertDecisionGroupLocked(tx, root.decisionKey);
  const rows = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(decisionMembersWhere(rootId));
  const through = contiguousDecisionFrontier(
    rows,
    root.decisionState.drainedThrough,
    "drained",
    0,
    root.decisionState.expiredSequences,
  );
  const state = advancePastExpiredDecisions(root.decisionState, through);
  await tx
    .update(integrationInboxDeliveries)
    .set({ decisionState: state })
    .where(eq(integrationInboxDeliveries.id, rootId));
  return state.drainedThrough;
}

function withExpiredMembers(state: IntegrationDecisionGroup, members: InboxDelivery[]) {
  return {
    ...state,
    expiredSequences: [
      ...new Set([
        ...(state.expiredSequences ?? []),
        ...members.flatMap((row) =>
          row.decisionSequence && row.decisionSequence > state.drainedThrough
            ? [row.decisionSequence]
            : [],
        ),
      ]),
    ].sort((a, b) => a - b),
  };
}

/** The caller owns the group key, successor tasks and member row locks. */
export async function expireDecisionMember(
  tx: Tx,
  root: InboxDelivery,
  member: InboxDelivery,
  now: SQL,
): Promise<boolean> {
  if (!root.decisionState || !root.decisionKey) return false;
  assertDecisionGroupLocked(tx, root.decisionKey);
  if (!(await expireRoutingDelivery(tx, member, now))) return false;
  const state = advancePastExpiredDecisions(
    withExpiredMembers(root.decisionState, [member]),
    root.decisionState.drainedThrough,
  );
  const rearm = root.decisionDueAt !== null && state.phase !== "awaiting";
  await tx
    .update(integrationInboxDeliveries)
    .set({
      decisionState: state,
      ...(rearm ? { decisionDueAt: dbNow() } : {}),
    })
    .where(eq(integrationInboxDeliveries.id, root.id));
  if (rearm) wakeDueWorkJobs(["integration-decision-group"]);
  return true;
}

export function transferDecisionSubscriptions(
  db: AppDbOrTx,
  rootId: string,
  newRootId: string | null,
) {
  return db
    .update(taskSubscriptions)
    .set({ orderingGroupId: newRootId })
    .where(eq(taskSubscriptions.orderingGroupId, rootId));
}

export function releasableDecisionSubscriptions(db: AppDbOrTx, rootId: string) {
  return db
    .select({ id: taskSubscriptions.id })
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.orderingGroupId, rootId),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    );
}

/** Caller holds the authority, group, surviving tasks, then sorted member rows. */
export async function expireDecisionCohort(
  tx: Tx,
  root: InboxDelivery,
  members: InboxDelivery[],
  owners: ReadonlyMap<string, string | null>,
  now: SQL,
): Promise<string[]> {
  const expired = members.filter((member) => !owners.get(member.id));
  const survivors = members
    .filter((member) => owners.get(member.id))
    .sort((a, b) => a.admittedAt.getTime() - b.admittedAt.getTime() || a.id.localeCompare(b.id));
  for (const member of expired) {
    if (!(await expireRoutingDelivery(tx, member, now)))
      throw new RoutingRetry("decision_member_leased");
  }
  const leader = survivors[0];
  if (root.decisionKey && root.decisionState) {
    assertDecisionGroupLocked(tx, root.decisionKey);
    await lockRoutingKeys(tx, [{ scope: "decision-group", key: root.decisionKey }]);
    if (leader) {
      const state = advancePastExpiredDecisions(
        withExpiredMembers(root.decisionState, expired),
        root.decisionState.drainedThrough,
      );
      // Release the unique group reservation before promoting another root.
      await tx
        .update(integrationInboxDeliveries)
        .set({ decisionReserved: false, decisionState: null, ...finishedDecisionGroupDemand })
        .where(eq(integrationInboxDeliveries.id, root.id));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionGroupId: null,
          decisionKey: root.decisionKey,
          decisionState: state,
          decisionPolicy: root.decisionPolicy,
          decisionReserved: root.decisionReserved,
          decisionGeneration: root.decisionGeneration,
          decisionExpiresAt: root.decisionExpiresAt,
          decisionActivatedAt: root.decisionActivatedAt,
          decisionActivation: root.decisionActivation,
          activationGate: root.activationGate,
          ...finishedDecisionGroupDemand,
          decisionDueAt: root.decisionDueAt,
        })
        .where(eq(integrationInboxDeliveries.id, leader.id));
      if (root.decisionDueAt) wakeDueWorkJobs(["integration-decision-group"]);
      const rest = survivors.slice(1).map((member) => member.id);
      if (rest.length)
        await tx
          .update(integrationInboxDeliveries)
          .set({ decisionGroupId: leader.id })
          .where(inArray(integrationInboxDeliveries.id, rest));
      await transferDecisionSubscriptions(tx, root.id, leader.id);
    } else {
      for (const holder of await releasableDecisionSubscriptions(tx, root.id))
        await releaseRoutingClaim(tx, holder.id, "decision_group_inactive");
      await transferDecisionSubscriptions(tx, root.id, null);
    }
  } else if (root.identityKey && leader) {
    await tx
      .update(integrationInboxDeliveries)
      .set({
        identityGroupId: null,
        ...(leader.status === "awaiting_identity" ? { dueAt: dbNow() } : {}),
      })
      .where(eq(integrationInboxDeliveries.id, leader.id));
    const rest = survivors.slice(1).map((member) => member.id);
    if (rest.length)
      await tx
        .update(integrationInboxDeliveries)
        .set({ identityGroupId: leader.id })
        .where(inArray(integrationInboxDeliveries.id, rest));
  }
  const routedTasks = [
    ...new Set(survivors.flatMap((member) => (member.taskId ? [member.taskId] : []))),
  ].sort();
  for (const taskId of routedTasks) await armTaskInputMailbox(tx, taskId);
  return routedTasks;
}

export async function reserveDecisionSelection(
  tx: Tx,
  root: InboxDelivery,
  outcome: NonNullable<IntegrationDecisionGroup["outcome"]>,
  actor: NonNullable<IntegrationDecisionGroup["actor"]>,
): Promise<InboxDelivery> {
  if (!root.decisionKey) throw new RoutingRefusal("decision_missing");
  assertDecisionGroupLocked(tx, root.decisionKey);
  const state = root.decisionState;
  if (state?.phase !== "awaiting" || !root.decisionReserved)
    throw new RoutingRefusal("stale_generation");
  if (root.decisionExpiresAt && root.decisionExpiresAt <= (await dueWorkTime(tx)))
    throw new RoutingRefusal("decision_expired");
  const [selected] = await tx
    .update(integrationInboxDeliveries)
    .set({
      decisionState: { ...state, phase: "selected", outcome, actor },
      decisionDueAt: await dueWorkTime(tx),
      decisionReserved: true,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, root.id),
        eq(integrationInboxDeliveries.decisionGeneration, root.decisionGeneration),
      ),
    )
    .returning();
  if (!selected) throw new RoutingRetry("decision_group_changed");
  wakeDueWorkJobs(["integration-decision-group"]);
  return selected;
}

/** Read under the group gate when deciding whether no-loop input is truly unroutable. */
export async function hasDecisionGroupDemand(tx: Tx, key: string): Promise<boolean> {
  assertDecisionGroupLocked(tx, key);
  return readDecisionGroupDemand(tx, key);
}

/** Read decision demand without acquiring the live serialization gate. */
export async function readDecisionGroupDemand(tx: Tx, key: string): Promise<boolean> {
  const [root] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.decisionKey, key),
        eq(integrationInboxDeliveries.decisionReserved, true),
      ),
    );
  if (root) return true;
  const [claim] = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.keyScope, "decision-group"),
        eq(taskSubscriptions.key, key),
        inArray(taskSubscriptions.status, ["open", "reopenable"]),
      ),
    );
  return !!claim && (!claim.hardExpiresAt || claim.hardExpiresAt > (await dueWorkTime(tx)));
}

/** Durable cursors advance over contiguous evidence only, including visible skips. */
export function contiguousDecisionFrontier(
  members: InboxDelivery[],
  through: number,
  kind: "drained" | "runtime",
  missingThrough = 0,
  expiredSequences: readonly number[] = [],
): number {
  const expired = new Set(expiredSequences);
  function skipGap(until: number) {
    through = Math.max(through, Math.min(missingThrough, until));
    while (through < until && expired.has(through + 1)) through++;
  }
  for (const member of [...members].sort(
    (a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0),
  )) {
    if (!member.decisionSequence || member.decisionSequence <= through) continue;
    skipGap(member.decisionSequence - 1);
    if (member.decisionSequence !== through + 1) return through;
    const skipped =
      member.status === "settled" && !["created", "followup"].includes(member.decision ?? "");
    if (
      kind === "drained"
        ? member.status !== "settled"
        : !member.decisionRuntimeSettledAt && !skipped
    )
      return through;
    through = member.decisionSequence;
  }
  skipGap(Number.POSITIVE_INFINITY);
  return through;
}
