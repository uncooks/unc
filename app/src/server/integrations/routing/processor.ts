import { FOLLOWUP_REMOVAL_WAIT_CODE } from "@/server/engine/agent-data-removal-state";
import { lockedFollowupRemovalRetryAt } from "@/server/engine/agent-data-removal";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import { checkHeldWriter, prepareHeldPrivacy, isHeldRoute } from "../forge/held-route";
import { owedTaskId, recheckScalarDeferral, retireParkedInput } from "./owed-input";
import {
  checkFrozenForgeCandidateRoute,
  ForgeSemanticDuplicate,
  lockRemoteRouting,
  matchesFrozenForgeCandidate,
  prepareForgeRoutingWinner,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "../forge/remote-routing";
import {
  forgeRuntimeWaitCode,
  isForgeRuntimeWaitCode,
  publicRoutingRetryReason,
} from "./runtime-wait";
import {
  deliveryClaimClass,
  runnableDeliverySql,
  stagedDeliveryCandidates,
} from "./delivery-claim";
import { explicitBatchClaimProbe, idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { onCollectorDiscard, runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { describeDbError } from "@/server/db/error";
import {
  lockFailureRecipientCandidates,
  readReceiptTaskId,
  recordDeadLetterTaskEvents,
} from "./dead-letter-events";
import { BACKGROUND_SWEEP_WATCHDOG_MS, runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { ValidationCancellationConflictError } from "@/server/engine/validation-cancellation-errors";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import {
  ensureInboundFailureRegistry,
  withInboundDelivery,
  gateInboundDelivery,
  inboundObservationNeedsSettlement,
  routingExternalReport,
} from "./external-failure";
import {
  inboundFailureObservationSql,
  inboundDeliverySuppressedSql,
  inboundDeliveryCauseSuppressedSql,
} from "./external-failure-sql";
import { routeExternalBot } from "./passive-context";
import { readEarlyIgnoredDisposition } from "./early-disposition";
import type { RoutingTitleMutation } from "./task-title";
import { hasRetraction, readMutationOrigin } from "./mutation-origin";
import { routingRefusalDecision } from "./settlement";
import { notifyProjectSelectionRefusal } from "./project-refusal";
import { MessageTextAttachmentRequired, prepareMessageTextAttachment } from "./message-render";
import { ulid } from "ulid";
import {
  lockRoutingHumanTaskRefAuthorities,
  lockRoutingHumanTaskRefOwners,
  prepareRoutingHumanDocumentRefParticipants,
} from "./human-document-refs";
import { withRoutingAuthorityPrefix } from "./access-fence";
import { routeRearmedIntegrationInput } from "./rearmed-mutation";
import { lockDecisionGroup } from "./decision-lock";
import {
  routeDecisionGroup,
  processDecisionGroup,
  createDecisionGroupJob,
} from "./decision-groups";
import {
  publishHumanTextAttachments,
  type HumanTextAttachments,
} from "@/server/engine/human-text-attachments";
import { RoutingIdentityChanged, RoutingRemovalDeferred } from "./settlement-errors";
import { setInboxRetentionOwner, waitsForRemoval } from "./delivery-owner";
import { routeIdentityHold, expireStagedIdentities, expireLeasedHold } from "./identity-holds";
import {
  effectiveInbox,
  loadEffectiveInbox,
  prepareOccurrence,
  resetPreparedOccurrence,
} from "./occurrence-preparation";
import { CodeOwnershipObservationChanged } from "./code-ownership";
import { LifecyclePolicyBusyError } from "@/server/db/lifecycle-policy-busy";
import { prepareRoutingCodeTarget, type RoutingCodeTargetPreparation } from "./code-target";
import { logRoutingDiagnostic } from "./diagnostics";
import { startRoutedTask } from "@/server/engine/routed-task-start";
import {
  evaluateRoutingDecision,
  planCreateCandidates,
  withFollowUpOwnerSkip,
  withUnsupportedMatch,
  readPreIdentityRoutingDecision,
} from "./decision";
import { publicErrorMessage } from "@/server/public-error";
import { dbNow } from "@/server/db/sql-clock";
import { ensureRoutingProviders } from "./providers";
import {
  prepareOriginalSubject,
  lockOriginalDestination,
  StagedSenderIneligible,
  authorizeUnroutedActor,
  discardStagedSubject,
  routeIdentityHeldDeletion,
} from "./mutations";
import { and, or, sql, eq, isNull, isNotNull, gt } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import { getDb, type AppDb } from "@/server/db/client";
import type { CandidateSnapshot, RenderedIntent, IntegrationActor } from "@/server/db/json-types";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationReceipts,
  externalFailureBlockedWork,
  openIntegrationDeliveryStatusSql,
} from "@/server/db/schema";
import { disableTransactionJit, withoutJit } from "@/server/db/jit";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  claimDueRows,
  completeDueRow,
  releaseDueRow,
  registeredDueWorkJobs,
  registerDueWorkJob,
  runDueWorkJobBatch,
  type DueWorkJob,
  type DueWorkOutcome,
} from "@/server/scheduler/due-work";
import { integrationDeliveryColumns } from "@/server/scheduler/due-work-columns";
import {
  getIntegrationProvider,
  type InboxDelivery,
  type InboxOccurrence,
  type SenderResolution,
} from "./registry";
import { prepareRoutingWitness, withEffectiveActor } from "./eligibility";
import { PrivateAccessTargetChanged } from "./private-access";
import { routeExistingClaims, settleRoutingHolderHandoff } from "./claims";
import { routeFollowUpLoops } from "./followup";
import {
  checkForgeCreateOwner,
  LateForgeOwnerHandoff,
  materializeIntegrationTask,
  prelockMaterializationRuntimeForRefs,
  probeMaterializationHolder,
  materializationChannels,
  RoutingHolderHandoff,
  type RoutingRevision,
} from "./materialize";
import { prepareTaskChannelDestinations } from "./channel-destinations";
import { deliverExplicitTarget } from "./explicit-target";
import {
  deferHeldWithdrawal,
  lockRoutingDelivery,
  RoutingRefusal,
  RoutingRetry,
  RoutingDeferred,
  settleRoutingDelivery,
} from "./settlement";
import { readSenderLinkingUnavailable } from "./sender-linking";
import type { ConditionResult } from "./template-language/conditions";
import { declareCiHandoffSettled } from "../forge/ci-handoff";
import {
  isStagedForgeDelivery,
  discoveryLaneSql,
  routingDeliveryLaneSql,
  type RoutingDeliveryLane,
} from "./delivery-lane";
import { holdForgeInput } from "./pending-root";
import { dueWorkTime } from "@/server/scheduler/due-work-time";

export interface RoutingPlan {
  heldClaim?: import("./owner-delivery").OwnerRoutingProfile["claim"];
  previousChannelContext?: import("@/server/db/json-types").PreviousChannelContext;
  decision:
    | "created"
    | "ignored"
    | "refused"
    | "followup"
    | "deduped"
    | "held"
    | "awaiting_identity"
    | "awaiting_decision"
    | "action";
  runAsUserId?: string | null;
  pending?: "permission_witness"[];
  targetTaskId?: string | null;
  reason: string | null;
  unsupportedMatch?: true;
  hasEnabledCreateCandidate?: boolean;
  candidate: CandidateSnapshot | null;
  revision: RoutingRevision | null;
  conditionResults: ConditionResult[];
  renderedIntent: RenderedIntent | null;
}
export interface RoutingStageContext {
  heldPrivacy?: { key: string; token: string | null; checkedAt: number };
  inbox: InboxOccurrence;
  delivery: InboxDelivery;
  witness: JsonValue | null;
  mutationStagingAuthority?: JsonValue | null;
  senderResolution?: SenderResolution;
  senderLinkingUnavailable?: boolean;
  plan?: RoutingPlan;
  codeTargetPreparation?: RoutingCodeTargetPreparation;
  claimFilterMismatch?: boolean;
  createOnly?: boolean;
  groupRearmed?: boolean;
  titleMutations?: RoutingTitleMutation[];
  selectionActor?: IntegrationActor;
  selectionWitness?: JsonValue | null;
  /** Undefined leaves durable evidence in effect; null invalidates it for this run. */
  latestFailureOwner?: string | null;
  lateForgeOwnerTaskId?: string;
  beforeCreateApplication?: () => Promise<void>;
}
interface StagedForgeProcessingOptions {
  /** Optional barrier outside locks, immediately before the live create application. */
  beforeCreateApplication?: () => Promise<void>;
}
/** A stage owns its fenced transactions. True means it durably handled the delivery. */
export type RoutingStageHook = (db: AppDb, context: RoutingStageContext) => Promise<boolean>;
const stages: Partial<
  Record<
    | "identity"
    | "attachments"
    | "claims"
    | "decision"
    | "followup"
    | "input_mutation"
    | "capability_press",
    RoutingStageHook
  >
> = {};
export function registerRoutingStage(stage: keyof typeof stages, hook: RoutingStageHook): void {
  if (stages[stage]) throw new Error(`Routing stage already registered: ${stage}`);
  stages[stage] = hook;
}

/** Pure planning: no locks, inserts or updates, including in dry-run mode. */
export async function planRouting(
  tx: Tx,
  delivery: InboxDelivery,
  options: {
    dryRun: boolean;
    onlyLoopId?: string;
    inbox?: InboxOccurrence;
    viewerUserId?: string;
    senderLinkingUnavailable?: boolean;
  },
): Promise<RoutingPlan> {
  const inbox = options.inbox ?? (await loadEffectiveInbox(tx, delivery));
  if (!inbox) throw new Error("Routing inbox is missing");
  return options.dryRun
    ? evaluateRoutingDecision(tx, delivery, inbox, {
        viewerUserId: options.viewerUserId,
        senderLinkingUnavailable: options.senderLinkingUnavailable,
      })
    : planCreateCandidates(
        tx,
        delivery,
        inbox,
        options.onlyLoopId,
        options.senderLinkingUnavailable,
      );
}

export async function prepareRoutingApplication(
  db: AppDb,
  context: RoutingStageContext,
  plan: RoutingPlan,
) {
  const { inbox } = context;
  if (inbox.actor.isBot && plan.revision?.runAsUserId)
    inbox.wakeBotDestinationSponsor = {
      projectId: plan.revision.projectId,
      userId: plan.revision.runAsUserId,
    };
  context.codeTargetPreparation =
    plan.decision === "created" &&
    plan.revision?.config.action === "create" &&
    plan.revision.config.workOn === "trigger_pr_head"
      ? await prepareRoutingCodeTarget(db, inbox, plan.revision)
      : undefined;
  const revision = plan.revision;
  const channelDestinations = prepareTaskChannelDestinations(
    plan.decision === "created" && revision
      ? materializationChannels(inbox, revision).map((channel) => ({
          accountId: inbox.accountId,
          projectId: revision.projectId,
          channel,
          actor: inbox.actor,
          inbox,
          stage: "materialize" as const,
        }))
      : [],
  );
  return {
    channelDestinations,
    documentAttachments: [] as HumanTextAttachments[],
    reservedTaskId: ulid(),
  };
}
export type RoutingApplication = Awaited<ReturnType<typeof prepareRoutingApplication>>;

/** Acquire provider/project fences before a caller's group, task or delivery locks. */
export async function lockRoutingApplicationAuthority(
  tx: Tx,
  context: RoutingStageContext,
  plan: RoutingPlan,
  application: RoutingApplication,
  options: { ownPrefix?: true } = {},
): Promise<void> {
  const { inbox, delivery } = context;
  await lockRemoteRouting(tx, inbox);
  const candidate = plan.candidate;
  if (!candidate) return;
  const remote = remoteRoutingEvidence(inbox);
  if (
    remote &&
    (!matchesFrozenForgeCandidate(inbox, candidate) ||
      (plan.decision === "created" && remote.routing.createProjectId !== candidate.projectId))
  )
    throw new RoutingRefusal("destination_access_revoked");
  if (remote && plan.decision === "created") await checkHeldWriter(tx, context, plan);
  if (remote && plan.decision === "created") await checkForgeCreateOwner(tx, inbox);
  await prepareForgeRoutingWinner(tx, inbox, delivery);
  delivery.destinationProjectId = candidate.projectId;
  if (plan.decision === "created")
    await prepareRoutingHumanDocumentRefParticipants(tx, [
      {
        inbox,
        delivery,
        creating: true,
        taskId: application.reservedTaskId,
        projectId: candidate.projectId,
        machineUserId: plan.revision?.runAsUserId ?? "",
      },
    ]);
  const acquire = () =>
    lockOriginalDestination(tx, {
      inbox,
      machineUserId: plan.revision?.runAsUserId ?? "",
      projectId: candidate.projectId,
      stage: "materialize",
      subscriptionId: candidate.subscriptionId,
      deferPrincipal: true,
      additionalFences: application.channelDestinations.fences,
    });
  const access = options.ownPrefix
    ? await withRoutingAuthorityPrefix(tx, async () => {
        const value = await acquire();
        if (!("refused" in value)) {
          await lockRoutingHumanTaskRefAuthorities(tx);
          if (plan.decision === "created" && plan.revision)
            await prelockMaterializationRuntimeForRefs(tx, inbox, plan.revision);
        }
        return value;
      })
    : await acquire();
  if ("refused" in access) throw new RoutingRefusal(access.refused);
  const route = await checkFrozenForgeCandidateRoute(tx, inbox, candidate, true);
  if ("refused" in route) throw new RoutingRefusal(route.refused);
  if (access.refreshedFrozen)
    delivery.routingTrace = [
      ...delivery.routingTrace,
      { step: "authority", reason: "access_revision_refreshed" },
    ];
}

/** Transactional writer shared by single deliveries and an atomic ordered group drain. */
export async function applyRoutingInTransaction(
  tx: Tx,
  context: RoutingStageContext,
  plan: RoutingPlan,
  application: RoutingApplication,
  options: { lockedDelivery?: InboxDelivery; reservedTaskId?: string } = {},
): Promise<string | null> {
  const { inbox, delivery } = context;
  await lockRemoteRouting(tx, inbox);
  const live = options.lockedDelivery ?? (await lockRoutingDelivery(tx, delivery));
  if (plan.decision === "created" && plan.candidate && plan.revision && plan.renderedIntent) {
    const keys = await probeMaterializationHolder(tx, {
      inbox,
      revision: plan.revision,
      intent: plan.renderedIntent,
    });
    const [current] = await tx
      .select({ routingTrace: integrationInboxDeliveries.routingTrace })
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, live.id));
    const trace = current?.routingTrace ?? live.routingTrace;
    live.routingTrace = [
      ...trace,
      ...delivery.routingTrace.filter(
        (entry) =>
          !trace.some((stored) => stored.step === entry.step && stored.reason === entry.reason),
      ),
    ].slice(-64);
    await tx
      .update(integrationInboxDeliveries)
      .set({ routingTrace: live.routingTrace })
      .where(eq(integrationInboxDeliveries.id, live.id));
    return materializeIntegrationTask(tx, {
      inbox,
      delivery: live,
      candidate: plan.candidate,
      revision: plan.revision,
      intent: plan.renderedIntent,
      witness: context.witness,
      codeTargetPreparation: context.codeTargetPreparation,
      keys,
      channelDestinations: application.channelDestinations,
      selectionActor: context.selectionActor,
      selectionWitness: context.selectionWitness,
      documentAttachments: application.documentAttachments,
      reservedTaskId: options.reservedTaskId ?? application.reservedTaskId,
    });
  }
  const ownerSkip = delivery.routingTrace.findLast(
    (entry) =>
      entry.step === "followup" &&
      (entry.reason === "owner_closed" || entry.reason === "owner_reopen_expired"),
  );
  const reason = withFollowUpOwnerSkip(plan, ownerSkip?.reason).reason;
  await settleRoutingDelivery(
    tx,
    live,
    plan.decision === "refused" ? "refused" : "ignored",
    reason,
    { routingTrace: delivery.routingTrace },
  );
  return null;
}

