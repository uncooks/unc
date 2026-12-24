import { FOLLOWUP_REMOVAL_WAIT_CODE } from "@/server/engine/agent-data-removal-state";
import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { lockedFollowupRemovalRetryAt } from "@/server/engine/agent-data-removal";
import { isStagedForgeDelivery, routingDeliveryLaneSql } from "./delivery-lane";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { jsonValueSchema } from "@/lib/json-value";
import { sameLoopHistory } from "@/server/db/loop-history";
import {
  withInboundDecisionGroup,
  routingExternalReport,
  ensureInboundFailureRegistry,
} from "./external-failure";
import { inboundDeliverySuppressedSql } from "./external-failure-sql";
import { MessageTextAttachmentRequired, prepareMessageTextAttachment } from "./message-render";
import { withRoutingAuthorityPrefix } from "./access-fence";
import {
  lockRoutingHumanTaskRefAuthorities,
  lockRoutingHumanTaskRefOwners,
  lockRoutingHumanTaskRefResources,
  prepareRoutingHumanDocumentRefParticipants,
} from "./human-document-refs";
import { readChannelRoutingProfile } from "./claim-profile";
import { OutboxError } from "../outbound/errors";
import {
  publishHumanTextAttachments,
  type HumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import { lockTaskRoutingKeys } from "./claim-lifecycle";
import { logRoutingDiagnostic } from "./diagnostics";
import { failDecisionGroup, recoverFailedDecisionGroup } from "./decision-group-fallback";
import {
  RoutingHolderHandoff,
  materializationKeys,
  prelockMaterializationRuntimeForRefs,
} from "./materialize";
import { deriveHolderKeys } from "./holder-keys";
import { hasConversationRetention } from "@/lib/task-policy";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import {
  reopenCompletedTaskForAgent,
  reopenConversationalTaskForAgent,
} from "@/server/engine/review";
import { isRuntimeOfflineError } from "@/server/engine/runtime-pinning";
import type { IntegrationReopenOptions } from "./reopen-contract";
import { publishIntegrationTaskTitles } from "./task-title";
import { and, asc, eq, gt, inArray, isNull, isNotNull, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { DecisionGroupOutcome, IntegrationActor } from "@/server/db/json-types";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  integrationSubjects,
  taskSubscriptions,
  taskChannels,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  claimDueRows,
  completeDueRow,
  releaseDueRow,
  defineDueClaim,
  type DueWorkJob,
} from "@/server/scheduler/due-work";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { ensurePendingInputsDrainableForTask } from "@/server/engine/delivery";
import { authorizeRoutingActor, prepareRoutingWitness, withEffectiveActor } from "./eligibility";
import {
  getIntegrationProvider,
  type InboxDelivery,
  type InboxOccurrence,
  type DecisionGroupSpec,
} from "./registry";
import { lockDecisionGroup } from "./decision-lock";
import {
  initialDecisionGroup,
  decisionGroupDeadline,
  decisionMembersWhere,
  lockDecisionMembers,
  reserveDecisionSelection,
  assertDecisionGroupLease,
  contiguousDecisionFrontier,
  skipExpiredDecisionSequences,
  advancePastExpiredDecisions,
  decisionRoutingOutcome,
  finishedDecisionGroupDemand,
} from "./decision-group-state";
import {
  lockRoutingDelivery,
  settleRoutingDelivery,
  RoutingDeferred,
  RoutingRefusal,
  RoutingRetry,
  wakeNextIntake,
} from "./settlement";
import {
  authorizeUnroutedActor,
  lockOriginalDestination,
  lockOriginalSubject,
  subjectWhere,
  readSubject,
  readOriginalSubjectProjection,
} from "./mutations";
import { effectiveInbox } from "./occurrence-preparation";
import {
  applyRoutingInTransaction,
  lockRoutingApplicationAuthority,
  planRouting,
  prepareRoutingApplication,
  publishRoutingApplication,
  startMaterializedTask,
  type RoutingStageContext,
} from "./processor";
import { rememberStagedRoutingSource } from "./source-channel";
import { releaseActivationGate } from "./activation-gate";
import {
  lockRoutingKeys,
  releaseRoutingClaim,
  findRoutingHolder,
  readRoutingClaimProfile,
} from "./claims";
import {
  applyRoutingOwnerInTransaction,
  authorizeRoutingOwnerChannel,
  fenceRoutingOwner,
  type OwnerRoutingProfile,
} from "./owner-delivery";

const columns = {
  table: integrationInboxDeliveries,
  idColumn: integrationInboxDeliveries.id,
  dueColumn: integrationInboxDeliveries.decisionDueAt,
  claimTokenColumn: integrationInboxDeliveries.decisionClaimToken,
  claimUntilColumn: integrationInboxDeliveries.decisionClaimUntil,
  retryAttemptsColumn: integrationInboxDeliveries.decisionRetryAttempts,
  retryNotBeforeColumn: integrationInboxDeliveries.decisionRetryNotBefore,
  retryLastErrorColumn: integrationInboxDeliveries.decisionRetryLastError,
  retryFirstFailedAtColumn: integrationInboxDeliveries.decisionRetryFirstFailedAt,
  retryGaveUpAtColumn: integrationInboxDeliveries.decisionRetryGaveUpAt,
  rowLock: "update" as const,
};
export const decisionGroupClaimKey = (key: string) => ({ scope: "decision-group", key });
function specFor(inbox: InboxOccurrence): DecisionGroupSpec | undefined {
  return getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.decisionGroup;
}
const memberSnapshot = (rows: InboxDelivery[]) =>
  JSON.stringify(
    rows.map((row) => [
      row.id,
      row.decisionSequence,
      row.decisionGeneration,
      row.status,
      row.reason,
      row.preparedOccurrence,
      row.appliedRevision,
      row.decisionState?.outcome,
      row.decisionState?.holder,
      row.decisionState?.renderRevision,
    ]),
  );
async function notify(tx: Tx, root: InboxDelivery, inbox: InboxOccurrence, reason: string) {
  const [current] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, root.id));
  if (current) await specFor(inbox)?.notify?.(tx, { root: current, inbox, reason });
}

