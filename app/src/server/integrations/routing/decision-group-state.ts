import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { taskSubscriptions, integrationInboxDeliveries } from "@/server/db/schema";
import { and, isNull, asc, eq, or, inArray, sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { DecisionGroupPolicy, IntegrationDecisionGroup } from "@/server/db/json-types";
import { dbNow } from "@/server/db/sql-clock";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { InboxDelivery } from "./registry";
import { assertDecisionGroupLocked } from "./decision-lock";
import { expireRoutingDelivery, RoutingDeferred, RoutingRefusal, RoutingRetry } from "./settlement";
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

type Skip = number | [number, number];

/** Inclusive intervals, with singleton encoding for isolated and legacy skips. */
export function decisionSkips(
  input: readonly Skip[] = [],
  start = 1,
  end = Number.MAX_SAFE_INTEGER,
): Skip[] {
  const ranges = input
    .map((item): [number, number] => (typeof item === "number" ? [item, item] : item))
    .sort(([a], [b]) => a - b);
  const merged: [number, number][] = [];
  for (const [a, b] of ranges) {
    const low = Math.max(a, start);
    const high = Math.min(b, end);
    if (low > high) continue;
    const tail = merged.at(-1);
    if (tail && tail[1] + 1 >= low) tail[1] = Math.max(tail[1], high);
    else merged.push([low, high]);
  }
  return merged.map((range) => (range[0] === range[1] ? range[0] : range));
}

function skipThrough(skips: readonly Skip[] | undefined, through: number, until = Infinity) {
  for (const item of skips ?? []) {
    const [a, b] = typeof item === "number" ? [item, item] : item;
    if (a > through + 1) break;
    through = Math.max(through, Math.min(b, until));
  }
  return through;
}

export function skipExpiredDecisionSequences(state: IntegrationDecisionGroup, through: number) {
  return skipThrough(decisionSkips(state.expiredSequences), through, state.nextSequence - 1);
}

export function advancePastExpiredDecisions(
  state: IntegrationDecisionGroup,
  through: number,
): IntegrationDecisionGroup {
  const drainedThrough = skipExpiredDecisionSequences(state, through);
  return {
    ...state,
    drainedThrough,
    expiredSequences: decisionSkips(state.expiredSequences, drainedThrough + 1),
  };
}

const d = integrationInboxDeliveries;
export function liveDecisionMembers(rootId: string) {
  return sql`coalesce(${d.decisionGroupId},${d.id})=${rootId}::uuid
    AND ${d.decisionSequence} IS NOT NULL AND ${d.status}<>'settled'`;
}

/** A terminal rearm can reopen a position behind either frontier. */
export async function lockLiveDecisionMembers(tx: Tx, root: InboxDelivery) {
  if (!root.decisionKey) throw new RoutingRetry("decision_missing");
  assertDecisionGroupLocked(tx, root.decisionKey);
  const ids = await tx
    .select({ id: d.id })
    .from(d)
    .where(liveDecisionMembers(root.id))
    .orderBy(d.decisionSequence);
  const rows = await tx
    .select()
    .from(d)
    .where(inArray(d.id, [root.id, ...ids.map((r) => r.id)]))
    .orderBy(d.id)
    .for("update");
  const anchor = rows.find((row) => row.id === root.id);
  if (
    !anchor ||
    anchor.decisionGroupId ||
    rows.some(
      (row) =>
        row.decisionGeneration !== root.decisionGeneration ||
        row.decisionKey !== root.decisionKey ||
        (row.decisionGroupId ?? row.id) !== root.id,
    )
  )
    throw new RoutingRetry("decision_group_changed");
  return rows;
}

const PAGE = 64;
export async function decisionProofPage(
  db: AppDbOrTx,
  root: Pick<InboxDelivery, "id" | "decisionGeneration">,
  after: number,
  end: number,
) {
  return db
    .select({
      decisionSequence: d.decisionSequence,
      decision: d.decision,
      status: d.status,
      decisionRuntimeSettledAt: d.decisionRuntimeSettledAt,
    })
    .from(d)
    .where(sql`
    coalesce(${d.decisionGroupId},${d.id})=${root.id}::uuid
    AND ${d.decisionGeneration}=${root.decisionGeneration}
    AND ${d.decisionSequence}>${after} AND ${d.decisionSequence}<${end}`)
    .orderBy(d.decisionSequence)
    .limit(PAGE);
}

export async function decisionProgress(
  db: AppDbOrTx,
  root: InboxDelivery,
  state: IntegrationDecisionGroup,
  kind: "runtime" | "drained",
  end = state.nextSequence,
) {
  const start = kind === "runtime" ? state.runtimeThrough : state.drainedThrough;
  const rows = await decisionProofPage(db, root, start, end);
  const last = rows.at(-1)?.decisionSequence ?? start;
  const full = rows.length === PAGE;
  const bound = full ? last : end - 1;
  const through = contiguousDecisionFrontier(
    rows,
    start,
    kind,
    kind === "runtime" ? Math.min(state.drainedThrough, bound) : 0,
    decisionSkips(state.expiredSequences, start + 1, bound),
  );
  return { through, more: full && through === last && last < end - 1 };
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

export function withExpiredMembers(state: IntegrationDecisionGroup, members: InboxDelivery[]) {
  return {
    ...state,
    expiredSequences: decisionSkips(
      [
        ...(state.expiredSequences ?? []),
        ...members.flatMap((row) => (row.decisionSequence ? [row.decisionSequence] : [])),
      ],
      state.drainedThrough + 1,
      state.nextSequence - 1,
    ),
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
  now: SQL,
): Promise<string[]> {
  const expired = members.filter((member) => !member.taskId);
  const survivors = members
    .filter((member) => member.taskId)
    .sort((a, b) => a.admittedAt.getTime() - b.admittedAt.getTime() || a.id.localeCompare(b.id));
  for (const member of expired) {
    if (!(await expireRoutingDelivery(tx, member, now)))
      throw new RoutingRetry("decision_member_leased");
  }
  const leader = survivors[0];
  if (root.decisionKey && root.decisionState) {
    assertDecisionGroupLocked(tx, root.decisionKey);
    await lockRoutingKeys(tx, [{ scope: "decision-group", key: root.decisionKey }]);
    await unlinkDecisionAnchor(
      tx,
      root,
      leader ? { id: leader.id, generation: root.decisionGeneration } : undefined,
    );
    if (leader) {
      const state = advancePastExpiredDecisions(
        withExpiredMembers(root.decisionState, expired),
        root.decisionState.drainedThrough,
      );
      // Release the unique group reservation before promoting another root.
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionKey: null,
          decisionReserved: false,
          decisionState: null,
          ...finishedDecisionGroupDemand,
        })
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
  const owners = [
    ...new Set(survivors.flatMap((member) => (member.taskId ? [member.taskId] : []))),
  ].sort();
  for (const taskId of owners) await armTaskInputMailbox(tx, taskId);
  return owners;
}

/** A replacement inherits the old deadline even across a lock wait or another promotion. */
export async function replacementOpen(db: AppDbOrTx, root: InboxDelivery, awaiting = false) {
  if (!root.decisionState?.replacementCutoff) return true;
  const [row] = await db
    .select({ id: d.id })
    .from(d)
    .where(
      and(
        eq(d.id, root.id),
        eq(d.decisionGeneration, root.decisionGeneration),
        sql`${d.decisionExpiresAt}>clock_timestamp()`,
        awaiting
          ? sql`${d.decisionReserved} AND ${d.decisionGroupId} IS NULL AND ${d.decisionState}->>'replacementCutoff'='true' AND ${d.decisionState}->>'phase'='awaiting'`
          : undefined,
      ),
    );
  return !!row;
}

export async function guardReplacement(tx: Tx, root: InboxDelivery) {
  if (!(await replacementOpen(tx, root))) throw new RoutingDeferred("decision_expiry_pending");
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
  if (
    state.replacementCutoff
      ? !(await replacementOpen(tx, root, true))
      : root.decisionExpiresAt && root.decisionExpiresAt <= (await dueWorkTime(tx))
  )
    throw new RoutingRefusal("decision_expired");
  const [selected] = await tx
    .update(integrationInboxDeliveries)
    .set({
      decisionState: { ...state, replacementCutoff: undefined, phase: "selected", outcome, actor },
      decisionDueAt: await dueWorkTime(tx),
      decisionReserved: true,
    })
    .where(
      and(
        eq(integrationInboxDeliveries.id, root.id),
        eq(integrationInboxDeliveries.decisionGeneration, root.decisionGeneration),
        state.replacementCutoff ? sql`${d.decisionExpiresAt}>clock_timestamp()` : undefined,
      ),
    )
    .returning();
  if (!selected && state.replacementCutoff) throw new RoutingRefusal("decision_expired");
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
        isNull(integrationInboxDeliveries.decisionGroupId),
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
  members: Pick<
    InboxDelivery,
    "decisionSequence" | "decision" | "status" | "decisionRuntimeSettledAt"
  >[],
  through: number,
  kind: "drained" | "runtime",
  missingThrough = 0,
  expiredSequences: readonly Skip[] = [],
): number {
  const expired = decisionSkips(expiredSequences);
  function skipGap(until: number) {
    through = Math.max(through, Math.min(missingThrough, until));
    through = skipThrough(expired, through, until);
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

/** Resolve one routing edge while the outgoing anchor still proves both identities. */
export async function unlinkDecisionAnchor(
  tx: Tx,
  root: InboxDelivery,
  replacement?: { id: string; generation: number },
) {
  const state = root.decisionState;
  if (!state || !root.decisionKey) return;
  assertDecisionGroupLocked(tx, root.decisionKey);
  const parent = state.fallbackParent;
  const child = state.fallbackGeneration != null ? state.fallbackRootId : null;
  if (!parent && !child) return;
  const links = await tx
    .select()
    .from(d)
    .where(inArray(d.id, [...(parent ? [parent.id] : []), ...(child ? [child] : [])]))
    .orderBy(d.id)
    .for("update", { noWait: true });
  const now = await dueWorkTime(tx);
  if (
    links.some(
      (link) =>
        link.accountId !== root.accountId ||
        link.decisionKey !== root.decisionKey ||
        link.decisionGroupId !== null ||
        (link.decisionClaimUntil && link.decisionClaimUntil >= now),
    )
  )
    throw new RoutingRetry("decision_group_changed");
  const above = links.find((link) => link.id === parent?.id);
  const below = links.find((link) => link.id === child);
  if (
    child &&
    (below?.decisionGeneration !== state.fallbackGeneration ||
      below?.decisionState?.fallbackParent?.id !== root.id ||
      below.decisionState.fallbackParent.generation !== root.decisionGeneration)
  )
    throw new RoutingRetry("decision_group_changed");
  if (parent) {
    if (
      !above?.decisionState ||
      above.decisionGeneration !== parent.generation ||
      above.decisionState.fallbackRootId !== root.id ||
      above.decisionState.fallbackGeneration !== root.decisionGeneration ||
      above.decisionState.nextSequence !== parent.boundary
    )
      throw new RoutingRetry("decision_group_changed");
    const next = { ...above.decisionState };
    const end = parent.boundary - 1;
    const target =
      replacement ?? (below ? { id: below.id, generation: below.decisionGeneration } : undefined);
    next.fallbackThrough = Math.max(
      next.fallbackThrough,
      Math.min(end, Math.max(state.drainedThrough, state.fallbackThrough)),
    );
    next.fallbackRootId = target?.id ?? null;
    next.fallbackGeneration = target?.generation;
    if (!target) {
      if (!state.missingFallback) next.fallbackThrough = end;
      else if (next.fallbackThrough < end) {
        next.missingFallback = state.missingFallback;
        next.fallbackRootId = state.missingFallback;
      }
    }
    await tx
      .update(d)
      .set({ decisionState: next, decisionDueAt: dbNow() })
      .where(eq(d.id, above.id));
    wakeDueWorkJobs(["integration-decision-group"]);
  }
  if (below?.decisionState) {
    const next = { ...below.decisionState };
    next.fallbackParent = replacement ? { ...replacement, boundary: state.nextSequence } : parent;
    await tx.update(d).set({ decisionState: next }).where(eq(d.id, below.id));
  }
}