export async function publishRoutingApplication(
  db: AppDb,
  application: RoutingApplication,
): Promise<void> {
  await publishHumanTextAttachments(db, application.documentAttachments);
}

export async function applyRouting(
  db: AppDb,
  context: RoutingStageContext,
  plan: RoutingPlan,
): Promise<void> {
  const application = await prepareRoutingApplication(db, context, plan);
  if (plan.decision === "created") await context.beforeCreateApplication?.();
  const taskId = await db.transaction(async (tx) => {
    // Discovery must register the shared project batch before entering the provider prefix.
    await lockRoutingApplicationAuthority(tx, context, plan, application, { ownPrefix: true });
    const groupKey = getIntegrationProvider(context.inbox.provider).eventTypes[
      context.inbox.eventType
    ]?.decisionGroup?.key(context.inbox);
    if (groupKey && plan.decision === "created") {
      await lockDecisionGroup(tx, groupKey);
      const [reserved] = await tx
        .select()
        .from(integrationInboxDeliveries)
        .where(
          and(
            eq(integrationInboxDeliveries.decisionKey, groupKey),
            eq(integrationInboxDeliveries.decisionReserved, true),
            isNull(integrationInboxDeliveries.decisionGroupId),
          ),
        );
      if (reserved) throw new RoutingDeferred("decision_reservation_pending");
    }
    await lockRoutingHumanTaskRefOwners(tx);
    return applyRoutingInTransaction(tx, context, plan, application);
  });
  await publishRoutingApplication(db, application);
  if (
    taskId &&
    (!isStagedForgeDelivery(context.inbox) ||
      (!context.inbox.actor.machine && !context.inbox.actor.isBot))
  )
    await startMaterializedTask(db, taskId, context.delivery.id);
}