/** A capability's prelock acquires authority, then this gate, before any owner/delivery locks. */
export async function selectDecisionGroup(
  tx: Tx,
  root: InboxDelivery,
  generation: number,
  outcome: DecisionGroupOutcome,
  actor: IntegrationActor,
  inbox: InboxOccurrence,
): Promise<InboxDelivery> {
  if (isStagedForgeDelivery(inbox)) throw new RoutingRefusal("remote_forge_decision_unsupported");
  const members = await lockDecisionMembers(tx, root);
  const live = members.find((row) => row.id === root.id);
  if (!live?.decisionState) throw new RoutingRetry("decision_missing");
  if (live.decisionGeneration !== generation) throw new RoutingRefusal("stale_generation");
  const check = await specFor(inbox)?.authorizeSelection(tx, { root: live, inbox, actor, outcome });
  if (!check || "refused" in check)
    throw new RoutingRefusal(check?.refused ?? "decision_selection_invalid");
  if (live.decisionState.outcome) {
    if (
      !sameLoopHistory(
        jsonValueSchema.parse(live.decisionState.outcome),
        jsonValueSchema.parse(outcome),
        "outcome",
      )
    )
      throw new RoutingRefusal("already_selected");
    return live;
  }
  const selected = await reserveDecisionSelection(tx, live, outcome, actor);
  await notify(tx, selected, inbox, "selected");
  return selected;
}

/** Runs before claims/create. The gate owns the reservation-to-continuation handoff interval. */
export async function routeDecisionGroup(
  db: AppDb,
  context: RoutingStageContext,
): Promise<boolean> {
  const { inbox, delivery } = context;
  const spec = specFor(inbox);
  const key = spec?.key(inbox);
  if (!spec || !key || inbox.eventClass !== "fresh") return false;
  if (isStagedForgeDelivery(inbox)) throw new RoutingRefusal("remote_forge_decision_unsupported");
  const plan = await db.transaction((tx) => planRouting(tx, delivery, { dryRun: false, inbox }));
  const [observedRoot] = await db
    .select()
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.decisionKey, key),
        eq(integrationInboxDeliveries.decisionReserved, true),
        isNull(integrationInboxDeliveries.decisionGroupId),
      ),
    );
  const [observedHolder] = await db
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.accountId, inbox.accountId),
        eq(taskSubscriptions.keyScope, "decision-group"),
        eq(taskSubscriptions.key, key),
        inArray(taskSubscriptions.status, ["open", "reopenable"]),
      ),
    );
  const projects = [
    ...new Set(
      [
        observedRoot?.createProjectId,
        observedHolder?.projectId,
        plan.candidate?.projectId,
        delivery.createProjectId,
      ].filter((id): id is string => !!id),
    ),
  ].sort();
  const rootId = await db.transaction(async (tx) => {
    const scopes = new Map<string, Awaited<ReturnType<typeof lockOriginalDestination>>>();
    for (const projectId of projects)
      scopes.set(
        projectId,
        await lockOriginalDestination(tx, {
          inbox,
          projectId,
          machineUserId: plan.revision?.runAsUserId ?? "",
          stage: "decision_intake",
          deferPrincipal: true,
        }),
      );
    const requireScope = (projectId: string | null) => {
      const access = projectId ? scopes.get(projectId) : null;
      if (!access) throw new RoutingRetry("decision_authority_changed");
      if ("refused" in access) throw new RoutingRefusal(access.refused);
    };
    await lockDecisionGroup(tx, key);
    await authorizeUnroutedActor(tx, context);
    // A short-lived holder is discovered before waiting for its task; no shared key is held.
    const [holder] = await tx
      .select()
      .from(taskSubscriptions)
      .where(
        and(
          eq(taskSubscriptions.accountId, inbox.accountId),
          eq(taskSubscriptions.keyScope, "decision-group"),
          eq(taskSubscriptions.key, key),
          inArray(taskSubscriptions.status, ["open", "reopenable"]),
        ),
      );
    let activeRootId: string | null = null;
    if (holder) {
      if (!scopes.has(holder.projectId)) throw new RoutingRetry("decision_authority_changed");
      await tx.select().from(tasks).where(eq(tasks.id, holder.taskId)).for(TASK_ROW_LOCK);
      await lockRoutingKeys(tx, [decisionGroupClaimKey(key)]);
      const [liveHolder] = await tx
        .select()
        .from(taskSubscriptions)
        .where(eq(taskSubscriptions.id, holder.id));
      const now = await dueWorkTime(tx);
      if (liveHolder && ["open", "reopenable"].includes(liveHolder.status)) {
        if (liveHolder.hardExpiresAt && liveHolder.hardExpiresAt <= now)
          await releaseRoutingClaim(tx, liveHolder.id, "hard_expired");
        else {
          const [anchor] = liveHolder.orderingGroupId
            ? await tx
                .select()
                .from(integrationInboxDeliveries)
                .where(eq(integrationInboxDeliveries.id, liveHolder.orderingGroupId))
            : [];
          if (anchor?.decisionState?.phase === "active") activeRootId = anchor.id;
          else await releaseRoutingClaim(tx, liveHolder.id, "decision_group_inactive");
        }
      }
    }
    const [reserved] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        and(
          eq(integrationInboxDeliveries.decisionKey, key),
          isNull(integrationInboxDeliveries.decisionGroupId),
          eq(integrationInboxDeliveries.decisionReserved, true),
        ),
      );
    let root = reserved;
    if (!root && activeRootId)
      [root] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, activeRootId));
    const ids = [delivery.id, ...(root ? [root.id] : [])].sort();
    await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(inArray(integrationInboxDeliveries.id, ids))
      .orderBy(asc(integrationInboxDeliveries.id))
      .for("update");
    const live = await lockRoutingDelivery(tx, delivery);
    if (live.decisionSequence) return live.decisionGroupId ?? live.id;
    // Concurrent intake workers must not let a later message of the conversation join (and
    // drain to the task) ahead of an earlier one: the group drains in join order.
    if (live.decisionIntakeKey === key && (await hasEarlierIntake(tx, live)))
      throw new RoutingDeferred("decision_predecessor_pending");
    const now = await dueWorkTime(tx);
    if (
      root?.decisionState?.phase === "awaiting" &&
      root.decisionExpiresAt &&
      root.decisionExpiresAt <= now
    )
      throw new RoutingDeferred("decision_expiry_pending");
    if (root?.decisionState) {
      requireScope(root.createProjectId);
      const rootState = root.decisionState;
      const staged = await tx
        .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(decisionMembersWhere(root.id));
      const bytes =
        staged.reduce(
          (sum, row) =>
            sum +
            Buffer.byteLength(effectiveInbox(row.inbox, row.delivery).envelope.text ?? "", "utf8"),
          0,
        ) + Buffer.byteLength(inbox.envelope.text ?? "", "utf8");
      const awaiting = ["awaiting", "selected", "activating", "failed"].includes(rootState.phase);
      if (
        awaiting &&
        (staged.length >= root.decisionState.policy.maxMessages ||
          bytes > root.decisionState.policy.maxBytes)
      ) {
        await settleRoutingDelivery(tx, live, "refused", "decision_capacity_exceeded");
        await notify(tx, root, inbox, "overflow");
        return "";
      }
      if (!(await lockOriginalSubject(tx, inbox, live))) {
        await settleRoutingDelivery(tx, live, "ignored", "deleted_before_decision");
        return "";
      }
      const state = {
        ...root.decisionState,
        nextSequence: root.decisionState.nextSequence + 1,
        renderRevision: root.decisionState.renderRevision + 1,
      };
      const expiry =
        rootState.phase === "awaiting"
          ? decisionGroupDeadline(state.policy, now, root.decisionExpiresAt)
          : root.decisionExpiresAt;
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionState: state,
          decisionExpiresAt: expiry,
          ...(["selected", "activating", "active"].includes(state.phase)
            ? { activationGate: null }
            : {}),
          decisionDueAt: state.phase === "awaiting" ? expiry : now,
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          status: "awaiting_decision",
          ...(waitsForRemoval(live) ? { failureOwnerTaskId: null } : {}),
          decision: "awaiting_decision",
          decisionKey: key,
          decisionGroupId: root.id,
          decisionGeneration: root.decisionGeneration,
          decisionSequence: state.nextSequence - 1,
          decisionExpiresAt: expiry,
          dueAt: null,
        })
        .where(eq(integrationInboxDeliveries.id, live.id));
      root = { ...root, decisionState: state, decisionExpiresAt: expiry };
      await notify(tx, root, inbox, "joined");
    } else {
      if (plan.decision !== "created" || !plan.candidate || !plan.revision) return null;
      requireScope(plan.candidate.projectId);
      if (Buffer.byteLength(inbox.envelope.text ?? "", "utf8") > spec.policy.maxBytes) {
        await settleRoutingDelivery(tx, live, "refused", "decision_capacity_exceeded");
        await notify(tx, live, inbox, "overflow");
        return "";
      }
      const choices = await spec.candidates(tx, inbox, plan.candidate.projectId);
      const state = initialDecisionGroup(spec.policy);
      state.nextSequence = 2;
      const expiry = decisionGroupDeadline(spec.policy, now);
      if (!choices.length) {
        state.phase = "selected";
        state.outcome = {
          kind: "new",
          taskId: ulid(),
          loopId: plan.candidate.loopId,
          revisionId: plan.revision.id,
          subscriptionId: plan.candidate.subscriptionId,
        };
        state.actor = inbox.actor;
      }
      if (!(await lockOriginalSubject(tx, inbox, live))) {
        await settleRoutingDelivery(tx, live, "ignored", "deleted_before_decision");
        return "";
      }
      [root] = await tx
        .update(integrationInboxDeliveries)
        .set({
          status: "awaiting_decision",
          ...(waitsForRemoval(live) ? { failureOwnerTaskId: null } : {}),
          decision: "awaiting_decision",
          decisionKey: key,
          decisionGeneration: 1,
          decisionSequence: 1,
          decisionReserved: true,
          decisionState: state,
          decisionPolicy: spec.policy,
          decisionExpiresAt: expiry,
          decisionDueAt: choices.length ? expiry : now,
          dueAt: null,
        })
        .where(eq(integrationInboxDeliveries.id, live.id))
        .returning();
      if (!root) throw new RoutingRetry("decision_missing");
      await notify(tx, root, inbox, choices.length ? "held" : "selected");
    }
    if (waitsForRemoval(live)) await setInboxRetentionOwner(tx, live.inboxId, live.taskId);
    wakeDueWorkJobs(["integration-decision-group"]);
    await wakeNextIntake(tx, live);
    if (live.receiptId)
      await tx
        .update(integrationReceipts)
        .set({ decision: "awaiting_decision" })
        .where(eq(integrationReceipts.id, live.receiptId));
    if (inbox.subjectKey)
      await tx
        .update(integrationSubjects)
        .set({ handoff: "awaiting_decision", updatedAt: dbNow() })
        .where(subjectWhere(inbox));
    return root.id;
  });
  if (rootId) {
    try {
      await processDecisionGroup(db, rootId);
    } catch {
      logRoutingDiagnostic({ stage: "wake", code: "retryable_failure", reason: "wake_failed" });
    }
  }
  return rootId !== null;
}