/** Kick durable routed first-start demand after the creation transaction commits. */
export async function startMaterializedTask(
  db: AppDb,
  taskId: string,
  deliveryId: string,
): Promise<void> {
  try {
    await startRoutedTask(db, taskId);
  } catch {
    logRoutingDiagnostic({
      stage: "postcommit",
      code: "retryable_failure",
      reason: "delivery_committed",
      ids: { deliveryId },
    });
  }
}

function resetClaimFilterMismatch(context: RoutingStageContext): void {
  context.claimFilterMismatch = false;
}

async function routeLateForgeOwner(db: AppDb, context: RoutingStageContext, taskId: string) {
  if (isHeldRoute(context.delivery)) throw new RoutingRefusal("owner_changed");
  if (context.lateForgeOwnerTaskId && context.lateForgeOwnerTaskId !== taskId)
    throw new RoutingRefusal("owner_changed");
  context.lateForgeOwnerTaskId = taskId;
  context.plan = undefined;
  context.delivery.routingTrace = [
    ...context.delivery.routingTrace.slice(-63),
    { step: "authority", reason: "late_forge_owner" },
  ];
  if (await prepareOriginalSubject(db, context)) return;
  if (!context.createOnly) {
    if (await routeExistingClaims(db, context)) return;
    if ((await routeFollowUpLoops(db, context)).handled) return;
  }
  throw new RoutingRefusal("owner_unauthorized");
}
async function dispatch(db: AppDb, context: RoutingStageContext): Promise<void> {
  const { delivery } = context;
  resetClaimFilterMismatch(context);
  if (delivery.decisionSequence && delivery.status === "pending" && delivery.taskId) {
    const [root] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, delivery.decisionGroupId ?? delivery.id));
    context.groupRearmed =
      !!root?.decisionState && root.decisionState.drainedThrough >= delivery.decisionSequence;
  }
  if (context.groupRearmed || (delivery.inputRearmedAt && isStagedForgeDelivery(context.inbox))) {
    await routeRearmedIntegrationInput(db, context);
    return;
  }
  if (delivery.decisionSequence) {
    try {
      await processDecisionGroup(db, delivery.decisionGroupId ?? delivery.id);
    } catch {
      throw new RoutingDeferred("decision_group_pending");
    }
    return;
  }
  if (delivery.status === "awaiting_decision" && !delivery.decisionSequence) {
    if (stages.decision && (await stages.decision(db, context))) return;
  }
  const type = getIntegrationProvider(context.inbox.provider).eventTypes[context.inbox.eventType];
  if (type?.routing === "identity_only") {
    if (await (stages.identity ?? routeIdentityHold)(db, context)) return;
    await db.transaction(async (tx) => {
      await authorizeUnroutedActor(tx, context);
      const live = await lockRoutingDelivery(tx, delivery);
      await settleRoutingDelivery(tx, live, "ignored", "identity_linked");
    });
    return;
  }
  if (
    getIntegrationProvider(context.inbox.provider).supportsPendingIdentity &&
    type?.routing !== "explicit_target" &&
    (context.inbox.eventClass === "fresh" || context.inbox.eventClass === "state_fact")
  ) {
    const unroutable = await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, context.inbox);
      const groupKey = type?.decisionGroup?.key(context.inbox);
      if (groupKey) await lockDecisionGroup(tx, groupKey);
      const noDemand = await readPreIdentityRoutingDecision(tx, delivery, context.inbox, "live", {
        senderLinkingUnavailable: context.senderLinkingUnavailable,
      });
      if (!noDemand) return false;
      if (noDemand.decision === "refused") throw new RoutingRefusal(noDemand.reason ?? "no_loop");
      const live = await lockRoutingDelivery(tx, delivery);
      await settleRoutingDelivery(tx, live, "ignored", noDemand.reason);
      return true;
    });
    if (unroutable) return;
  }
  if (await (stages.identity ?? routeIdentityHold)(db, context)) return;
  if (await prepareOriginalSubject(db, context)) return;
  if (await routeExternalBot(db, context)) return;
  const { inbox } = context;
  if (stages.attachments) {
    if (await stages.attachments(db, context)) return;
  } else if (inbox.attachments?.length) throw new RoutingRefusal("unsupported_class");
  if (!type) throw new RoutingRefusal("unsupported_class");
  if (type.routing === "explicit_target") {
    await deliverExplicitTarget(db, context);
    return;
  }
  if (inbox.eventClass === "input_mutation" || inbox.eventClass === "capability_press") {
    const hook = stages[inbox.eventClass];
    if (hook && (await hook(db, context))) return;
    throw new RoutingRefusal("unsupported_class");
  }
  if (isStagedForgeDelivery(inbox) && (type.decisionGroup || type.needsDecision)) {
    await db.transaction(async (tx) =>
      holdForgeInput(tx, await lockRoutingDelivery(tx, delivery), "decision_unavailable"),
    );
    return;
  }
  if (!context.createOnly && type.decisionGroup && (await routeDecisionGroup(db, context))) return;
  if (!context.createOnly && (await (stages.claims ?? routeExistingClaims)(db, context))) return;
  if (
    !context.createOnly &&
    !context.claimFilterMismatch &&
    (type.needsDecision || delivery.decisionActivatedAt)
  ) {
    if (stages.decision && (await stages.decision(db, context))) return;
  }
  const plan = context.claimFilterMismatch
    ? undefined
    : (context.plan ??
      (await db.transaction(async (tx) => {
        await lockRemoteRouting(tx, inbox);
        return planRouting(tx, delivery, {
          dryRun: false,
          inbox,
          senderLinkingUnavailable: context.senderLinkingUnavailable,
        });
      })));
  let unsupportedFollowUpMatch = false;
  if (!context.createOnly) {
    if (stages.followup) {
      if (await stages.followup(db, context)) return;
    } else {
      const result = await routeFollowUpLoops(db, context, plan);
      if (result.handled) return;
      unsupportedFollowUpMatch = result.unsupportedMatch;
    }
  }
  if (context.claimFilterMismatch) {
    await db.transaction(async (tx) => {
      const live = await lockRoutingDelivery(tx, delivery);
      await settleRoutingDelivery(tx, live, "ignored", "claim_filter_mismatch", {
        routingTrace: delivery.routingTrace,
      });
    });
    return;
  }
  const canonical = isStagedForgeDelivery(inbox)
    ? await db.transaction(async (tx) => {
        await lockRemoteRouting(tx, inbox);
        return readFrozenForgeOwner(tx, inbox, { forCreate: plan?.decision === "created" });
      })
    : null;
  if (canonical) {
    if ("refused" in canonical) throw new RoutingRefusal(canonical.refused);
    if (!remoteRoutingEvidence(inbox)?.routing.owner)
      return routeLateForgeOwner(db, context, canonical.taskId);
    throw new RoutingRefusal("owner_unauthorized");
  }
  const projectRefusal = delivery.routingTrace.find((entry) => entry.step === "project_selection");
  if (projectRefusal) throw new RoutingRefusal(projectRefusal.reason);
  if (!plan) throw new Error("Routing create plan is missing");
  context.plan = withUnsupportedMatch(plan, unsupportedFollowUpMatch);
  try {
    await applyRouting(db, context, context.plan);
  } catch (error) {
    if (error instanceof LateForgeOwnerHandoff)
      return routeLateForgeOwner(db, context, error.taskId);
    if (!(error instanceof RoutingHolderHandoff)) throw error;
    context.plan = undefined;
    await settleRoutingHolderHandoff(db, context, error.claimIds);
  }
}
/** State-fact provider I/O stays well inside the 60s delivery claim, matching enrichment. */
const STATE_FACT_PREPARATION_TIMEOUT_MS = 30_000;

function transient(error: Error): boolean {
  return (
    error instanceof RoutingRetry ||
    error instanceof ValidationCancellationConflictError ||
    error instanceof ExternalCauseBusyError ||
    ("code" in error && ["55P03", "40001", "40P01"].includes(String(error.code))) ||
    ("cause" in error && error.cause instanceof Error && transient(error.cause))
  );
}
function effectiveFailureOwner(context: RoutingStageContext, delivery: InboxDelivery) {
  return context.latestFailureOwner === undefined
    ? delivery.failureOwnerTaskId
    : context.latestFailureOwner;
}

async function lockDeliveryWithFailureRecipients(
  tx: Tx,
  context: RoutingStageContext,
  waitTaskId?: string,
) {
  await lockRemoteRouting(tx, context.inbox);
  const [candidate] = await tx
    .select()
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.id, context.delivery.id));
  if (!candidate) throw new RoutingRetry("lost_lease");
  const locked = await lockFailureRecipientCandidates(tx, [
    ...(candidate.inputRearmedAt ? [await owedTaskId(tx, candidate.id)] : []),
    waitTaskId ?? effectiveFailureOwner(context, candidate),
    await readReceiptTaskId(tx, candidate.receiptId),
  ]);
  const live = await lockRoutingDelivery(tx, context.delivery, { allowMissingReceipt: true });
  const owner = waitTaskId ?? effectiveFailureOwner(context, live);
  const owners = locked.verify([
    ...(live.inputRearmedAt ? [await owedTaskId(tx, live.id)] : []),
    owner,
    await readReceiptTaskId(tx, live.receiptId),
  ]);
  if (!owners) throw new RoutingRetry("failure_owner_moved");
  return { live, owners, owner: owner && owners.has(owner) ? owner : null };
}