/**
 * An earlier-admitted delivery of the same conversation that has neither joined a group nor
 * settled. Exhausted and suppressed deliveries do not hold the line.
 */
async function hasEarlierIntake(tx: Tx, delivery: InboxDelivery): Promise<boolean> {
  const [earlier] = await tx
    .select({ id: integrationInboxDeliveries.id })
    .from(integrationInboxDeliveries)
    .where(
      and(
        eq(integrationInboxDeliveries.decisionIntakeKey, delivery.decisionIntakeKey ?? ""),
        isNull(integrationInboxDeliveries.decisionSequence),
        ne(integrationInboxDeliveries.status, "settled"),
        isNull(integrationInboxDeliveries.retryGaveUpAt),
        sql`NOT ${inboundDeliverySuppressedSql()}`,
        sql`(${integrationInboxDeliveries.admittedAt}, ${integrationInboxDeliveries.id}) < (${delivery.admittedAt}, ${delivery.id})`,
      ),
    )
    .limit(1);
  return earlier !== undefined;
}

async function groupSnapshot(db: AppDb, rootId: string) {
  const rows = await db
    .select({ delivery: integrationInboxDeliveries, inbox: integrationInbox })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(decisionMembersWhere(rootId))
    .orderBy(asc(integrationInboxDeliveries.decisionSequence));
  return Promise.all(
    rows.map(async (row) => {
      const original = effectiveInbox(row.inbox, row.delivery);
      const projection = original.subjectKey
        ? await db.transaction(async (tx) => {
            const subject = await readSubject(tx, original);
            return subject
              ? readOriginalSubjectProjection(tx, original, row.delivery.id, subject)
              : null;
          })
        : null;
      return { ...row, inbox: projection?.inbox ?? original, staged: projection?.staged ?? null };
    }),
  );
}