/** `routed.inbox` is the prepared occurrence once it returned from `dispatch`. */
async function processClaimedIntegrationDeliveryInternal(
  db: AppDb,
  delivery: InboxDelivery,
  routed: { inbox?: InboxOccurrence },
  lane: RoutingDeliveryLane,
  options?: StagedForgeProcessingOptions,
): Promise<void> {
  ensureRoutingProviders();
  const [loaded] = await db
    .select({
      inbox: integrationInbox,
      externalObservation: inboundFailureObservationSql(
        delivery.id,
        delivery.preparedOccurrence !== null,
      ),
    })
    .from(integrationInbox)
    .where(eq(integrationInbox.id, delivery.inboxId))
    .limit(1);
  if (!loaded) return;
  const { inbox, externalObservation } = loaded;
  if (isStagedForgeDelivery(inbox) !== (lane === "staged-forge"))
    throw new RoutingRetry("delivery_lane_changed");
  if (!delivery.receiptId) {
    await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      const live = await lockRoutingDelivery(tx, delivery, { allowMissingReceipt: true });
      await settleRoutingDelivery(tx, live, "refused", "receipt_expired");
    });
    return;
  }
  if (
    inboundObservationNeedsSettlement(externalObservation) &&
    (await db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      const live = await lockRoutingDelivery(tx, delivery, { allowMissingReceipt: true });
      if (!live.receiptId) {
        await settleRoutingDelivery(tx, live, "refused", "receipt_expired");
        return true;
      }
      return gateInboundDelivery(tx, live, inbox, externalObservation);
    }))
  )
    return;
  const context: RoutingStageContext = {
    inbox,
    delivery,
    witness: null,
    beforeCreateApplication: options?.beforeCreateApplication,
  };
  let contentPrepared = false;
  const readinessProvider = getIntegrationProvider(inbox.provider);
  async function settleUnavailable(inbox: InboxOccurrence, prepared: boolean): Promise<boolean> {
    if (!readinessProvider.routingAvailability) return false;
    return db.transaction(async (tx) => {
      await lockRemoteRouting(tx, inbox);
      const reason = await readinessProvider.routingAvailability?.(tx, {
        inbox,
        delivery,
        prepared,
        senderLinkingUnavailable: context.senderLinkingUnavailable ?? false,
      });
      if (!reason) {
        const remote = remoteRoutingEvidence(inbox);
        if (remote && !remote.routing.ownerRefusal)
          await prepareForgeRoutingWinner(tx, inbox, delivery);
        return false;
      }
      const live = await lockRoutingDelivery(tx, delivery);
      await settleRoutingDelivery(tx, live, "ignored", reason);
      return true;
    });
  }
  // Signed preparation belongs to this claim. Retrying a rolled-back settlement
  // rechecks the proof under lock without spending another provider read.
  const signedProof = lane === "staged-forge" && remoteRoutingEvidence(inbox)?.routing.tagProof;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (lane === "staged-forge") {
        if (!remoteRoutingEvidence(inbox)) throw new RoutingRefusal("destination_access_revoked");
        if (isHeldRoute(delivery) && (await expireLeasedHold(db, inbox, delivery))) return;
        if (
          delivery.status === "held" ||
          delivery.decisionKey ||
          delivery.decisionGroupId ||
          delivery.decisionSequence !== null ||
          delivery.status === "awaiting_decision" ||
          delivery.decisionActivation
        ) {
          await db.transaction(async (tx) =>
            holdForgeInput(
              tx,
              await lockRoutingDelivery(tx, delivery),
              delivery.reason === "parent_unresolved"
                ? "parent_unresolved"
                : "decision_unavailable",
            ),
          );
          return;
        }
        if (inbox.eventClass === "provider_state_fact")
          throw new RoutingRefusal("remote_forge_state_fact_unsupported");
      }
      if (lane === "staged-forge" && delivery.inputRearmedAt) {
        await routeRearmedIntegrationInput(db, context);
        return;
      }
      const earlyIgnored = await db.transaction(async (tx) => {
        await lockRemoteRouting(tx, inbox);
        if (delivery.status === "pending" && (await deferHeldWithdrawal(tx, delivery, inbox)))
          return true;
        const reason = await readEarlyIgnoredDisposition(tx, inbox);
        if (!reason) return false;
        const live = await lockRoutingDelivery(tx, delivery);
        await settleRoutingDelivery(tx, live, "ignored", reason);
        return true;
      });
      if (earlyIgnored) return;
      // Identity maintenance is DB-only; expiry cannot depend on fresh provider evidence.
      if (delivery.status === "awaiting_identity") {
        context.inbox = effectiveInbox(inbox, delivery);
        await (stages.identity ?? routeIdentityHold)(db, context);
        return;
      }
      if (inbox.eventClass === "provider_state_fact") {
        const provider = getIntegrationProvider(inbox.provider);
        if (!provider.applyStateFact) throw new RoutingRefusal("unsupported_class");
        await provider.prepareStateFact?.(db, {
          inbox,
          delivery,
          signal: AbortSignal.timeout(STATE_FACT_PREPARATION_TIMEOUT_MS),
          fence: async (tx) => {
            await lockRoutingDelivery(tx, delivery);
          },
        });
        const postCommit = await db.transaction(async (tx) => {
          const result = await provider.applyStateFact?.(tx, { inbox, delivery });
          if (!result) throw new RoutingRefusal("unsupported_class");
          const live = await lockRoutingDelivery(tx, delivery);
          await settleRoutingDelivery(tx, live, result.decision, result.reason);
          await tx.delete(integrationInbox).where(eq(integrationInbox.id, inbox.id));
          return result.postCommit ?? [];
        });
        if (postCommit.length) {
          try {
            await provider.runStateFactPostCommit?.(db, postCommit);
          } catch {
            logRoutingDiagnostic({
              stage: "postcommit",
              code: "unexpected_failure",
              reason: "delivery_committed",
            });
          }
        }
        return;
      }
      if (inbox.eventClass === "input_mutation") {
        const changed = await db.transaction(async (tx) => {
          await lockRemoteRouting(tx, inbox);
          const origin = await readMutationOrigin(tx, inbox);
          // Remote admission stays frozen. The mutation writer resolves the
          // committed subject and fences its actual destination under routing locks.
          if (!origin || remoteRoutingEvidence(inbox)) return false;
          const live = await lockRoutingDelivery(tx, delivery);
          const changed = delivery.createProjectId !== origin;
          const selection = {
            createProjectId: origin,
            destinationProjectId: origin,
            candidates: delivery.candidates.filter((candidate) => candidate.projectId === origin),
            routingTrace: delivery.routingTrace.filter(
              (entry) => entry.step !== "project_selection",
            ),
          };
          await tx
            .update(integrationInboxDeliveries)
            .set(selection)
            .where(eq(integrationInboxDeliveries.id, live.id));
          Object.assign(delivery, selection);
          return changed;
        });
        if (changed) contentPrepared = false;
        // A signed retraction creates no work and must retire a held original even
        // when its selected destination cannot accept new input.
        if (await routeIdentityHeldDeletion(db, context)) return;
      }
      context.senderLinkingUnavailable = await readSenderLinkingUnavailable(db, inbox);
      // A linked hold is still unconsumed. Poll before the ordinary loop gate
      // can mistake a temporary sign-in outage for a lack of routing demand.
      if (lane === "staged-forge" && isHeldRoute(delivery) && context.senderLinkingUnavailable) {
        context.inbox = effectiveInbox(inbox, delivery);
        await routeIdentityHold(db, context);
        return;
      }
      if (await settleUnavailable(contentPrepared ? context.inbox : inbox, contentPrepared)) return;
      if (!contentPrepared) {
        if (inbox.eventClass === "input_mutation")
          context.mutationStagingAuthority = await readinessProvider.mutationStaging?.prepare(db, {
            inbox,
            delivery,
          });
        context.inbox = await prepareOccurrence(
          db,
          inbox,
          delivery,
          context.senderLinkingUnavailable,
        );
        if (await settleUnavailable(context.inbox, true)) return;
        const resolveSender = async () =>
          context.inbox.eventClass === "capability_press"
            ? null
            : (context.inbox.actor.uncUserId ??
              (await db.transaction(
                (tx) =>
                  readinessProvider.resolveSender?.(tx, context.inbox) ?? Promise.resolve(null),
              )));
        // If a sender links during the permission read, hold arming detects
        // the change and retries both reads instead of using an unlinked proof.
        if (lane === "staged-forge") context.senderResolution = await resolveSender();
        context.witness = await prepareRoutingWitness(db, context.inbox);
        await prepareHeldPrivacy(db, context);
        if (lane === "scalar") context.senderResolution = await resolveSender();
        if (delivery.decisionActivation) {
          context.selectionActor = delivery.decisionActivation.actor;
          context.selectionWitness = await prepareRoutingWitness(
            db,
            withEffectiveActor(context.inbox, context.selectionActor),
          );
        }
        contentPrepared = true;
      }
      context.plan = undefined;
      await dispatch(db, context);
      routed.inbox = context.inbox;
      return;
    } catch (caught) {
      if (caught instanceof ForgeSemanticDuplicate) {
        await db.transaction(async (tx) => {
          await lockRemoteRouting(tx, context.inbox);
          const live = await lockRoutingDelivery(tx, delivery);
          await settleRoutingDelivery(tx, live, "deduped", "forge_semantic_duplicate");
        });
        return;
      }
      if (signedProof && caught instanceof RoutingRetry && caught.message === "lost_lease")
        throw caught;
      if (caught instanceof MessageTextAttachmentRequired) {
        await prepareMessageTextAttachment(db, context.delivery, caught.text);
        continue;
      }
      // Staged routing refuses to wait for the account's credential rows, so all three
      // tries can fall inside one short transaction, such as a runtime reconnecting.
      const locksBusy =
        lane === "staged-forge" && attempt === 2 && describeDbError(caught)?.code === "55P03";
      const error = locksBusy
        ? signedProof && contentPrepared
          ? new RoutingDeferred("tag_evidence_busy")
          : new RoutingDeferred("routing_locks_busy")
        : caught instanceof LifecyclePolicyBusyError
          ? new RoutingDeferred("lifecycle_policy_busy")
          : caught instanceof ExternalCauseBusyError
            ? new RoutingDeferred("external_cause_busy")
            : caught;
      const [committed] = await db
        .select({ status: integrationInboxDeliveries.status })
        .from(integrationInboxDeliveries)
        .where(eq(integrationInboxDeliveries.id, delivery.id));
      if (committed?.status === "settled") {
        logRoutingDiagnostic({
          stage: "postcommit",
          code: "unexpected_failure",
          reason: "delivery_committed",
        });
        return;
      }
      if (!(error instanceof Error)) throw new Error("integration_routing_failed");
      if (
        !contentPrepared &&
        inbox.eventClass !== "provider_state_fact" &&
        !(error instanceof RoutingDeferred) &&
        !(error instanceof RoutingRefusal) &&
        !transient(error)
      )
        throw error;
      if (error instanceof RoutingDeferred) {
        await db.transaction(async (tx) => {
          const waitTask = error instanceof RoutingRemovalDeferred ? error.taskId : undefined;
          const { live, owner } = await lockDeliveryWithFailureRecipients(tx, context, waitTask);
          if (waitTask || waitsForRemoval(live))
            await setInboxRetentionOwner(
              tx,
              live.inboxId,
              (waitTask ? owner : null) ?? live.taskId,
            );
          await tx
            .update(integrationInboxDeliveries)
            .set({
              destinationProjectId: delivery.destinationProjectId,
              failureOwnerTaskId: owner,
              ...(waitTask
                ? {
                    retryAttempts: 0,
                    retryFirstFailedAt: null,
                    retryNotBefore: null,
                    retryLastError: null,
                  }
                : {}),
              routingTrace: [
                ...live.routingTrace.slice(-63),
                {
                  step: "deferred",
                  reason: waitTask ? FOLLOWUP_REMOVAL_WAIT_CODE : error.reason,
                },
              ],
            })
            .where(eq(integrationInboxDeliveries.id, live.id));
        });
        throw error;
      }
      if (!(error instanceof RoutingRefusal) && !transient(error))
        logRoutingDiagnostic({
          stage: "processor",
          code: "unexpected_failure",
          reason: "delivery_failed",
        });
      if (error instanceof StagedSenderIneligible && attempt < 2) {
        if (lane === "scalar") await discardStagedSubject(db, context);
        else {
          // Reproject from this attempt's frozen original and the current subject.
          // Another eligible attempt may still use the staged mutation.
          context.inbox = effectiveInbox(inbox, delivery);
          contentPrepared = false;
        }
        continue;
      }
      if (transient(error) && attempt < 2) {
        if (error instanceof CodeOwnershipObservationChanged) {
          await resetPreparedOccurrence(db, delivery);
          contentPrepared = false;
        } else if (
          error instanceof PrivateAccessTargetChanged ||
          (lane === "staged-forge" && error instanceof RoutingIdentityChanged)
        )
          contentPrepared = false;
        continue;
      }
      const reason =
        error instanceof RoutingRefusal
          ? error.reason
          : lane === "staged-forge" && error instanceof StagedSenderIneligible
            ? "staged_sender_ineligible"
            : error instanceof CodeOwnershipObservationChanged
              ? "stale_head"
              : "dead_letter";
      await db.transaction(async (tx) => {
        await lockRemoteRouting(tx, context.inbox);
        if (!remoteRoutingEvidence(context.inbox))
          await notifyProjectSelectionRefusal(tx, context.inbox, delivery, reason);
        const { live, owners } =
          reason === "dead_letter" || delivery.inputRearmedAt
            ? await lockDeliveryWithFailureRecipients(tx, context)
            : {
                live: await lockRoutingDelivery(tx, delivery, { allowMissingReceipt: true }),
                owners: undefined,
              };
        const settledReason = live.receiptId ? reason : "receipt_expired";
        await settleRoutingDelivery(
          tx,
          live,
          routingRefusalDecision(settledReason),
          settledReason,
          {
            destinationProjectId: delivery.destinationProjectId,
            routingTrace: [
              ...live.routingTrace.slice(-62),
              {
                step: "settlement",
                reason:
                  error instanceof RoutingRefusal || error instanceof RoutingRetry
                    ? error.message.slice(0, 512)
                    : publicErrorMessage(error),
              },
            ],
            ...(context.plan?.candidate && context.plan.revision
              ? {
                  selectedSubscriptionId: context.plan.candidate.subscriptionId,
                  selectedLoopId: context.plan.candidate.loopId,
                  selectedRevisionId: context.plan.revision.id,
                  subscriptionSnapshot: context.plan.revision.config.trigger,
                  renderedIntent: context.plan.renderedIntent,
                }
              : {}),
          },
        );
        if (owners)
          await recordDeadLetterTaskEvents(tx, {
            deliveryId: live.id,
            provider: inbox.provider,
            eventType: inbox.eventType,
            reason: "dead_letter",
            ownerTaskIds: owners,
          });
      });
      return;
    }
  }
}
/** A scheduler must never receive a payload-bearing error or cause. */
export async function processClaimedIntegrationDelivery(
  db: AppDb,
  delivery: InboxDelivery,
  lane: RoutingDeliveryLane = "scalar",
  options?: StagedForgeProcessingOptions,
): Promise<void> {
  const routed: { inbox?: InboxOccurrence } = {};
  try {
    ensureInboundFailureRegistry();
    await withInboundDelivery(delivery, () =>
      processClaimedIntegrationDeliveryInternal(db, delivery, routed, lane, options),
    );
  } catch (error) {
    if (error instanceof RoutingRemovalDeferred) throw error;
    if (error instanceof RoutingDeferred) {
      const reason = [
        "runtime_offline",
        "blocked_pending_disposition",
        "scalar_predecessor",
        "mailbox_predecessor",
        "enrichment_pending",
        "ci_inventory_pending",
      ].includes(error.reason)
        ? error.reason
        : "delivery_deferred";
      throw new RoutingDeferred(reason, routingExternalReport(error.external));
    }
    logRoutingDiagnostic({
      stage: "processor",
      code: "retryable_failure",
      reason: "delivery_failed",
    });
    if (error instanceof Error && transient(error)) throw new RoutingRetry("delivery_retry");
    throw new Error("integration_routing_failed");
  }
  if (routed.inbox && lane === "scalar") await runAfterRouted(db, routed.inbox, delivery.id);
}
/**
 * Provider follow-up runs outside the delivery context, after routing committed:
 * the settled-delivery fence does not apply and a failure never changes the outcome.
 */
async function runAfterRouted(db: AppDb, inbox: InboxOccurrence, deliveryId: string) {
  try {
    await getIntegrationProvider(inbox.provider).afterRouted?.(db, { inbox, deliveryId });
  } catch {
    logRoutingDiagnostic({
      stage: "postcommit",
      code: "unexpected_failure",
      reason: "after_routed_failed",
    });
  }
}

async function runIntegrationDeliveryAttempt(
  db: AppDb,
  row: InboxDelivery,
  lane: RoutingDeliveryLane,
  options?: StagedForgeProcessingOptions,
): Promise<DueWorkOutcome> {
  try {
    await processClaimedIntegrationDelivery(db, row, lane, options);
    const [live] = await db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, row.id));
    return {
      next: live?.decisionSequence
        ? null
        : live?.status === "awaiting_decision"
          ? live.decisionExpiresAt
          : live?.status === "awaiting_identity" || live?.status === "pending"
            ? live.dueAt
            : null,
      preserveRetry: !isForgeRuntimeWaitCode(live?.retryLastError ?? null),
    };
  } catch (error) {
    if (error instanceof RoutingRemovalDeferred)
      return {
        next: null,
        fenceExternal: async (tx) => ({
          next: await lockedFollowupRemovalRetryAt(tx, error.taskId, true),
        }),
      };
    if (
      error instanceof RoutingDeferred &&
      (error.reason === "scalar_predecessor" || error.reason === "mailbox_predecessor")
    ) {
      return {
        next: new Date((await dueWorkTime(db)).getTime() + 30_000),
        preserveRetry: true,
        fenceExternal:
          error.reason === "scalar_predecessor"
            ? (tx) => recheckScalarDeferral(tx, row)
            : undefined,
      };
    }
    if (error instanceof RoutingDeferred)
      return {
        retryable:
          forgeRuntimeWaitCode(routingExternalReport(error.external)) ?? `deferred:${error.reason}`,
        external: routingExternalReport(error.external),
      };
    throw error;
  }
}

const integrationDeliveryExternalClaim = (
  lane: RoutingDeliveryLane,
  options?: { boundedLocks: boolean },
) => ({
  externalSettlement: async (owner: AppDbOrTx, row: InboxDelivery) => {
    await settleExhaustedRoutingDelivery(owner, { row, retryGaveUpAtExact: null }, lane, options);
  },
});
async function processIntegrationDeliveryInternal(
  db: AppDb,
  id: string,
  lane: RoutingDeliveryLane,
  options?: StagedForgeProcessingOptions,
): Promise<void> {
  const rows = await claimDueRows(db, {
    ...integrationDeliveryColumns,
    ...integrationDeliveryExternalClaim(lane),
    externalSuppressed: inboundDeliveryCauseSuppressedSql(),
    limit: 1,
    extraPredicate: and(
      runnableDeliverySql(),
      routingDeliveryLaneSql(lane),
      eq(integrationInboxDeliveries.id, id),
    ),
  });
  for (const row of rows) {
    const outcome = await runIntegrationDeliveryAttempt(db, row, lane, options);
    await completeDueRow(db, {
      ...integrationDeliveryColumns,
      id: row.id,
      token: row.claimToken ?? "",
      outcome,
    });
  }
  const [candidate] = await exhaustedRoutingDeliveryCandidates(db, { limit: 1, id });
  if (candidate?.row?.id && candidate.lane === lane)
    await settleExhaustedRoutingDelivery(db, { ...candidate, row: candidate.row }, lane);
}
export async function processIntegrationDelivery(db: AppDb, id: string): Promise<void> {
  await routingWorkerBoundary(() => processIntegrationDeliveryInternal(db, id, "scalar"));
}

/** @public Explicit staged composition; never invoked by a scalar wake or job. */
export async function processStagedForgeDelivery(
  db: AppDb,
  id: string,
  options?: StagedForgeProcessingOptions,
): Promise<void> {
  await routingWorkerBoundary(() =>
    processIntegrationDeliveryInternal(db, id, "staged-forge", options),
  );
}

async function routingWorkerBoundary<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    logRoutingDiagnostic({ stage: "worker", code: "retryable_failure", reason: "delivery_failed" });
    throw new Error("integration_routing_failed");
  }
}

const INTEGRATION_DELIVERY_POLL_MS = 1000;

/** Reserve before enqueue, including time spent waiting for a pool checkout.
 * The next poll rediscovers skipped work; never queue a trailing batch. */
function routingRecoveryGate(label: string, clock: () => number, throttleInline: boolean) {
  let running = false;
  let nextAt = -Infinity;
  return async (owner: AppDb, hasLeases: boolean, recover: (db: AppDb) => Promise<void>) => {
    if (running || ((hasLeases || throttleInline) && clock() < nextAt)) return;
    running = true;
    const run = async (root: AppDb) => {
      nextAt = clock() + INTEGRATION_DELIVERY_POLL_MS;
      try {
        await recover(root);
      } finally {
        running = false;
      }
    };
    if (!hasLeases) return run(owner);
    onCollectorDiscard(() => {
      running = false;
    });
    runAfterCommit(owner, label, (root) => routingWorkerBoundary(() => run(root)));
  };
}

export function createIntegrationDeliveryJob(
  db: AppDb,
  options: { clock?: () => number } = {},
): DueWorkJob<InboxDelivery> {
  return createRoutingDeliveryJob(db, "scalar", options);
}

/** @public Staged scan and wake target; no live registration. */
export function createStagedForgeDeliveryJob(db: AppDb): DueWorkJob<InboxDelivery> {
  return createRoutingDeliveryJob(db, "staged-forge", {});
}