class DecisionGroupReopen extends Error {
  constructor(
    readonly context: RoutingStageContext,
    readonly profile: OwnerRoutingProfile,
  ) {
    super("decision_owner_reopen");
  }
}

class DecisionGroupRemovalWait extends Error {
  constructor(
    readonly taskId: string,
    readonly memberId: string,
    readonly memberToken: string,
  ) {
    super(FOLLOWUP_REMOVAL_WAIT_CODE);
  }
}

/** One transaction owns every append/skip in the staged snapshot, never a ready prefix. */
async function drainClaimedDecisionGroup(db: AppDb, claimed: InboxDelivery): Promise<void> {
  const snapshot = await groupSnapshot(db, claimed.id);
  if (snapshot.some(({ inbox }) => isStagedForgeDelivery(inbox))) return;
  const root = snapshot.find((row) => row.delivery.id === claimed.id)?.delivery;
  const rootInbox = snapshot.find((row) => row.delivery.id === claimed.id)?.inbox;
  if (!root?.decisionState || !root.decisionKey || !rootInbox || !claimed.decisionClaimToken)
    throw new RoutingRetry("decision_missing");
  const spec = specFor(rootInbox);
  if (!spec) throw new RoutingRefusal("decision_policy_missing");
  const rootState = root.decisionState;
  if (rootState.phase === "failed") {
    await recoverFailedDecisionGroup(
      db,
      {
        ...root,
        decisionClaimToken: claimed.decisionClaimToken,
        decisionClaimUntil: claimed.decisionClaimUntil,
      },
      rootInbox,
    );
    return;
  }
  const rootKey = root.decisionKey;
  const claimToken = claimed.decisionClaimToken;
  const selectedOutcome = rootState.outcome;
  const outcome = decisionRoutingOutcome(rootState);
  const pending =
    rootState.phase === "awaiting"
      ? []
      : snapshot.filter((row) => row.delivery.status !== "settled");
  let [owner] =
    outcome && (outcome.kind === "existing" || rootState.phase === "active")
      ? await db.select().from(tasks).where(eq(tasks.id, outcome.taskId))
      : [];
  if (outcome && (outcome.kind === "existing" || rootState.phase === "active") && !owner)
    throw new RoutingRefusal("target_missing");
  const contexts: RoutingStageContext[] = await Promise.all(
    pending.map(async (row) => {
      const witness = await prepareRoutingWitness(db, row.inbox);
      if (row.staged)
        rememberStagedRoutingSource(row.inbox, {
          inbox: row.staged,
          witness: await prepareRoutingWitness(db, row.staged),
        });
      return {
        inbox: row.inbox,
        delivery: row.delivery,
        witness,
        selectionActor: rootState.actor ?? undefined,
        selectionWitness: rootState.actor
          ? await prepareRoutingWitness(db, withEffectiveActor(row.inbox, rootState.actor))
          : null,
      };
    }),
  );
  const leader = contexts.find((row) => row.delivery.reason !== "deleted_before_decision");
  const plan =
    outcome?.kind === "new" && rootState.phase !== "active" && leader
      ? await db.transaction((tx) =>
          planRouting(tx, leader.delivery, {
            dryRun: false,
            onlyLoopId: outcome.loopId,
            inbox: leader.inbox,
          }),
        )
      : null;
  // Discover before the task lock. A late key winner retries the whole transaction.
  const holderKeys =
    outcome?.kind === "new" && rootState.phase !== "active" && leader
      ? [
          ...(await db.transaction((tx) => deriveHolderKeys(tx, leader.inbox))),
          ...(plan?.revision && plan.renderedIntent
            ? materializationKeys(leader.inbox, plan.revision, plan.renderedIntent)
            : []),
        ]
      : null;
  const observedClaims =
    holderKeys && leader
      ? await db.transaction((tx) =>
          findRoutingHolder(tx, holderKeys, leader.inbox.accountId, leader.inbox),
        )
      : [];
  const handoffProfile =
    observedClaims.length && leader
      ? await db.transaction((tx) =>
          readRoutingClaimProfile(tx, leader.inbox, observedClaims, true),
        )
      : null;
  if (
    !handoffProfile &&
    plan &&
    (plan.decision !== "created" ||
      plan.revision?.id !== (outcome?.kind === "new" ? outcome.revisionId : null))
  )
    throw new RoutingRefusal("decision_loop_changed");
  if (handoffProfile) owner = handoffProfile.task;
  const profiles = new Map<string, OwnerRoutingProfile>();
  if (outcome?.kind === "existing") {
    const [channel] = await db
      .select()
      .from(taskChannels)
      .where(
        and(
          eq(taskChannels.id, outcome.channelId),
          eq(taskChannels.taskId, outcome.taskId),
          eq(taskChannels.status, "active"),
        ),
      );
    if (!channel) throw new RoutingRefusal("target_channel_closed");
  }
  if (owner)
    for (const context of contexts) {
      const claims = await db
        .select()
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.taskId, owner.id),
            inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
            rootState.holder
              ? eq(taskSubscriptions.id, rootState.holder.claimId)
              : outcome?.kind === "existing"
                ? eq(taskSubscriptions.channelId, outcome.channelId)
                : and(
                    eq(taskSubscriptions.keyScope, "decision-group"),
                    eq(taskSubscriptions.key, rootKey),
                  ),
          ),
        );
      if (rootState.holder && !claims.length) throw new RoutingRefusal("owner_closed");
      if (
        outcome?.kind === "new" &&
        rootState.phase === "active" &&
        spec.continuationMs &&
        !claims.some((claim) => claim.hardExpiresAt !== null)
      )
        throw new RoutingRefusal("burst_expired");
      const profile =
        handoffProfile ??
        (await db.transaction((tx) =>
          claims.length
            ? readRoutingClaimProfile(tx, context.inbox, claims, true)
            : readChannelRoutingProfile(
                tx,
                owner,
                outcome?.kind === "existing" ? outcome.channelId : undefined,
              ),
        ));
      if (!profile) throw new RoutingRefusal("holder_profile_rejects");
      profiles.set(context.delivery.id, profile);
    }
  const application =
    plan && leader && !handoffProfile ? await prepareRoutingApplication(db, leader, plan) : null;
  const events: Parameters<typeof publishInsertedTaskEvent>[1][] = [];
  const documentAttachments: HumanTextAttachments[] = [];
  const result = { taskId: null as string | null };
  let notifyAllowed = true;
  const principals = new Map<string, string | undefined>();
  const prelock = async (tx: Tx, deferOwners = false) => {
    if (application && outcome?.kind === "new") application.reservedTaskId = outcome.taskId;
    const target = handoffProfile?.task ?? owner;
    const targetTaskId = target?.id ?? (outcome?.kind === "new" ? outcome.taskId : undefined);
    if (targetTaskId && outcome && rootState.phase !== "awaiting")
      await prepareRoutingHumanDocumentRefParticipants(
        tx,
        contexts.map((context) => {
          const profile = profiles.get(context.delivery.id);
          return {
            inbox: context.inbox,
            delivery: context.delivery,
            creating: !profile && !target,
            taskId: profile?.task.id ?? targetTaskId,
            projectId:
              profile?.task.projectId ?? target?.projectId ?? plan?.revision?.projectId ?? "",
            machineUserId:
              profile?.task.createdBy ?? target?.createdBy ?? plan?.revision?.runAsUserId ?? "",
          };
        }),
      );
    await withRoutingAuthorityPrefix(tx, async () => {
      if (plan && leader && application)
        await lockRoutingApplicationAuthority(tx, leader, plan, application);
      for (const context of contexts.length ? contexts : [{ inbox: rootInbox }]) {
        const access = await lockOriginalDestination(tx, {
          inbox: context.inbox,
          machineUserId: owner?.createdBy ?? plan?.revision?.runAsUserId ?? "",
          projectId: owner?.projectId ?? plan?.revision?.projectId ?? root.createProjectId ?? "",
          stage: "decision_activation",
          deferPrincipal: rootState.phase === "awaiting",
        });
        if ("refused" in access) {
          if (rootState.phase !== "awaiting") throw new RoutingRefusal(access.refused);
          notifyAllowed = false;
        }
        if ("delivery" in context) {
          const profile = profiles.get(context.delivery.id);
          if (profile) {
            principals.set(
              context.delivery.id,
              await fenceRoutingOwner(tx, context, profile, undefined, true),
            );
            continue;
          }
          const sender = await authorizeRoutingActor(
            tx,
            context.inbox,
            owner?.projectId ?? plan?.revision?.projectId ?? "",
            owner?.createdBy ?? plan?.revision?.runAsUserId ?? "",
            context.witness,
          );
          if ("refused" in sender) throw new RoutingRefusal(sender.refused);
          principals.set(context.delivery.id, sender.userId);
          if (context.selectionActor) {
            const selector = await authorizeRoutingActor(
              tx,
              withEffectiveActor(context.inbox, context.selectionActor),
              owner?.projectId ?? plan?.revision?.projectId ?? "",
              owner?.createdBy ?? plan?.revision?.runAsUserId ?? "",
              context.selectionWitness ?? null,
            );
            if ("refused" in selector) throw new RoutingRefusal(selector.refused);
          }
        }
      }
      await lockRoutingHumanTaskRefAuthorities(tx);
      if (application && leader && plan?.decision === "created" && plan.revision)
        await prelockMaterializationRuntimeForRefs(tx, leader.inbox, plan.revision);
    });
    await lockDecisionGroup(tx, rootKey);
    if (!deferOwners) await lockRoutingHumanTaskRefOwners(tx);
  };
  const activationReady = async (tx: Tx, liveRoot: InboxDelivery) => {
    const state = liveRoot.decisionState;
    if (!state || !outcome) throw new RoutingRefusal("decision_selection_invalid");
    if (!liveRoot.activationGate && spec.activationGate) {
      const gate = await spec.activationGate(tx, {
        root: liveRoot,
        inboxes: snapshot
          .filter((row) => row.delivery.reason !== "deleted_before_decision")
          .map((row) => row.inbox),
        outcome,
      });
      if (gate) {
        await tx
          .update(integrationInboxDeliveries)
          .set({
            activationGate: gate,
            decisionState: { ...state, phase: state.phase === "active" ? "active" : "activating" },
            decisionDueAt: dbNow(),
          })
          .where(eq(integrationInboxDeliveries.id, root.id));
        return false;
      }
    }
    if (!(await releaseActivationGate(tx, liveRoot)))
      throw new RoutingDeferred("activation_gate_pending");
    return true;
  };
  const drain = async (tx: Tx, reopening?: { coordinatorId: number }) => {
    let task = owner;
    if (owner)
      [task] = await tx.select().from(tasks).where(eq(tasks.id, owner.id)).for(TASK_ROW_LOCK);
    const members = await lockDecisionMembers(tx, root);
    const liveRoot = members.find((row) => row.id === root.id);
    if (!liveRoot?.decisionState) throw new RoutingRetry("decision_missing");
    assertDecisionGroupLease(liveRoot, claimToken, await dueWorkTime(tx));
    if (
      memberSnapshot(
        members.sort((a, b) => (a.decisionSequence ?? 0) - (b.decisionSequence ?? 0)),
      ) !== memberSnapshot(snapshot.map((row) => row.delivery))
    )
      throw new RoutingRetry("decision_group_changed");
    const state = liveRoot.decisionState;
    if (task) await lockTaskRoutingKeys(tx, task.id, [decisionGroupClaimKey(rootKey)]);
    if (state.phase === "awaiting") {
      if (liveRoot.decisionExpiresAt && liveRoot.decisionExpiresAt > (await dueWorkTime(tx)))
        throw new RoutingDeferred("decision_not_due");
      for (const row of members)
        if (row.status !== "settled") {
          const token = ulid();
          await tx
            .update(integrationInboxDeliveries)
            .set({
              claimToken: token,
              claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
            })
            .where(eq(integrationInboxDeliveries.id, row.id));
          await settleRoutingDelivery(
            tx,
            { ...row, claimToken: token },
            row.reason === "deleted_before_decision" ? "ignored" : "refused",
            row.reason ?? "decision_expired",
          );
        }
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionReserved: false,
          decisionState: {
            ...state,
            phase: "settled",
            drainedThrough: state.nextSequence - 1,
            runtimeThrough: state.nextSequence - 1,
          },
          ...finishedDecisionGroupDemand,
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: null, claimUntil: null })
        .where(decisionMembersWhere(root.id));
      if (notifyAllowed) await notify(tx, liveRoot, rootInbox, "expired");
      return;
    }
    if (!outcome || !state.actor) throw new RoutingRefusal("decision_selection_invalid");
    if (handoffProfile && holderKeys && leader) {
      await lockRoutingKeys(tx, holderKeys);
      const claims = await findRoutingHolder(tx, holderKeys, leader.inbox.accountId, leader.inbox);
      const profile = await readRoutingClaimProfile(tx, leader.inbox, claims, true);
      if (
        !profile?.claim ||
        profile.claim.id !== handoffProfile.claim?.id ||
        profile.claim.generation !== handoffProfile.claim.generation
      )
        throw new RoutingRetry("holder_changed");
      // Probe through the ordinary owner boundary before reserving a holder or quoting it.
      // An expired holder releases its keys; the same selected new-task ID retries creation.
      const token = ulid();
      const liveLeader = members.find((member) => member.id === leader.delivery.id);
      if (!liveLeader) throw new RoutingRetry("decision_group_changed");
      const probe = {
        ...leader,
        delivery: {
          ...liveLeader,
          claimToken: token,
          claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
        },
      };
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: token, claimUntil: probe.delivery.claimUntil })
        .where(eq(integrationInboxDeliveries.id, liveLeader.id));
      const disposition = await applyRoutingOwnerInTransaction(
        db,
        tx,
        probe,
        profile,
        { userId: principals.get(leader.delivery.id) },
        undefined,
        true,
      );
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: null, claimUntil: null })
        .where(eq(integrationInboxDeliveries.id, liveLeader.id));
      if (disposition.kind === "skip") {
        await tx
          .update(integrationInboxDeliveries)
          .set({ decisionDueAt: dbNow() })
          .where(eq(integrationInboxDeliveries.id, root.id));
        return;
      }
      const [channel] = await tx
        .select()
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, profile.task.id),
            eq(taskChannels.status, "active"),
            profile.claim.channelId
              ? eq(taskChannels.id, profile.claim.channelId)
              : eq(taskChannels.logicalKey, profile.task.integrationOriginChannelKey ?? ""),
          ),
        );
      if (!channel) throw new RoutingRefusal("target_channel_closed");
      for (const context of contexts)
        await authorizeRoutingOwnerChannel(tx, context, profile, {
          ...profile.claim,
          channelId: channel.id,
        });
      const holderOutcome = {
        kind: "existing" as const,
        taskId: profile.task.id,
        channelId: channel.id,
      };
      const holderCheck = await spec.authorizeSelection(tx, {
        root: liveRoot,
        inbox: rootInbox,
        actor: state.actor,
        outcome: holderOutcome,
        mode: "holder",
      });
      if ("refused" in holderCheck) throw new RoutingRefusal(holderCheck.refused);
      await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionState: {
            ...state,
            holder: {
              outcome: holderOutcome,
              claimId: profile.claim.id,
              generation: profile.claim.generation,
            },
          },
          activationGate: null,
          decisionDueAt: dbNow(),
        })
        .where(eq(integrationInboxDeliveries.id, root.id));
      return;
    }
    if (!(await activationReady(tx, liveRoot))) return;
    const selectionCheck = await spec.authorizeSelection(tx, {
      root: liveRoot,
      inbox: rootInbox,
      actor: state.actor,
      outcome: selectedOutcome ?? outcome,
    });
    if ("refused" in selectionCheck) throw new RoutingRefusal(selectionCheck.refused);
    await lockRoutingHumanTaskRefResources(tx);
    // Adopt all member leases under the root lease. Stale individual workers lose their fence.
    const token = ulid();
    for (const context of contexts) {
      const live = members.find((row) => row.id === context.delivery.id);
      if (!live) throw new RoutingRetry("decision_group_changed");
      if (live.status === "settled") continue;
      context.delivery = {
        ...live,
        claimToken: token,
        claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
      };
      await tx
        .update(integrationInboxDeliveries)
        .set({ claimToken: token, claimUntil: context.delivery.claimUntil })
        .where(eq(integrationInboxDeliveries.id, live.id));
    }
    let through = skipExpiredDecisionSequences(state, state.drainedThrough);
    for (const row of snapshot) {
      const sequence = row.delivery.decisionSequence;
      if (!sequence || sequence <= through) continue;
      if (sequence !== through + 1) throw new RoutingRetry("decision_predecessor_pending");
      const context = contexts.find((entry) => entry.delivery.id === row.delivery.id);
      if (!context) {
        through = skipExpiredDecisionSequences(state, sequence);
        continue;
      }
      if (!context.delivery.receiptId) {
        await settleRoutingDelivery(tx, context.delivery, "refused", "receipt_expired");
        through = skipExpiredDecisionSequences(state, sequence);
        continue;
      }
      if (context.delivery.reason === "deleted_before_decision") {
        await settleRoutingDelivery(tx, context.delivery, "ignored", "deleted_before_decision");
        through = skipExpiredDecisionSequences(state, sequence);
        continue;
      }
      if (!task && outcome.kind === "new" && application && plan) {
        result.taskId = await applyRoutingInTransaction(tx, context, plan, application, {
          lockedDelivery: context.delivery,
          reservedTaskId: outcome.taskId,
        });
        if (!result.taskId) throw new RoutingRetry("decision_leader_changed");
        [task] = await tx.select().from(tasks).where(eq(tasks.id, result.taskId));
      } else {
        if (!task) throw new RoutingRefusal("target_missing");
        let profile = profiles.get(context.delivery.id);
        if (!profile) {
          const claims = await tx
            .select()
            .from(taskSubscriptions)
            .where(
              and(
                eq(taskSubscriptions.taskId, task.id),
                eq(taskSubscriptions.keyScope, "decision-group"),
                eq(taskSubscriptions.key, rootKey),
                inArray(taskSubscriptions.status, ["open", "reopenable"]),
              ),
            );
          if (spec.continuationMs && !claims.some((claim) => claim.hardExpiresAt !== null))
            throw new RoutingRefusal("burst_expired");
          profile =
            (claims.length
              ? await readRoutingClaimProfile(tx, context.inbox, claims, true)
              : await readChannelRoutingProfile(tx, task)) ?? undefined;
        }
        if (!profile) throw new RoutingRefusal("holder_profile_rejects");
        const applied = await applyRoutingOwnerInTransaction(
          db,
          tx,
          context,
          profile,
          { userId: principals.get(context.delivery.id) },
          reopening,
        );
        if (applied.kind === "reopen") throw new DecisionGroupReopen(context, profile);
        if (applied.kind === "skip") {
          throw new RoutingRefusal(applied.reason);
        }
        const [settled] = await tx
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, context.delivery.id));
        if (settled?.status !== "settled") throw new RoutingDeferred("parent_unresolved");
        if (applied.kind === "input") {
          if ("documentAttachments" in applied.input)
            documentAttachments.push(applied.input.documentAttachments);
          if (applied.input.event) events.push(applied.input.event);
        }
        result.taskId = task.id;
      }
      through = skipExpiredDecisionSequences(state, sequence);
    }
    await tx
      .update(integrationInboxDeliveries)
      .set({ claimToken: null, claimUntil: null })
      .where(and(decisionMembersWhere(root.id), eq(integrationInboxDeliveries.claimToken, token)));
    // A continuation installed by the adapter inherits the ordering anchor, never a new deadline.
    if (task) {
      const key = decisionGroupClaimKey(rootKey);
      await lockRoutingKeys(tx, [key]);
      await tx
        .update(taskSubscriptions)
        .set({ orderingGroupId: root.id })
        .where(
          and(
            eq(taskSubscriptions.taskId, task.id),
            eq(taskSubscriptions.keyScope, key.scope),
            eq(taskSubscriptions.key, key.key),
            inArray(taskSubscriptions.status, ["open", "reopenable"]),
          ),
        );
    }
    const completedMembers = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(decisionMembersWhere(root.id));
    await tx
      .update(integrationInboxDeliveries)
      .set({
        decisionReserved: false,
        decisionActivatedAt: liveRoot.decisionActivatedAt ?? dbNow(),
        decisionState: {
          ...advancePastExpiredDecisions(state, through),
          phase: task ? "active" : "settled",
          runtimeThrough: contiguousDecisionFrontier(
            completedMembers,
            state.runtimeThrough,
            "runtime",
            through,
          ),
        },
        ...finishedDecisionGroupDemand,
      })
      .where(eq(integrationInboxDeliveries.id, root.id));
    await notify(tx, liveRoot, rootInbox, "activated");
  };
  try {
    await db.transaction(async (tx) => {
      await prelock(tx);
      await drain(tx);
    });
  } catch (error) {
    if (!(error instanceof DecisionGroupReopen)) throw error;
    const { context, profile } = error;
    const agent = await getCoordinatorAgentForTask(db, profile.task.id);
    if (!agent || !profile.claim) throw new RoutingRefusal("target_closed");
    const token = ulid();
    await db.transaction(async (tx) => {
      await prelock(tx);
      await tx.select().from(tasks).where(eq(tasks.id, profile.task.id)).for(TASK_ROW_LOCK);
      const members = await lockDecisionMembers(tx, root);
      const anchor = members.find((row) => row.id === root.id);
      if (!anchor) throw new RoutingRetry("decision_missing");
      assertDecisionGroupLease(anchor, claimToken, await dueWorkTime(tx));
      await tx
        .update(integrationInboxDeliveries)
        .set({
          claimToken: token,
          claimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
        })
        .where(eq(integrationInboxDeliveries.id, context.delivery.id));
    });
    const options: IntegrationReopenOptions = {
      authenticatedIntegrationDelivery: {
        deliveryId: context.delivery.id,
        claimToken: token,
        basis: {
          kind: "claim",
          taskSubscriptionId: profile.claim.id,
          generation: profile.claim.generation,
        },
      },
      beforeTaskLock: (tx) => prelock(tx, true),
      reopenParticipants: [
        {
          key: "routing-citation-owners",
          prelock: lockRoutingHumanTaskRefOwners,
          applyPinned: () => Promise.resolve(),
        },
      ],
      integrationSettlement: (tx, reopened) =>
        drain(tx, reopened.reopening ? { coordinatorId: reopened.agent.id } : undefined),
    };
    try {
      const opts = { ...options, source: "system" as const, userId: profile.task.createdBy };
      const blocked = hasConversationRetention(profile.task)
        ? await reopenConversationalTaskForAgent(db, profile.task.id, agent, opts).then((value) => {
            if (value.removalWait)
              throw new DecisionGroupRemovalWait(profile.task.id, context.delivery.id, token);
            return !value.reopened && !value.respawned;
          })
        : await reopenCompletedTaskForAgent(db, profile.task.id, agent, opts).then((value) => {
            if (value.outcome !== "blocked_pending_disposition") return false;
            if (value.removalWait)
              throw new DecisionGroupRemovalWait(profile.task.id, context.delivery.id, token);
            return true;
          });
      if (blocked) throw new RoutingDeferred("blocked_pending_disposition");
    } catch (error) {
      if (error instanceof Error && isRuntimeOfflineError(error))
        throw new RoutingDeferred("runtime_offline");
      throw error;
    }
  }
  await publishHumanTextAttachments(db, documentAttachments);
  if (application) await publishRoutingApplication(db, application);
  if (result.taskId && application)
    await startMaterializedTask(db, result.taskId, leader?.delivery.id ?? result.taskId);
  for (const event of events) await publishInsertedTaskEvent(db, event);
  if (result.taskId) {
    for (const context of contexts) await publishIntegrationTaskTitles(db, context, result.taskId);
    await ensurePendingInputsDrainableForTask(db, result.taskId);
  }
}