function createRoutingDeliveryJob(
  db: AppDb,
  lane: RoutingDeliveryLane,
  options: { clock?: () => number },
): DueWorkJob<InboxDelivery> {
  ensureInboundFailureRegistry();
  const name = lane === "scalar" ? "integration-inbox-delivery" : "staged-forge-inbox-delivery";
  const clock = options.clock ?? (() => performance.now());
  const sweep = routingRecoveryGate("routing exhausted sweep", clock, true);
  const settleSuppressed = routingRecoveryGate("routing suppressed deliveries", clock, false);
  const DeliveryClaim = deliveryClaimClass();
  const { externalSettlement } = integrationDeliveryExternalClaim(lane, { boundedLocks: true });
  const claim = new DeliveryClaim(name, lane, externalSettlement);
  return {
    planCases: () => [
      ...claim.planCases(),
      ...(lane === "staged-forge"
        ? [
            {
              key: `${name}:explicit-candidate`,
              build: () => stagedDeliveryCandidates(),
              selectiveOn: [
                ...exhaustedRoutingPlanRules.selectiveOn,
                "integration_inbox_deliveries.due_at",
              ],
            },
          ]
        : []),
      {
        key: `${name}:exhausted`,
        build: (owner) => exhaustedRoutingDeliveryCandidates(owner).getSQL(),
        ...exhaustedRoutingPlanRules,
      },
      {
        key: `${name}:exhausted-candidate`,
        build: () => exhaustedRoutingProbe(),
        ...exhaustedRoutingPlanRules,
      },
      {
        key: `${name}:exhausted-resume-candidate`,
        build: () =>
          exhaustedRoutingProbe({ id: "80000000-0000-0000-0000-000000000000", claimUntil: null }),
        ...exhaustedRoutingPlanRules,
      },
      {
        key: `${name}:exhausted-page`,
        build: () => exhaustedRoutingDeliveryPage({ limit: EXHAUSTED_SWEEP_PAGE_SIZE }),
        ...exhaustedRoutingPlanRules,
      },
    ],
    name,
    pollMs: INTEGRATION_DELIVERY_POLL_MS,
    concurrency: 4,
    drainBacklog: true,
    probeExplicitBatch: lane === "staged-forge" ? true : undefined,
    claim: (owner, { limit, now, onPartialError }, signal) =>
      routingWorkerBoundary(async () => {
        if (lane === "staged-forge") {
          await expireStagedIdentities(db, limit, signal);
          signal?.throwIfAborted();
        }
        let emptyPage: { scan: ExhaustionScan | undefined } | undefined;
        const source = explicitBatchClaimProbe(owner)
          ? new DeliveryClaim(name, lane, externalSettlement, async (root, horizon) => {
              const scan = exhaustedSweepCursors[lane].get(owner);
              const [probe] = (
                await root.execute<{ ready: boolean }>(stagedDeliveryCandidates(horizon))
              ).rows;
              signal?.throwIfAborted();
              // Keep the free-key worklist independent of the delivery clocks.
              if (
                probe?.ready === false &&
                !(await root.execute(exhaustedRoutingProbe(scan?.after))).rows.length
              )
                emptyPage = { scan };
              return probe?.ready === false;
            })
          : claim;
        const claimed = await claimDueRows(owner, source, {
          limit,
          now,
          signal,
          onPartialError: () => {
            const error = new Error("integration_routing_failed");
            if (onPartialError) onPartialError(error);
            else console.error("[due-work] partial routing claim:", error);
          },
          handleSettlements: async (settle, hasLeases) => {
            if (!signal?.aborted) await settleSuppressed(owner, hasLeases, settle);
          },
        });
        if (signal?.aborted) return claimed;
        // Expired-lease completion can exhaust the retry budget. Never make
        // committed leases wait for the sweep's separate watchdog or publication.
        await sweep(owner, claimed.length > 0, (root) =>
          runWithTickWatchdog(
            { name: "routing exhausted sweep", deadlineMs: BACKGROUND_SWEEP_WATCHDOG_MS },
            (deadline) =>
              settleRoutingLaneExhaustion(
                root,
                lane,
                signal ? AbortSignal.any([signal, deadline]) : deadline,
                EXHAUSTED_SWEEP_PAGE_SIZE,
                emptyPage,
              ),
          ),
        );
        return claimed;
      }),
    release: (row) =>
      releaseDueRow(integrationDeliveryColumns, row.id, row.claimToken).map(
        (release) => (tx) => routingWorkerBoundary(() => release(tx)),
      ),
    run: (row) => routingWorkerBoundary(() => runIntegrationDeliveryAttempt(db, row, lane)),
    complete: (row, outcome) =>
      routingWorkerBoundary(async () => {
        await completeDueRow(db, {
          ...integrationDeliveryColumns,
          id: row.id,
          token: row.claimToken ?? "",
          outcome,
        });
      }),
  };
}
export function registerIntegrationRoutingJobs(db: AppDb): () => void {
  const unregister = [
    registerDueWorkJob(createIntegrationDeliveryJob(db)),
    registerDueWorkJob(createDecisionGroupJob(db)),
  ];
  return () => {
    for (const stop of unregister) stop();
  };
}
/** Best-effort latency optimization; the due scan is the durable guarantee. */
export function wakeIntegrationRouting(db: AppDb = getDb()): void {
  if (registeredDueWorkJobs().includes("integration-inbox-delivery"))
    void runDueWorkJobBatch(db, "integration-inbox-delivery").catch(() => {
      logRoutingDiagnostic({ stage: "wake", code: "unexpected_failure", reason: "wake_failed" });
    });
}

const exhaustedRoutingPlanRules = {
  selectiveOn: [
    "integration_inbox_deliveries.retry_gave_up_at",
    "integration_inbox_deliveries.claim_until",
    "external_failure_blocked_work.work_kind",
  ],
  exactEligibilityIndex: "integration_inbox_deliveries_exhausted_idx",
};

interface ExhaustionCursor {
  id: string;
  // Preserve PostgreSQL precision across a lease tie.
  claimUntil: string | null;
}

interface ExhaustionPage {
  after?: ExhaustionCursor;
  limit: number;
  id?: string;
}

function exhaustedRoutingProbe(after?: ExhaustionCursor) {
  // A single last free key proves whether any later key exists. Compare
  // outside the LIMIT so both initial and resumed probes cost one entry.
  return exhaustedRoutingDeliveryPage({ after, limit: 1 }, true);
}

/** One worklist: free rows and raw suppression witnesses in ID order, then
 * expired leases in (claim_until, id) order. Each arm seeks its own index;
 * only the bounded union needs to be sorted. Even stale links consume space. */
function exhaustedRoutingDeliveryPage({ after, id: target, limit }: ExhaustionPage, probe = false) {
  const { id, status, retryGaveUpAt, decisionSequence, claimToken, claimUntil } =
    integrationInboxDeliveries;
  const links = externalFailureBlockedWork;
  const direct = target ? sql`AND ${eq(id, target)}` : sql``;
  const exhausted = sql`${openIntegrationDeliveryStatusSql(status)} AND ${decisionSequence} IS NULL
    AND ${retryGaveUpAt} IS NOT NULL ${direct}`;
  const leaseSeek = after?.claimUntil
    ? sql`AND (${claimUntil}, ${id}) > (${after.claimUntil}::timestamptz, ${after.id}::uuid)`
    : sql``;
  const leases = sql`SELECT ${id}, ${claimUntil} FROM ${integrationInboxDeliveries}
    WHERE ${exhausted} AND ${claimUntil} IS NOT NULL AND ${claimUntil} <= ${dbNow()} ${leaseSeek}
    ORDER BY ${claimUntil}, ${id} LIMIT ${limit}`;
  if (after?.claimUntil) return leases;
  return sql`SELECT id, claim_until FROM (
    (SELECT * FROM (SELECT ${id}, NULL::timestamptz AS claim_until FROM ${integrationInboxDeliveries}
      WHERE ${exhausted} AND ${claimToken} IS NULL ${after && !probe ? sql`AND ${gt(id, after.id)}` : sql``}
      ORDER BY ${id} ${probe ? sql`DESC` : sql.empty()} LIMIT ${limit}) free ${probe && after ? sql`WHERE free.id > ${after.id}::uuid` : sql.empty()})
    UNION ALL
    (${leases})
    UNION ALL
    (SELECT witness.work_id::uuid AS id, NULL::timestamptz AS claim_until FROM (
      SELECT ${links.workId} FROM ${links}
      WHERE ${links.workKind} = 'integration_inbox_deliveries'
        ${after ? sql`AND ${gt(links.workId, after.id)}` : sql``}
        ${target ? sql`AND ${eq(links.workId, target)}` : sql``}
      ORDER BY ${links.workId} LIMIT ${limit}
    ) AS witness)
  ) AS inspected_page ORDER BY claim_until NULLS FIRST, id LIMIT ${limit}`;
}

function openExhaustionOwner() {
  const d = integrationInboxDeliveries;
  return and(
    openIntegrationDeliveryStatusSql(d.status),
    isNull(d.decisionSequence),
    or(isNull(d.claimToken), sql`${d.claimUntil} <= ${dbNow()}`),
  );
}

/** Keep the inspected ID even when no eligible delivery survives the point probe. */
export function exhaustedRoutingDeliveryCandidates(
  tx: AppDbOrTx,
  page: ExhaustionPage = { limit: EXHAUSTED_SWEEP_PAGE_SIZE },
) {
  const d = integrationInboxDeliveries;
  const inspectedId = sql<string>`inspected.id`;
  // Pin discovery to the worklist; a hash join could scan all delivery history.
  const owner = tx
    .select({
      id: d.id,
      retryAttempts: d.retryAttempts,
      failureOwnerTaskId: d.failureOwnerTaskId,
      receiptId: d.receiptId,
      retryGaveUpAtExact: sql<string | null>`${d.retryGaveUpAt}::text`.as("gave_up"),
      lane: discoveryLaneSql(sql`${d.inboxId}`).as("lane"),
    })
    .from(d)
    .where(and(eq(d.id, inspectedId), openExhaustionOwner()))
    .limit(1)
    .as("owner");
  return tx
    .select({
      inspectedId,
      inspectedClaimUntil: sql<string | null>`inspected.claim_until::text`,
      row: {
        id: owner.id,
        retryAttempts: owner.retryAttempts,
        failureOwnerTaskId: owner.failureOwnerTaskId,
        receiptId: owner.receiptId,
      },
      retryGaveUpAtExact: owner.retryGaveUpAtExact,
      lane: owner.lane,
    })
    .from(sql`(WITH inspected AS MATERIALIZED (${exhaustedRoutingDeliveryPage(page)})
      SELECT id, claim_until FROM inspected) AS inspected`)
    .leftJoinLateral(owner, sql`true`)
    .orderBy(sql`inspected.claim_until NULLS FIRST`, inspectedId);
}