export function createDecisionGroupJob(db: AppDb): DueWorkJob<InboxDelivery> {
  ensureInboundFailureRegistry();
  const claim = defineDueClaim({
    ...columns,
    name: "integration-decision-group",
    directRangeClaim: true,
    extraPredicate: and(
      routingDeliveryLaneSql("scalar"),
      isNull(integrationInboxDeliveries.decisionGroupId),
      sql`${integrationInboxDeliveries.decisionState} IS NOT NULL`,
    ),
  });
  return {
    planCases: () => [
      ...claim.planCases(),
      {
        key: "integration-decision-group:exhausted",
        build: (owner) => exhaustedDecisionGroupCandidates(owner).getSQL(),
        exactEligibilityIndex: "integration_inbox_deliveries_decision_exhausted_idx",
      },
    ],
    name: "integration-decision-group",
    pollMs: 1000,
    concurrency: 4,
    drainBacklog: true,
    claim: async (owner, options, signal) => {
      await settleExhaustedDecisionGroups(owner, signal);
      return claimDueRows(owner, claim, { ...options, signal });
    },
    release: (row) => releaseDueRow(columns, row.id, row.decisionClaimToken),
    run: async (row) => {
      try {
        await withInboundDecisionGroup(row, () => drainClaimedDecisionGroup(db, row));
        const [live] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, row.id));
        return { next: live?.decisionDueAt ?? null, preserveRetry: live?.decisionDueAt != null };
      } catch (error) {
        if (error instanceof MessageTextAttachmentRequired) {
          await prepareMessageTextAttachment(
            db,
            { ...row, id: error.deliveryId },
            error.text,
            async (tx) => {
              if (!row.decisionKey || !row.decisionClaimToken)
                throw new RoutingRetry("decision_lease_lost");
              await lockDecisionGroup(tx, row.decisionKey);
              const members = await lockDecisionMembers(tx, row);
              const anchor = members.find((member) => member.id === row.id);
              if (!anchor || !members.some((member) => member.id === error.deliveryId))
                throw new RoutingRetry("decision_group_changed");
              assertDecisionGroupLease(anchor, row.decisionClaimToken, await dueWorkTime(tx));
            },
          );
          return { retryable: "decision_deferred" };
        }
        if (error instanceof DecisionGroupRemovalWait)
          return {
            next: null,
            fenceExternal: async (tx) => {
              if (!row.decisionKey || !row.decisionClaimToken)
                throw new RoutingRetry("decision_lease_lost");
              await lockDecisionGroup(tx, row.decisionKey);
              const next = await lockedFollowupRemovalRetryAt(tx, error.taskId, false);
              const members = await lockDecisionMembers(tx, row);
              const root = members.find((member) => member.id === row.id);
              const member = members.find((member) => member.id === error.memberId);
              const now = await dueWorkTime(tx);
              if (
                !root ||
                member?.claimToken !== error.memberToken ||
                !member.claimUntil ||
                member.claimUntil <= now ||
                member.status === "settled"
              )
                throw new RoutingRetry("decision_group_changed");
              assertDecisionGroupLease(root, row.decisionClaimToken, now);
              await setInboxRetentionOwner(tx, member.inboxId, error.taskId);
              await tx
                .update(integrationInboxDeliveries)
                .set({
                  claimToken: null,
                  claimUntil: null,
                  routingTrace: [
                    ...member.routingTrace.slice(-63),
                    {
                      step: "deferred",
                      reason: FOLLOWUP_REMOVAL_WAIT_CODE,
                    },
                  ],
                })
                .where(eq(integrationInboxDeliveries.id, member.id));
              return { next };
            },
          };
        if (
          error instanceof RoutingDeferred ||
          error instanceof RoutingRetry ||
          error instanceof RoutingHolderHandoff
        )
          return {
            retryable: "decision_deferred",
            external:
              error instanceof RoutingDeferred ? routingExternalReport(error.external) : undefined,
          };
        const permanentDestinationRefusal =
          error instanceof OutboxError &&
          [
            "destination_unauthorized",
            "disclosure_revoked",
            "channel_not_found",
            "channel_closed",
            "channel_not_postable",
          ].includes(error.code);
        if (error instanceof RoutingRefusal || permanentDestinationRefusal) {
          await failDecisionGroup(
            db,
            row,
            error instanceof RoutingRefusal ? error.reason : error.code,
          );
          const [live] = await db
            .select()
            .from(integrationInboxDeliveries)
            .where(eq(integrationInboxDeliveries.id, row.id));
          return { next: live?.decisionDueAt ?? null };
        }
        throw new Error("decision_group_failed");
      }
    },
    complete: async (row, outcome) => {
      await completeDueRow(db, {
        ...columns,
        id: row.id,
        token: row.decisionClaimToken ?? "",
        outcome,
      });
    },
  };
}

export async function processDecisionGroup(db: AppDb, id: string): Promise<void> {
  const job = createDecisionGroupJob(db);
  const rows = await claimDueRows(db, {
    ...columns,
    limit: 1,
    extraPredicate: and(eq(integrationInboxDeliveries.id, id), routingDeliveryLaneSql("scalar")),
  });
  for (const row of rows) {
    const outcome = await job.run(row);
    await job.complete(row, outcome);
  }
}

// Advance past every inspected root, including rows without a usable scalar key.
const decisionPageSize = 16;
const decisionCursors = new WeakMap<AppDb, string>();

function exhaustedDecisionGroupCandidates(db: AppDb, after?: string) {
  return db
    .select({
      id: integrationInboxDeliveries.id,
      decisionKey: integrationInboxDeliveries.decisionKey,
      scalar: routingDeliveryLaneSql("scalar"),
    })
    .from(integrationInboxDeliveries)
    .where(
      and(
        after ? gt(integrationInboxDeliveries.id, after) : undefined,
        isNotNull(integrationInboxDeliveries.decisionRetryGaveUpAt),
        isNull(integrationInboxDeliveries.decisionClaimToken),
        isNull(integrationInboxDeliveries.decisionGroupId),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.id))
    .limit(decisionPageSize);
}

/** Exhausted leases become visible skips/fresh-routing demand, never an abandoned reservation. */
async function settleExhaustedDecisionGroups(db: AppDb, signal?: AbortSignal): Promise<void> {
  const rows = await exhaustedDecisionGroupCandidates(db, decisionCursors.get(db));
  for (const row of rows) {
    if (signal?.aborted) return;
    decisionCursors.set(db, row.id);
    if (!row.scalar || !row.decisionKey) continue;
    const key = row.decisionKey;
    const claimed = await db.transaction(async (tx) => {
      await lockDecisionGroup(tx, key);
      const [live] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(and(eq(integrationInboxDeliveries.id, row.id), routingDeliveryLaneSql("scalar")))
        .for("update");
      if (
        !live?.decisionRetryGaveUpAt ||
        live.decisionClaimToken ||
        live.decisionGroupId !== null ||
        live.decisionKey !== key
      )
        return null;
      const token = ulid();
      const [reserved] = await tx
        .update(integrationInboxDeliveries)
        .set({
          decisionClaimToken: token,
          decisionClaimUntil: new Date((await dueWorkTime(tx)).getTime() + 60_000),
          decisionRetryGaveUpAt: null,
          decisionRetryAttempts: 0,
          decisionRetryNotBefore: null,
          decisionRetryFirstFailedAt: null,
          decisionRetryLastError: null,
          decisionDueAt: null,
        })
        .where(eq(integrationInboxDeliveries.id, live.id))
        .returning();
      return reserved ?? null;
    });
    if (!claimed) continue;
    await failDecisionGroup(db, claimed, "decision_retry_exhausted");
    const [live] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, row.id));
    await completeDueRow(db, {
      ...columns,
      id: row.id,
      token: claimed.decisionClaimToken ?? "",
      outcome: { next: live?.decisionDueAt ?? null },
    });
  }
  if (!signal?.aborted && rows.length < decisionPageSize) decisionCursors.delete(db);
}