function lockExhaustedDelivery(
  tx: AppDbOrTx,
  discovered: {
    row: Pick<InboxDelivery, "id" | "retryAttempts">;
    retryGaveUpAtExact: string | null;
  },
  lane: RoutingDeliveryLane,
) {
  const d = integrationInboxDeliveries;
  return tx
    .select({
      row: d,
      inbox: integrationInbox,
      externalObservation: inboundFailureObservationSql(
        sql`${d.id}`,
        sql`${d.preparedOccurrence} IS NOT NULL`,
      ),
    })
    .from(d)
    .innerJoin(integrationInbox, eq(integrationInbox.id, d.inboxId))
    .where(
      and(
        eq(d.id, discovered.row.id),
        eq(d.retryAttempts, discovered.row.retryAttempts),
        sql`${d.retryGaveUpAt} IS NOT DISTINCT FROM ${discovered.retryGaveUpAtExact}::timestamptz`,
        openExhaustionOwner(),
        routingDeliveryLaneSql(lane),
        or(isNotNull(d.retryGaveUpAt), inboundDeliverySuppressedSql()),
      ),
    )
    .for("update", { of: d, skipLocked: true });
}

/** Rows inspected per sweep pass. */
const EXHAUSTED_SWEEP_PAGE_SIZE = 100;

interface ExhaustionScan {
  after?: ExhaustionCursor;
}

/** Wrap each actual advance/reset so an in-flight witness cannot survive a cursor change. */
const exhaustedSweepCursors = {
  scalar: new WeakMap<AppDb, ExhaustionScan>(),
  "staged-forge": new WeakMap<AppDb, ExhaustionScan>(),
};

/**
 * Expired-lease completion can exhaust the generic budget without running the processor.
 * Each pass inspects one bounded page and resumes after it on the next pass, so contended
 * rows cannot hide later settleable ones and a backlog never prolongs the claim callback.
 */
export async function settleExhaustedRoutingDeliveries(
  db: AppDb,
  signal?: AbortSignal,
  pageSize = EXHAUSTED_SWEEP_PAGE_SIZE,
): Promise<void> {
  await settleRoutingLaneExhaustion(db, "scalar", signal, pageSize);
}

async function settleRoutingLaneExhaustion(
  db: AppDb,
  lane: RoutingDeliveryLane,
  signal?: AbortSignal,
  pageSize = EXHAUSTED_SWEEP_PAGE_SIZE,
  emptyPage?: { scan: ExhaustionScan | undefined },
): Promise<void> {
  signal?.throwIfAborted();
  const cursors = exhaustedSweepCursors[lane];
  const scan = cursors.get(db);
  const after = scan?.after;
  const page = { after, limit: pageSize };
  if (
    (emptyPage && scan === emptyPage.scan) ||
    (idleClaimProbe(db) &&
      !explicitBatchClaimProbe(db) &&
      !(await db.execute(exhaustedRoutingProbe(after))).rows.length)
  ) {
    signal?.throwIfAborted();
    if (after) cursors.set(db, {});
    return;
  }
  signal?.throwIfAborted();
  const candidates = await withoutJit(db, (tx) => exhaustedRoutingDeliveryCandidates(tx, page));
  signal?.throwIfAborted();
  const seen = new Set<string>();
  let last: ExhaustionCursor | undefined;
  try {
    for (const {
      inspectedId,
      inspectedClaimUntil,
      row,
      retryGaveUpAtExact,
      lane: owner,
    } of candidates) {
      signal?.throwIfAborted();
      last = { id: inspectedId, claimUntil: inspectedClaimUntil };
      if (seen.has(inspectedId)) continue;
      seen.add(inspectedId);
      if (!row?.id || owner !== lane) continue;
      await settleExhaustedRoutingDelivery(db, { row, retryGaveUpAtExact }, lane, { signal });
    }
    if (!signal?.aborted && candidates.length < pageSize) {
      if (after) cursors.set(db, {});
      last = undefined;
    }
  } finally {
    if (last) cursors.set(db, { after: last });
  }
}

async function settleExhaustedRoutingDelivery(
  db: AppDbOrTx,
  candidate: {
    row: Pick<InboxDelivery, "id" | "retryAttempts" | "failureOwnerTaskId" | "receiptId">;
    retryGaveUpAtExact: string | null;
  },
  lane: RoutingDeliveryLane,
  { signal, boundedLocks }: { signal?: AbortSignal; boundedLocks?: boolean } = {},
): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    // The rollback (or rollback to a savepoint) must complete before a busy
    // recipient is treated as a skipped victim.
    return await db.transaction(async (tx) => {
      await disableTransactionJit(tx);
      // The sweep also writes receipts, parked inputs and events. Roll back
      // this candidate on secondary lock contention and continue the page.
      if (signal || boundedLocks) await tx.execute(sql`SET LOCAL lock_timeout = '100ms'`);
      if (lane === "staged-forge") {
        const [loaded] = await tx
          .select({ inbox: integrationInbox })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(
            and(eq(integrationInboxDeliveries.id, candidate.row.id), routingDeliveryLaneSql(lane)),
          );
        if (!loaded) return false;
        if (!(await lockRemoteRouting(tx, loaded.inbox, { nonWaiting: true }))) return false;
      }
      const locked = await lockFailureRecipientCandidates(
        tx,
        [
          await owedTaskId(tx, candidate.row.id),
          candidate.row.failureOwnerTaskId,
          await readReceiptTaskId(tx, candidate.row.receiptId),
        ],
        { noWait: true },
      );
      const [current] = await lockExhaustedDelivery(tx, candidate, lane);
      if (!current) return false;
      const { row, inbox, externalObservation } = current;
      if (isHeldRoute(row) && !row.taskId && (await hasRetraction(tx, { i: inbox, d: row })))
        return false;
      const owners = locked.verify([
        await owedTaskId(tx, row.id),
        row.failureOwnerTaskId,
        await readReceiptTaskId(tx, row.receiptId),
      ]);
      if (!owners) return false;
      if (lane === "staged-forge")
        await lockProjectCoverage(
          tx,
          inbox.accountId,
          [
            ...locked.projects.values(),
            ...(row.destinationProjectId ? [row.destinationProjectId] : []),
          ],
          { nonWaiting: true },
        );
      if (inboundObservationNeedsSettlement(externalObservation)) {
        if (await gateInboundDelivery(tx, row, inbox, externalObservation)) return false;
      }
      signal?.throwIfAborted();
      if (!row.retryGaveUpAt) return false;
      const lastTrace = row.routingTrace.at(-1);
      const deferredReason = row.retryLastError?.startsWith("deferred:")
        ? row.retryLastError.slice("deferred:".length)
        : lastTrace?.step === "deferred"
          ? lastTrace.reason
          : null;
      const reason = row.receiptId
        ? deferredReason
          ? `deferred_exhausted:${deferredReason}`
          : "dead_letter"
        : "receipt_expired";
      if (waitsForRemoval(row)) await setInboxRetentionOwner(tx, row.inboxId, row.taskId);
      await tx
        .update(integrationInboxDeliveries)
        .set({
          status: "settled",
          inputRearmedAt: null,
          identityHoldActive: false,
          failureOwnerTaskId: null,
          decision: "refused",
          reason,
          settledAt: dbNow(),
          dueAt: null,
          routingTrace: [
            ...row.routingTrace.slice(-63),
            {
              step: "retry",
              reason: publicRoutingRetryReason(row.retryLastError ?? "retry_exhausted"),
            },
          ],
        })
        .where(eq(integrationInboxDeliveries.id, row.id));
      signal?.throwIfAborted();
      if (row.receiptId)
        await tx
          .update(integrationReceipts)
          .set({ decision: "refused", reason, updatedAt: dbNow() })
          .where(eq(integrationReceipts.id, row.receiptId));
      await retireParkedInput(tx, row.id, row.inputRearmedAt ? row.taskId : null);
      if (lane === "scalar") await declareCiHandoffSettled(tx, row.id);
      await recordDeadLetterTaskEvents(tx, {
        deliveryId: row.id,
        provider: inbox.provider,
        eventType: inbox.eventType,
        reason: deferredReason ? "deferred_exhausted" : "dead_letter",
        ownerTaskIds: owners,
      });
      signal?.throwIfAborted();
      return true;
    });
  } catch (error) {
    if (describeDbError(error)?.code !== "55P03") throw error;
    return false;
  }
}
