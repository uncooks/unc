import {
  checkFrozenForgeCandidateRoute,
  matchesFrozenForgeCandidate,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "../forge/remote-routing";
import { readForgeConversationClaims } from "../forge/remote-routing-owner";
import {
  isRuntimeReachableByProject,
  runtimeMatchesTaskOwner,
} from "@/server/engine/runtime-pinning";
import { readWakeBot, readWakeBotPrincipal, canWakeTask, hasWakeBotCandidate } from "./wake-bots";
import { isAuthorizedAddress } from "./address";
import { readPassiveBotInbox, findOwnedChannelContextProfile } from "./passive-context";
import { readChannelContextSource, readPreviousChannelContext } from "./channel-context";
import { readEarlyIgnoredDisposition } from "./early-disposition";
import { isAddressed } from "./address";
import { readFollowUpCandidates, readFollowUpLoopDemand } from "./followup";
import {
  readSenderLinkingUnavailable,
  senderLinkingBlocksTrigger,
  senderLinkUnavailableReason,
} from "./sender-linking";
import { hasDecisionGroupDemand, readDecisionGroupDemand } from "./decision-group-state";
import { ownerMachineUserId } from "./owner-principal";
import {
  isRoutingRootEcho,
  isUnconfirmedRootClaim,
  readPendingRootDisposition,
  readConfirmedRootInbox,
} from "./pending-root";
import { effectiveInbox, loadEffectiveInbox } from "./occurrence-preparation";
import { canDiscloseOwnerPreview, canDisclosePreviewTarget } from "./preview-viewer";
import {
  readFollowUpAttachmentPolicy,
  subjectChannelContext,
  subjectPreviousChannelContext,
  subjectRoutingBasis,
} from "./subject-basis";
import { routingRefusalDecision } from "./settlement";
import { RoutingRefusal } from "./settlement-errors";
import {
  isEmptyRoutingMessage,
  readClaimRoutingProfile,
  routingMessageTemplate,
} from "./claim-profile";
import {
  checkTaskChannelDestinations,
  isTaskChannelDestinationCompatible,
  type CheckedTaskChannelDestination,
} from "./channel-destinations";
import {
  readOriginalSubjectProjection,
  checkStagedMutationAuthority,
  readSubject,
} from "./mutations";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import { privateRoutingSourceOwners, privateRoutingSources } from "./source-channel";
import type { ChannelSpec } from "@/server/db/json-types";
import { renderTaskBaseBranch } from "./template-language/structured";
import {
  assessRuntimeDispatchabilityFor,
  resolveWorkflowRoleConfigs,
} from "@/server/engine/runtime-dispatchability";
import { selectInitiatorRuntime } from "@/server/engine/initiator-runtime";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { and, eq, isNull } from "drizzle-orm";
import {
  integrationInboxDeliveries,
  projectLoopRevisions,
  projects,
  runtimes,
  taskChannels,
  taskStates,
  taskSubscriptions,
  tasks,
  workflows,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { resolveTaskKindForWorkflow } from "@/server/engine/workflow-kind";
import { findRoutingHolder } from "./claims";
import { deriveHolderKeys, routingKeyRank } from "./holder-keys";
import { checkAuthorityTaskReuse } from "./access-fence";
import { matchesTaskChannel } from "./channel-identity";
import { materializationChannels, materializationKeys } from "./materialize";
import type { OwnerRoutingProfile } from "./owner-delivery";
import type { RoutingPlan } from "./processor";
import {
  getAuthorityKind,
  acceptsEventClass,
  getIntegrationProvider,
  scopedKey,
  type AuthorityCheck,
  type AuthorityRefusal,
  type InboxDelivery,
  type InboxOccurrence,
  type InboxChannelDestinationInput,
} from "./registry";
import {
  isContextCarrier,
  isPassiveRoutingActor,
  readActorEligibility,
  readUserEligibility,
} from "./eligibility";
import { routingCloseEligibility } from "./lifecycle-eligibility";
import {
  evaluateCandidateTrigger,
  evaluateTaskConditions,
  hasTaskConditions,
  usesTaskTemplate,
} from "./filter";
import { readRoutingTaskSnapshot } from "./task-snapshot";
import { formatConditionFailure } from "./template-language/conditions";
import { render } from "./template-language/render";

export function selectClaimProfile(
  claims: (typeof taskSubscriptions.$inferSelect)[],
  inbox: InboxOccurrence,
) {
  const accepted = claims.filter((claim) => claim.acceptance.eventTypes.includes(inbox.eventType));
  const rejected = accepted.length === 0;
  const matching = rejected ? claims : accepted;
  return {
    rejected,
    ambiguous: new Set(matching.map((claim) => claim.taskId)).size > 1,
    claim: matching.find((claim) => claim.purpose === "continuation") ?? matching[0],
  };
}

export type OwnerDisposition =
  | { kind: "input" | "reopen" }
  | { kind: "skip" | "deduped" | "context"; reason: string };

/** The follow-up row a delivery to this owner takes. */
export function followupRowOf(
  profile: Pick<OwnerRoutingProfile, "claim" | "followupRow">,
): "repeats" | "replies" {
  return profile.claim?.followupRow ?? profile.followupRow ?? "repeats";
}

/** True when a delivery to this owner is a repeat that charges the task's Repeats allowance. */
export function isChargedRepeat(
  profile: Pick<OwnerRoutingProfile, "claim" | "followupRow" | "revision">,
): boolean {
  return profile.revision.config.action === "create" && followupRowOf(profile) === "repeats";
}

/**
 * The task already took its maximum of repeats. A delivery already charged to this task (a
 * re-arm of an accepted repeat) holds its own slot and is never capped by it.
 */
export function isRepeatCapped(
  profile: Pick<OwnerRoutingProfile, "claim" | "followupRow" | "revision" | "task">,
  repeatCountedTaskId: string | null | undefined,
): boolean {
  const config = profile.revision.config;
  if (config.action !== "create" || !isChargedRepeat(profile)) return false;
  if (repeatCountedTaskId === profile.task.id) return false;
  const limit = config.followups.repeats.max;
  return limit !== null && profile.task.loopRepeatCount >= limit;
}

export function evaluateOwnerDisposition(
  profile: OwnerRoutingProfile,
  state: { phase: string; outcome: string | null },
  closedEligible: boolean,
  reopenAuthority = true,
  /** Given on delivering paths: an empty rendered message settles instead of delivering or reopening. */
  inbox?: Pick<InboxOccurrence, "eventType" | "envelope" | "payload" | "attachments">,
  /** The task the delivery's repeat was already charged to, if any. */
  repeatCountedTaskId?: string | null,
  taskSnapshot?: JsonObject,
): OwnerDisposition {
  const config = profile.revision.config;
  const row = followupRowOf(profile);
  const rowDisabled =
    config.action === "create"
      ? !config.followups[row].enabled
      : row === "replies" && !config.channelReplies.trim();
  // An empty message settles before a closed owner can skip, so it never falls through to
  // another loop; rejected profiles and disabled rows keep their own reasons.
  const empty = () =>
    inbox !== undefined &&
    !profile.rejectAcceptance &&
    !rowDisabled &&
    isEmptyRoutingMessage(
      config,
      inbox,
      profile.claim ?? (profile.followupRow ? { followupRow: profile.followupRow } : undefined),
      taskSnapshot,
    );
  if (state.phase === "closed") {
    if (!reopenAuthority) return { kind: "context", reason: "context_only" };
    if (
      (profile.claim?.purpose === "continuation" || profile.channelId) &&
      row === "replies" &&
      rowDisabled
    )
      return { kind: "deduped", reason: "followup_disabled" };
    if (empty()) return { kind: "deduped", reason: "empty_message" };
    if (!closedEligible || rowDisabled)
      return {
        kind: "skip",
        reason:
          state.outcome !== "success" || config.afterClose.mode === "stop"
            ? "owner_closed"
            : "owner_reopen_expired",
      };
  }
  if (profile.rejectAcceptance) return { kind: "deduped", reason: "holder_profile_rejects" };
  if (rowDisabled) return { kind: "deduped", reason: "followup_disabled" };
  if (empty()) return { kind: "deduped", reason: "empty_message" };
  // Last: refusal, tombstone and empty outcomes (inbox withheld) keep their own reasons.
  if (inbox !== undefined && isRepeatCapped(profile, repeatCountedTaskId))
    return { kind: "deduped", reason: "max_repeats" };
  return { kind: state.phase === "closed" ? "reopen" : "input" };
}

/** Read lifecycle disposition without delivering input, releasing claims or reopening the owner. */
export async function readOwnerLifecycleEligibility(
  tx: Tx,
  profile: OwnerRoutingProfile,
  state: { phase: string; outcome: string | null; cycle: number },
  delivery: InboxDelivery,
  reopenAuthority = true,
  reopening = false,
  inbox?: Pick<InboxOccurrence, "eventType" | "envelope" | "payload" | "attachments">,
  taskSnapshot?: JsonObject,
) {
  const eligibility =
    state.phase === "closed" && !reopening
      ? await routingCloseEligibility(
          tx,
          profile.task.id,
          delivery,
          profile.revision.config.afterClose,
          profile.claim,
          reopenAuthority,
        )
      : {
          eligible: reopening,
          closedEventId: profile.claim?.closedEventId ?? null,
          cycle: state.cycle,
        };
  return {
    ...eligibility,
    disposition: evaluateOwnerDisposition(
      profile,
      state,
      eligibility.eligible,
      reopenAuthority,
      inbox,
      delivery.repeatCountedTaskId,
      taskSnapshot,
    ),
  };
}

const emptyPlan = (decision: RoutingPlan["decision"], reason: string | null): RoutingPlan => ({
  decision,
  reason,
  candidate: null,
  revision: null,
  conditionResults: [],
  renderedIntent: null,
});

/** A concrete owner skip takes precedence over generic create-plan fallthrough. */
export function withFollowUpOwnerSkip(plan: RoutingPlan, ownerSkip?: string | null): RoutingPlan {
  return plan.decision === "ignored" &&
    (ownerSkip === "owner_closed" || ownerSkip === "owner_reopen_expired") &&
    (plan.reason === "no_match" || plan.reason === "no_create_project" || plan.reason === "no_loop")
    ? { ...plan, reason: ownerSkip }
    : plan;
}

export function withUnsupportedMatch(plan: RoutingPlan, unsupportedMatch: boolean): RoutingPlan {
  return plan.decision === "ignored" && (plan.unsupportedMatch || unsupportedMatch)
    ? { ...plan, reason: senderLinkUnavailableReason, unsupportedMatch: true }
    : plan;
}

/** Frozen admission candidates, never a fresh catalog query during live processing. */
export async function planCreateCandidates(
  tx: Tx,
  delivery: InboxDelivery,
  inbox: InboxOccurrence,
  onlyLoopId?: string,
  senderLinkingUnavailable?: boolean,
): Promise<RoutingPlan> {
  const projectRefusal = delivery.routingTrace.find((entry) => entry.step === "project_selection");
  if (projectRefusal) return emptyPlan("refused", projectRefusal.reason);
  const unavailable = senderLinkingUnavailable ?? (await readSenderLinkingUnavailable(tx, inbox));
  let unsupportedMatch = false;
  let hasEnabledCreateCandidate = false;
  let reason =
    getIntegrationProvider(inbox.provider).supportsPendingIdentity &&
    !delivery.candidates.some((candidate) => candidate.enabled && candidate.action === "create")
      ? "no_loop"
      : delivery.createProjectId
        ? "no_match"
        : "no_create_project";
  let conditionResults: RoutingPlan["conditionResults"] = [];
  for (const candidate of delivery.candidates) {
    if (
      candidate.action !== "create" ||
      (onlyLoopId && candidate.loopId !== onlyLoopId) ||
      !matchesFrozenForgeCandidate(inbox, candidate)
    )
      continue;
    const [revision] = await tx
      .select()
      .from(projectLoopRevisions)
      .where(
        and(
          eq(projectLoopRevisions.id, candidate.revisionId),
          eq(projectLoopRevisions.loopId, candidate.loopId),
          eq(projectLoopRevisions.projectId, candidate.projectId),
        ),
      )
      .limit(1);
    if (revision?.config.action !== "create") continue;
    const unsupported =
      candidate.enabled && senderLinkingBlocksTrigger(unavailable, revision.config.trigger);
    if (candidate.enabled && !unsupported) hasEnabledCreateCandidate = true;
    const evaluation = evaluateCandidateTrigger(revision, inbox);
    if (!evaluation.matched) {
      if (!conditionResults.length && evaluation.firstFailure) {
        conditionResults = evaluation.results;
        reason = formatConditionFailure(evaluation.firstFailure);
      }
      continue;
    }
    if (unsupported) {
      unsupportedMatch = true;
      continue;
    }
    if (!candidate.enabled) {
      if (reason === "no_match" || reason === "no_create_project") reason = "loop_disabled";
      continue;
    }
    if (inbox.actor.isBot && !inbox.actor.machine) {
      if (!revision.runAsUserId) {
        if (!(await readWakeBot(tx, revision.projectId, inbox))) continue;
        if (
          !delivery.routingTrace.some(
            (entry) => entry.step === "wake_bot" && entry.reason === "bot_sponsor_missing",
          )
        )
          delivery.routingTrace.push({ step: "wake_bot", reason: "bot_sponsor_missing" });
        continue;
      }
      if (!(await readWakeBotPrincipal(tx, revision.projectId, inbox, revision.runAsUserId)))
        continue;
    }
    const config = revision.config;
    const environment = { event: inbox.envelope, payload: inbox.payload };
    return {
      decision: "created",
      reason: null,
      candidate,
      revision,
      conditionResults: evaluation.results,
      renderedIntent: {
        title: render(config.title, environment, {
          mode: "plain",
          singleLine: true,
          maxLength: 200,
        }),
        brief: render(config.brief, environment, { mode: "markdown" }),
        content: render(config.content, environment, { mode: "markdown" }),
        ...(config.dedupeKeyTemplate !== null
          ? {
              dedupeKey: render(config.dedupeKeyTemplate, environment, {
                mode: "plain",
                singleLine: true,
                maxLength: 512,
              }).text.trim(),
            }
          : {}),
      },
    };
  }
  if (
    unavailable &&
    getIntegrationProvider(inbox.provider).supportsPendingIdentity &&
    !hasEnabledCreateCandidate &&
    !conditionResults.length
  )
    reason = "no_loop";
  return withUnsupportedMatch(
    {
      ...emptyPlan("ignored", inbox.actor.isBot && !inbox.actor.machine ? "bot_actor" : reason),
      conditionResults,
      hasEnabledCreateCandidate,
    },
    unsupportedMatch,
  );
}

/** Yield enabled follow-up candidates preceding the selected create subscription. */
export function* followUpCandidatesBeforeCreate(delivery: InboxDelivery, plan?: RoutingPlan) {
  for (const candidate of delivery.candidates) {
    if (candidate.subscriptionId === plan?.candidate?.subscriptionId) return;
    if (candidate.action === "follow_up" && candidate.enabled) yield candidate;
  }
}

interface PreviewSubject {
  pendingForgeHuman?: boolean;
  ownerSkip?: string;
  undisclosedTask?: boolean;
  tombstone: boolean;
  staged: InboxOccurrence | null;
  stagingAuthority?: JsonValue | null;
  pending: Set<"permission_witness">;
  beforeIdentity?: boolean;
  senderLinkingUnavailable: boolean;
  viewerUserId?: string;
}
class IneligibleStagedPreview extends Error {}

async function readStagedAccess(tx: Tx, subject: PreviewSubject, projectId: string) {
  if (!subject.staged || subject.pendingForgeHuman) return;
  if (
    subject.stagingAuthority !== undefined &&
    !(await checkStagedMutationAuthority(
      tx,
      subject.staged,
      subject.stagingAuthority ?? null,
      projectId,
    ))
  )
    throw new IneligibleStagedPreview();
  const access = await getAuthorityKind(subject.staged.accessTarget.kind).checkDestinationAccess(
    tx,
    {
      accessTarget: subject.staged.accessTarget,
      projectId,
      actor: subject.staged.actor,
    },
  );
  if ("refused" in access) throw new IneligibleStagedPreview();
}

async function readStagedPrincipal(
  tx: Tx,
  subject: PreviewSubject,
  projectId: string,
  machineUserId: string,
  ownerIds: readonly (string | null | undefined)[] = [undefined],
) {
  if (!subject.staged || subject.pendingForgeHuman) return;
  for (const ownerUserId of ownerIds) {
    const actor = await readActorEligibility(
      tx,
      subject.staged,
      projectId,
      machineUserId,
      ownerUserId,
    );
    if ("refused" in actor) throw new IneligibleStagedPreview();
    for (const item of actor.pending ?? []) subject.pending.add(item);
  }
}

async function readChannelEligibility(
  tx: Tx,
  inbox: InboxOccurrence,
  projectId: string,
  machineUserId: string,
  channels: readonly ChannelSpec[],
  stage: InboxChannelDestinationInput["stage"],
): Promise<
  | AuthorityRefusal
  | {
      ok: true;
      pending: "permission_witness"[];
      destinations: readonly CheckedTaskChannelDestination[];
    }
> {
  const checked = await checkTaskChannelDestinations(
    tx,
    channels.map((channel) => ({
      accountId: inbox.accountId,
      projectId,
      channel,
      actor: inbox.actor,
      inbox,
      stage,
    })),
  );
  if ("refused" in checked) return checked;
  const pending = new Set<"permission_witness">();
  for (const { ownerUserId, target } of privateRoutingSources(inbox, checked.destinations)) {
    const principal = await readActorEligibility(
      tx,
      inbox,
      projectId,
      machineUserId,
      ownerUserId,
      target,
    );
    if ("refused" in principal) return principal;
    for (const item of principal.pending ?? []) pending.add(item);
  }
  return { ok: true, pending: [...pending], destinations: checked.destinations };
}

async function readSourceEligibility(
  tx: Tx,
  inbox: InboxOccurrence,
  profile: OwnerRoutingProfile,
): Promise<AuthorityCheck> {
  const trigger = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const claims = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.taskId, profile.task.id),
        eq(taskSubscriptions.accountId, inbox.accountId),
      ),
    );
  const ids = new Set([
    profile.claim?.channelId,
    ...claims
      .filter((claim) =>
        inbox.routingKeys.some((key) => key.scope === claim.keyScope && key.key === claim.key),
      )
      .map((claim) => claim.channelId),
  ]);
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(eq(taskChannels.taskId, profile.task.id));
  if (
    profile.claim?.channelId &&
    !channels.some((channel) => channel.id === profile.claim?.channelId)
  )
    return { refused: "context_only" } as const;
  for (const channel of channels) {
    if (
      channel.privacy !== "private" ||
      (!ids.has(channel.id) && (!trigger || !matchesTaskChannel(channel, trigger)))
    )
      continue;
    const actor = await readActorEligibility(
      tx,
      inbox,
      profile.task.projectId,
      ownerMachineUserId(inbox, profile),
      channel.ownerUserId,
      { channel },
    );
    if ("refused" in actor) return actor;
  }
  return { ok: true } as const;
}

async function pendingRootDecision(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  marker?: string,
  beforeIdentity = false,
  viewerUserId?: string,
  senderLinkingUnavailable?: boolean,
): Promise<RoutingPlan | null> {
  const result = await readPendingRootDisposition(tx, inbox, delivery, marker);
  if ("held" in result) return emptyPlan("held", "pending_root");
  if ("decision" in result) return emptyPlan(result.decision, result.reason);
  if ("unrelated" in result) return null;
  return evaluateRoutingDecision(
    tx,
    delivery,
    {
      ...inbox,
      parentSubjectKey: null,
      routingKeys: [result.resolved],
    },
    { beforeIdentity, viewerUserId, senderLinkingUnavailable },
  );
}

async function readOwnerDecision(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  profile: OwnerRoutingProfile,
  subject: PreviewSubject,
): Promise<RoutingPlan | null> {
  const viewerUserId = subject.viewerUserId;
  let readable: Promise<boolean> | undefined;
  const canDisclose = () =>
    viewerUserId === undefined
      ? Promise.resolve(true)
      : (readable ??= canDiscloseOwnerPreview(tx, inbox, profile, viewerUserId, subject.staged));

  // Apply viewer disclosure to the winning outcome; skipped owners fall through.
  const plan = await evaluateOwnerDecision(tx, inbox, delivery, profile, subject, canDisclose);
  if (plan?.targetTaskId && !(await canDisclose())) {
    subject.pending.clear();
    return emptyPlan("ignored", "context_only");
  }
  return plan;
}

async function evaluateOwnerDecision(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  profile: OwnerRoutingProfile,
  subject: PreviewSubject,
  canDisclose: () => Promise<boolean>,
): Promise<RoutingPlan | null> {
  const botPrincipal =
    inbox.actor.isBot && !inbox.actor.machine
      ? await readWakeBotPrincipal(
          tx,
          profile.task.projectId,
          inbox,
          ownerMachineUserId(inbox, profile),
        )
      : null;
  const activeBot = Boolean(
    botPrincipal && (await canWakeTask(tx, profile.task.id, inbox, botPrincipal, delivery.id)),
  );
  if (activeBot)
    inbox = {
      ...inbox,
      reopenAuthority: await isAuthorizedAddress(tx, profile.task.projectId, inbox),
    };
  const base: RoutingPlan = {
    ...emptyPlan("followup", null),
    targetTaskId: profile.task.id,
    ...(subject.pendingForgeHuman ? { heldClaim: profile.claim } : {}),
    revision: profile.revision,
    candidate: profile.candidate ?? null,
    runAsUserId: ownerMachineUserId(inbox, profile),
  };
  await readStagedAccess(tx, subject, profile.task.projectId);
  const access = await getAuthorityKind(inbox.accessTarget.kind).checkDestinationAccess(tx, {
    accessTarget: inbox.accessTarget,
    projectId: profile.task.projectId,
    subscriptionId: profile.claim?.projectSubscriptionId ?? profile.candidate?.subscriptionId,
    actor: inbox.actor,
  });
  if ("refused" in access)
    return { ...base, decision: routingRefusalDecision(access.refused), reason: access.refused };
  if (profile.candidate) {
    const route = await checkFrozenForgeCandidateRoute(tx, inbox, profile.candidate);
    if ("refused" in route) return { ...base, decision: "refused", reason: route.refused };
  }
  const reuse = await checkAuthorityTaskReuse(tx, inbox, profile.task);
  if ("refused" in reuse) return { ...base, decision: "refused", reason: reuse.refused };
  if (activeBot)
    inbox = {
      ...inbox,
      wakeBotDestinationSponsor: {
        projectId: profile.task.projectId,
        userId: ownerMachineUserId(inbox, profile),
      },
    };
  const origin = profile.claim
    ? null
    : getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const channels = await readChannelEligibility(
    tx,
    inbox,
    profile.task.projectId,
    ownerMachineUserId(inbox, profile),
    origin ? [origin] : [],
    "followup",
  );
  if ("refused" in channels)
    return {
      ...base,
      decision: channels.refused === "context_only" ? "ignored" : "refused",
      reason: channels.refused,
    };
  base.pending = channels.pending;
  for (const item of channels.pending) subject.pending.add(item);
  await readStagedPrincipal(
    tx,
    subject,
    profile.task.projectId,
    ownerMachineUserId(inbox, profile),
  );
  await readStagedPrincipal(
    tx,
    subject,
    profile.task.projectId,
    ownerMachineUserId(inbox, profile),
    privateRoutingSourceOwners(inbox, channels.destinations),
  );
  if (subject.staged) {
    const stagedSource = await readSourceEligibility(tx, subject.staged, profile);
    if ("refused" in stagedSource) throw new IneligibleStagedPreview();
  }
  if (
    subject.pendingForgeHuman &&
    profile.revision.runAsUserId &&
    !(await readUserEligibility(tx, {
      accountId: inbox.accountId,
      projectId: profile.task.projectId,
      userId: profile.revision.runAsUserId,
    }))
  )
    return { ...base, decision: "refused", reason: "run_as_ineligible" };
  const principal: Awaited<ReturnType<typeof readActorEligibility>> = subject.pendingForgeHuman
    ? { ok: true }
    : await readActorEligibility(
        tx,
        inbox,
        profile.task.projectId,
        ownerMachineUserId(inbox, profile),
      );
  const contextChannel = await readChannelContextSource(
    tx,
    profile.task.id,
    inbox,
    profile.claim?.channelId ?? profile.channelId,
  );
  const passive = Boolean(
    !activeBot &&
    contextChannel &&
    profile.claim &&
    !profile.rejectAcceptance &&
    (inbox.actor.isBot || !isAddressed(inbox)) &&
    (await isPassiveRoutingActor(tx, inbox, profile.task.projectId, false)),
  );
  if ("refused" in principal && !inbox.actor.machine && !passive)
    return {
      ...base,
      decision: principal.refused === "context_only" ? "ignored" : "refused",
      reason: principal.refused,
    };
  if (!("refused" in principal)) {
    base.pending = [...new Set([...(base.pending ?? []), ...(principal.pending ?? [])])];
    for (const item of principal.pending ?? []) subject.pending.add(item);
  }
  const source = await readSourceEligibility(tx, inbox, profile);
  if ("refused" in source)
    return {
      ...base,
      decision: source.refused === "context_only" ? "ignored" : "refused",
      reason: source.refused,
    };
  if (inbox.actor.isBot && !inbox.actor.machine && !activeBot && !passive)
    return emptyPlan("ignored", "bot_actor");
  if (profile.claim && isUnconfirmedRootClaim(profile.claim)) {
    if (profile.rejectAcceptance)
      return { ...base, decision: "deduped", reason: "holder_profile_rejects" };
    const pending = await pendingRootDecision(
      tx,
      inbox,
      delivery,
      profile.claim.key,
      subject.beforeIdentity,
      subject.viewerUserId,
      subject.senderLinkingUnavailable,
    );
    if (pending?.reason === "context_only" && !pending.targetTaskId) return pending;
    return pending ? { ...base, ...pending } : null;
  }
  if (profile.claim?.hardExpiresAt && profile.claim.hardExpiresAt <= (await dueWorkTime(tx)))
    return null;
  const [state] = await tx
    .select()
    .from(taskStates)
    .where(eq(taskStates.taskId, profile.task.id))
    .limit(1);
  if (!state) return { ...base, decision: "refused", reason: "owner_missing" };
  if (passive && state.phase === "closed")
    return { ...base, runAsUserId: null, decision: "ignored", reason: "context_only" };
  const config = profile.revision.config;
  const resolverCondition =
    !("refused" in principal) &&
    config.action === "follow_up" &&
    !profile.claim &&
    !profile.channelId &&
    hasTaskConditions(profile.revision);
  const messageTemplate = () =>
    routingMessageTemplate(
      config,
      inbox.eventType,
      profile.claim ?? (profile.followupRow ? { followupRow: profile.followupRow } : undefined),
    );
  const checkMessage = !passive && !subject.tombstone && !("refused" in principal);
  const row = followupRowOf(profile);
  const rowDisabled =
    config.action === "create"
      ? !config.followups[row].enabled
      : row === "replies" && !config.channelReplies.trim();
  const taskMessage =
    checkMessage &&
    !profile.rejectAcceptance &&
    !rowDisabled &&
    usesTaskTemplate(messageTemplate());
  let taskSnapshot: JsonObject | undefined;
  if (resolverCondition || taskMessage) {
    // A hidden destination can change fallback, empty-message and reopen
    // decisions even when its task data is never returned in a rendered field.
    if (!(await canDisclose())) {
      subject.undisclosedTask = true;
      return emptyPlan("ignored", "context_only");
    }
    taskSnapshot = await readRoutingTaskSnapshot(tx, profile.task);
  }
  if (
    resolverCondition &&
    taskSnapshot &&
    !evaluateTaskConditions(profile.revision, inbox, taskSnapshot).matched
  )
    return null;
  const { disposition } = await readOwnerLifecycleEligibility(
    tx,
    profile,
    state,
    delivery,
    inbox.reopenAuthority,
    false,
    // Refusals and tombstones below keep their own reasons over an empty message.
    checkMessage ? inbox : undefined,
    taskSnapshot,
  );
  if (disposition.kind === "skip") {
    if (profile.revision.config.action === "follow_up") subject.ownerSkip = disposition.reason;
    return null;
  }
  if (disposition.kind === "context")
    return { ...base, decision: "ignored", reason: disposition.reason };
  if (disposition.kind === "deduped")
    return { ...base, decision: "deduped", reason: disposition.reason };
  if (passive)
    return {
      ...base,
      runAsUserId: null,
      decision: "ignored",
      reason: "context_only",
    };
  if ("refused" in principal)
    return {
      ...base,
      decision: principal.refused === "context_only" ? "ignored" : "refused",
      reason: principal.refused,
    };
  if (subject.tombstone) return { ...base, decision: "ignored", reason: "tombstoned" };
  if (!profile.claim && config.action === "follow_up" && config.attachAsChannel) {
    const existing = await tx
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.taskId, profile.task.id));
    for (const resolved of channels.destinations) {
      const row = existing.find((item) => matchesTaskChannel(item, resolved.channel));
      if (!isTaskChannelDestinationCompatible(row, resolved.destination, resolved.channel))
        return { ...base, decision: "refused", reason: "channel_destination_changed" };
    }
  }
  // Return an internal target for redaction without reading the transcript
  // or rendering destination-specific content.
  if (subject.pendingForgeHuman || !(await canDisclose())) return base;
  return {
    ...base,
    runAsUserId: principal.userId ?? ownerMachineUserId(inbox, profile),
    pending: base.pending,
    previousChannelContext:
      contextChannel && isContextCarrier(inbox, principal.userId)
        ? await readPreviousChannelContext(tx, profile.task.id, contextChannel.id)
        : undefined,
    renderedIntent: {
      message: render(
        messageTemplate(),
        {
          event: inbox.envelope,
          payload: inbox.payload,
          ...(taskSnapshot ? { task: taskSnapshot } : {}),
        },
        { mode: "markdown" },
      ),
    },
  };
}

async function readClaimSetDecision(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  claims: (typeof taskSubscriptions.$inferSelect)[],
  final: boolean,
  subject: PreviewSubject,
) {
  const selected = selectClaimProfile(claims, inbox);
  if (selected.rejected && !final) return { mismatch: true, plan: null };
  if (selected.ambiguous) return { mismatch: false, plan: emptyPlan("refused", "ambiguous") };
  if (!selected.claim) return { mismatch: false, plan: null };
  const claim = selected.claim;
  const [owner] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(tasks.id, claim.taskId), eq(projects.accountId, inbox.accountId)))
    .limit(1);
  if (!owner) return { mismatch: false, plan: emptyPlan("refused", "owner_unauthorized") };
  const revision = await readClaimRoutingProfile(tx, claim);
  if (!revision) return { mismatch: false, plan: emptyPlan("refused", "holder_profile_rejects") };
  return {
    mismatch: false,
    plan: await readOwnerDecision(
      tx,
      inbox,
      delivery,
      {
        task: owner.task,
        revision,
        claim,
        rejectAcceptance: selected.rejected,
        holderFinal: final,
      },
      subject,
    ),
  };
}

async function readClaimsDecision(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  subject: PreviewSubject,
) {
  const evidence = remoteRoutingEvidence(inbox);
  if (evidence) {
    const owner = await readFrozenForgeOwner(tx, inbox);
    if (owner && "refused" in owner)
      return { mismatch: false, plan: emptyPlan("refused", owner.refused) };
    const claims = await readForgeConversationClaims(tx, evidence.authority, inbox.conversationKey);
    if (claims.length) return readClaimSetDecision(tx, inbox, delivery, claims, true, subject);
  }
  const groupKey = getIntegrationProvider(inbox.provider).eventTypes[
    inbox.eventType
  ]?.decisionGroup?.key(inbox);
  const keys = [
    ...(await deriveHolderKeys(tx, inbox)),
    ...(groupKey ? [{ scope: "decision-group", key: groupKey }] : []),
  ];
  const ranks = [...new Set(keys.map((key) => routingKeyRank(inbox, key.scope)))].sort(
    (a, b) => a - b,
  );
  let mismatch = false;
  for (const rank of ranks) {
    const claims = await findRoutingHolder(
      tx,
      keys.filter((key) => routingKeyRank(inbox, key.scope) === rank),
      inbox.accountId,
      inbox,
    );
    if (!claims.length) continue;
    const result = await readClaimSetDecision(tx, inbox, delivery, claims, false, subject);
    mismatch ||= result.mismatch;
    if (result.plan) return { mismatch, plan: result.plan };
  }
  return { mismatch, plan: null };
}

async function preflightCreate(
  tx: Tx,
  inbox: InboxOccurrence,
  plan: RoutingPlan,
  subject: PreviewSubject,
): Promise<RoutingPlan> {
  const revision = plan.revision;
  if (revision?.config.action !== "create") return plan;
  const config = revision.config;
  if (inbox.actor.isBot && revision.runAsUserId)
    inbox = {
      ...inbox,
      wakeBotDestinationSponsor: { projectId: revision.projectId, userId: revision.runAsUserId },
    };
  const refuse = (reason: string): RoutingPlan => ({
    ...plan,
    decision: routingRefusalDecision(reason),
    reason,
  });
  await readStagedAccess(tx, subject, revision.projectId);
  const access = await getAuthorityKind(inbox.accessTarget.kind).checkDestinationAccess(tx, {
    accessTarget: inbox.accessTarget,
    projectId: revision.projectId,
    subscriptionId: plan.candidate?.subscriptionId,
    actor: inbox.actor,
  });
  if ("refused" in access) return refuse(access.refused);
  if (plan.candidate) {
    const route = await checkFrozenForgeCandidateRoute(tx, inbox, plan.candidate);
    if ("refused" in route) return refuse(route.refused);
  }
  if (!revision.workflowId || !revision.workflowKind || !revision.runAsUserId)
    return refuse("workflow_kind_invalid");
  const [workflow] = await tx
    .select()
    .from(workflows)
    .where(eq(workflows.id, revision.workflowId))
    .limit(1);
  if (
    !workflow ||
    workflow.projectId !== revision.projectId ||
    workflow.deletedAt !== null ||
    resolveTaskKindForWorkflow(workflow) !== revision.workflowKind
  )
    return refuse("workflow_kind_invalid");
  if (
    !(await readUserEligibility(tx, {
      accountId: inbox.accountId,
      projectId: revision.projectId,
      userId: revision.runAsUserId,
    }))
  )
    return refuse("run_as_ineligible");
  const principal: Awaited<ReturnType<typeof readActorEligibility>> = subject.pendingForgeHuman
    ? { ok: true }
    : await readActorEligibility(tx, inbox, revision.projectId, revision.runAsUserId);
  if ("refused" in principal) return refuse(principal.refused);
  for (const item of principal.pending ?? []) subject.pending.add(item);
  try {
    renderTaskBaseBranch(config, { event: inbox.envelope, payload: inbox.payload });
  } catch (error) {
    if (error instanceof RoutingRefusal) return refuse(error.reason);
    throw error;
  }
  const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
  if (
    config.workOn !== "new_branch" &&
    (!type?.supportsWorkOnTriggerHead || !type.prepareCodeTarget)
  )
    return refuse("unsupported_work_on");
  await readStagedPrincipal(tx, subject, revision.projectId, revision.runAsUserId);
  if (config.dedupeKeyTemplate !== null && !plan.renderedIntent?.dedupeKey?.trim())
    return refuse("empty_dedupe_key");
  const channels = await readChannelEligibility(
    tx,
    inbox,
    revision.projectId,
    revision.runAsUserId,
    materializationChannels(inbox, revision),
    "materialize",
  );
  if ("refused" in channels) return refuse(channels.refused);
  for (const item of channels.pending) subject.pending.add(item);
  await readStagedPrincipal(
    tx,
    subject,
    revision.projectId,
    revision.runAsUserId,
    privateRoutingSourceOwners(inbox, channels.destinations),
  );
  if (subject.tombstone) return { ...plan, decision: "ignored", reason: "tombstoned" };
  if (subject.pendingForgeHuman) return { ...plan, renderedIntent: null };
  if (revision.runtimeRouting === "initiator") {
    const roleConfigs = await resolveWorkflowRoleConfigs(
      tx,
      workflow,
      config.workerAgentOverrides,
      config.coordinatorAgentOverride,
    );
    const runtime = await selectInitiatorRuntime(tx, {
      accountId: inbox.accountId,
      userId: principal.userId ?? revision.runAsUserId,
      roleConfigs,
      now: await dueWorkTime(tx),
    });
    if (runtime === null) return refuse("initiator_runtime_unavailable");
  } else {
    if (revision.runtimeId) {
      const [runtime] = await tx
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, revision.runtimeId))
        .limit(1);
      if (
        runtime &&
        (!runtimeMatchesTaskOwner(runtime, principal.userId ?? revision.runAsUserId) ||
          !(await isRuntimeReachableByProject(tx, runtime.id, revision.projectId)))
      )
        return refuse("runtime_ineligible");
    }
    const assessment = await assessRuntimeDispatchabilityFor(tx, {
      projectId: revision.projectId,
      runtimeId: revision.runtimeId,
      workflowId: workflow.id,
      workerAgentOverrides: config.workerAgentOverrides,
      coordinatorAgentOverride: config.coordinatorAgentOverride,
    });
    if (assessment.kind === "blocked") return refuse(assessment.reason);
  }
  return {
    ...plan,
    runAsUserId: principal.userId ?? revision.runAsUserId,
    pending: [...new Set([...(principal.pending ?? []), ...channels.pending])],
  };
}

function readOriginalSubject(tx: Tx, inbox: InboxOccurrence) {
  return inbox.subjectKey ? readSubject(tx, inbox) : Promise.resolve(undefined);
}

/** Evaluate ordered routing demand before an ordinary fresh occurrence can open an identity hold. */
export async function readPreIdentityRoutingDecision(
  tx: Tx,
  delivery: InboxDelivery,
  inbox: InboxOccurrence,
  mode: "live" | "preview",
  options: {
    viewerUserId?: string;
    beforeIdentity?: boolean;
    senderLinkingUnavailable?: boolean;
  } = {},
): Promise<RoutingPlan | null> {
  const earlyIgnored = await readEarlyIgnoredDisposition(tx, effectiveInbox(inbox, delivery));
  if (earlyIgnored) return emptyPlan("ignored", earlyIgnored);
  if (inbox.actor.isBot && !inbox.actor.machine) return null;
  const provider = getIntegrationProvider(inbox.provider);
  const type = provider.eventTypes[inbox.eventType];
  if (
    !provider.supportsPendingIdentity ||
    type?.routing === "explicit_target" ||
    type?.routing === "identity_only" ||
    (inbox.eventClass !== "fresh" && inbox.eventClass !== "state_fact")
  )
    return null;
  const unavailable =
    options.senderLinkingUnavailable ?? (await readSenderLinkingUnavailable(tx, inbox));
  try {
    if (!inbox.actor.machine && !inbox.actor.isBot && !isAddressed(inbox)) {
      const sender = inbox.actor.uncUserId ?? (await provider.resolveSender?.(tx, inbox));
      if (
        sender &&
        typeof sender === "object" &&
        !(await findOwnedChannelContextProfile(tx, inbox))
      )
        return emptyPlan(
          "ignored",
          unavailable && !options.beforeIdentity
            ? senderLinkUnavailableReason
            : "identity_required_unaddressed",
        );
    }
    const groupKey = type?.decisionGroup?.key(inbox);
    if (
      groupKey &&
      (await (mode === "live" ? hasDecisionGroupDemand : readDecisionGroupDemand)(tx, groupKey))
    )
      return null;
    // Demand reads the locally eligible winning edit of an original; destination fences follow.
    const subject = await readOriginalSubject(tx, inbox);
    const projection = subject
      ? await readOriginalSubjectProjection(tx, inbox, delivery.id, subject)
      : null;
    if (projection?.alreadyRouted) return null;
    const demand = projection?.inbox ?? inbox;
    const remote = remoteRoutingEvidence(demand);
    if (remote) {
      const canonical = await readFrozenForgeOwner(tx, demand);
      if (canonical && "refused" in canonical) return emptyPlan("refused", canonical.refused);
      if (
        canonical &&
        (await readForgeConversationClaims(tx, remote.authority, demand.conversationKey)).length
      )
        return null;
    }
    const keys = await deriveHolderKeys(tx, demand);
    if ((await findRoutingHolder(tx, keys, demand.accountId, demand)).length) return null;
    const parent = await type?.resolveParentRoot?.(tx, demand);
    if (parent && ("pending" in parent || "resolved" in parent)) return null;
    const createPlan = await planCreateCandidates(tx, delivery, demand, undefined, unavailable);
    if (createPlan.decision === "created") return null;
    const followUp = await readFollowUpLoopDemand(
      tx,
      { inbox: demand, delivery, senderLinkingUnavailable: unavailable },
      mode === "preview" && options.viewerUserId !== undefined
        ? { viewerUserId: options.viewerUserId, staged: projection?.staged }
        : undefined,
    );
    if (followUp.undisclosed) return emptyPlan("ignored", "context_only");
    if (followUp.viable) return null;
    const projectRefusal = delivery.routingTrace.find(
      (entry) => entry.step === "project_selection",
    );
    if (projectRefusal) return emptyPlan("refused", projectRefusal.reason);
    return withUnsupportedMatch(
      withFollowUpOwnerSkip(
        {
          ...createPlan,
          decision: "ignored",
          reason: createPlan.hasEnabledCreateCandidate
            ? (createPlan.reason ?? "no_loop")
            : "no_loop",
        },
        followUp.ownerSkip,
      ),
      followUp.unsupportedMatch,
    );
  } catch (error) {
    if (error instanceof RoutingRefusal) return emptyPlan("refused", error.reason);
    throw error;
  }
}

/** Read-only routing evaluator: no locks, writes, wakes, preparation or provider permission I/O. */
export async function selectHeldForgeRoute(
  tx: Tx,
  delivery: InboxDelivery,
  inbox: InboxOccurrence,
  purpose: "poll" | "authorize",
) {
  if (!remoteRoutingEvidence(inbox) || inbox.actor.isBot || inbox.actor.machine)
    throw new RoutingRefusal("context_only");
  const plan = await evaluateRoutingDecision(tx, { ...delivery, status: "pending" }, inbox, {
    beforeIdentity: true,
    pendingForgeHuman: true,
    // Existing holds still verify the frozen route while sign-in is unavailable.
    senderLinkingUnavailable: purpose === "poll" ? false : undefined,
  });
  if (!plan.revision || (plan.decision !== "created" && plan.decision !== "followup"))
    throw new RoutingRefusal(plan.reason ?? "destination_access_revoked");
  return {
    candidate: plan.candidate,
    revision: plan.revision,
    taskId: plan.targetTaskId ?? null,
    claim: plan.heldClaim,
  };
}

export async function evaluateRoutingDecision(
  tx: Tx,
  delivery: InboxDelivery,
  original: InboxOccurrence,
  options: {
    pendingForgeHuman?: boolean;
    beforeIdentity?: boolean;
    viewerUserId?: string;
    senderLinkingUnavailable?: boolean;
  } = {},
): Promise<RoutingPlan> {
  original = effectiveInbox(original, delivery);
  const earlyIgnored = await readEarlyIgnoredDisposition(tx, original);
  if (earlyIgnored) return emptyPlan("ignored", earlyIgnored);
  if (original.eventClass === "provider_state_fact")
    return emptyPlan(
      delivery.decision === "action" ? "action" : "ignored",
      delivery.reason ?? "provider_state_fact",
    );
  const provider = getIntegrationProvider(original.provider);
  const type = provider.eventTypes[original.eventType];
  if (!acceptsEventClass(type, original.eventClass))
    return emptyPlan("refused", "unsupported_class");
  if (delivery.status === "awaiting_identity" && !isAddressed(original))
    return emptyPlan("ignored", "identity_required_unaddressed");
  if (delivery.status === "awaiting_identity")
    return delivery.identityExpiresAt && delivery.identityExpiresAt <= (await dueWorkTime(tx))
      ? emptyPlan("refused", "identity_expired")
      : emptyPlan("awaiting_identity", null);
  const unavailable =
    options.senderLinkingUnavailable ?? (await readSenderLinkingUnavailable(tx, original));
  const noDemand = await readPreIdentityRoutingDecision(tx, delivery, original, "preview", {
    ...options,
    senderLinkingUnavailable: unavailable,
  });
  if (noDemand) return noDemand;
  if (
    !options.beforeIdentity &&
    provider.supportsPendingIdentity &&
    !original.actor.machine &&
    !original.actor.isBot &&
    (original.eventClass === "fresh" || original.eventClass === "state_fact")
  ) {
    const sender = original.actor.uncUserId ?? (await provider.resolveSender?.(tx, original));
    if (
      sender &&
      typeof sender === "object" &&
      (isAddressed(original) || !(await findOwnedChannelContextProfile(tx, original)))
    )
      return unavailable
        ? emptyPlan("ignored", senderLinkUnavailableReason)
        : emptyPlan("awaiting_identity", null);
  }
  if (
    type?.routing === "explicit_target" ||
    (original.eventClass !== "fresh" && original.eventClass !== "state_fact")
  )
    return emptyPlan("refused", "preview_unsupported_class");
  let inbox = readConfirmedRootInbox(
    { ...original, routingKeys: [...original.routingKeys] },
    delivery,
  );
  let staged: InboxOccurrence | null = null;
  let stagingAuthority: JsonValue | null | undefined;
  let tombstone = false;
  if (inbox.eventClass === "fresh" || inbox.eventClass === "state_fact") {
    const subject = await readOriginalSubject(tx, inbox);
    if (subject) {
      const projection = await readOriginalSubjectProjection(
        tx,
        inbox,
        delivery.id,
        subject,
        options.pendingForgeHuman ? (delivery.destinationProjectId ?? undefined) : undefined,
        options.pendingForgeHuman,
      );
      if (projection.alreadyRouted) {
        if (options.viewerUserId && subject.taskId) {
          const [settlement] = subject.canonicalDeliveryId
            ? await tx
                .select({
                  delivery: integrationInboxDeliveries,
                  config: projectLoopRevisions.config,
                })
                .from(integrationInboxDeliveries)
                .leftJoin(
                  projectLoopRevisions,
                  eq(projectLoopRevisions.id, integrationInboxDeliveries.selectedRevisionId),
                )
                .where(eq(integrationInboxDeliveries.id, subject.canonicalDeliveryId))
                .limit(1)
            : [];
          const canonical = settlement && (await loadEffectiveInbox(tx, settlement.delivery));
          const basis = subjectRoutingBasis(subject);
          const passive = subjectChannelContext(subject);
          if (
            !canonical ||
            canonical.accountId !== subject.accountId ||
            canonical.provider !== subject.provider ||
            canonical.connectionKey !== subject.connectionKey ||
            canonical.subjectKey !== subject.subjectKey ||
            (!basis && !passive)
          )
            return emptyPlan("ignored", "context_only");

          const previous = subjectPreviousChannelContext(subject);
          const attachmentEnabled = readFollowUpAttachmentPolicy(settlement.config);
          // Canonical non-bot addressing is stable for an unedited occurrence.
          const canonicalUnaddressed =
            !canonical.actor.isBot &&
            canonical.subjectRevision !== null &&
            canonical.subjectRevision === settlement.delivery.appliedRevision &&
            canonical.subjectRevision === subject.winningRevision &&
            subject.winningContent?.stagedSender === undefined &&
            !isAddressed(canonical, "channel_attachment");
          const verifiedTaskOnly =
            settlement.delivery.decision === "followup" &&
            settlement.delivery.taskId === subject.taskId &&
            basis !== null &&
            basis.revisionId === settlement.delivery.selectedRevisionId &&
            basis.sourceChannelId === null &&
            !passive &&
            !previous &&
            attachmentEnabled !== null &&
            (!attachmentEnabled || canonicalUnaddressed);
          if (
            !(await canDisclosePreviewTarget(tx, {
              taskId: subject.taskId,
              viewerUserId: options.viewerUserId,
              inbox: canonical,
              channelIds: [basis?.sourceChannelId, passive?.taskChannelId, previous?.channelId],
              useTaskOrigin: subject.winningContent?.materializedOriginal === true,
              verifiedTaskOnly,
            }))
          )
            return emptyPlan("ignored", "context_only");
        }
        return { ...emptyPlan("ignored", "subject_already_routed"), targetTaskId: subject.taskId };
      }
      inbox = projection.inbox;
      staged = projection.staged;
      stagingAuthority = projection.stagingAuthority;
      tombstone = projection.slot.tombstone;
    }
  }
  if (options.pendingForgeHuman && !isAddressed(inbox))
    return emptyPlan("ignored", "identity_required_unaddressed");
  const subject: PreviewSubject = {
    tombstone,
    staged,
    stagingAuthority,
    pending: new Set(),
    pendingForgeHuman: options.pendingForgeHuman,
    beforeIdentity: options.beforeIdentity,
    viewerUserId: options.viewerUserId,
    senderLinkingUnavailable: unavailable,
  };
  try {
    const plan = await evaluateEffectiveRoutingDecision(tx, delivery, inbox, subject);
    if (subject.undisclosedTask) return emptyPlan("ignored", "context_only");
    return { ...plan, pending: [...new Set([...(plan.pending ?? []), ...subject.pending])] };
  } catch (error) {
    if (!(error instanceof IneligibleStagedPreview)) throw error;
    // A rejected staged winner is discarded by live routing before retrying the original.
    const fallback: PreviewSubject = {
      tombstone: false,
      staged: null,
      pending: new Set(),
      pendingForgeHuman: options.pendingForgeHuman,
      beforeIdentity: options.beforeIdentity,
      viewerUserId: options.viewerUserId,
      senderLinkingUnavailable: unavailable,
    };
    const plan = await evaluateEffectiveRoutingDecision(tx, delivery, original, fallback);
    if (fallback.undisclosedTask) return emptyPlan("ignored", "context_only");
    return { ...plan, pending: [...new Set([...(plan.pending ?? []), ...fallback.pending])] };
  }
}

async function evaluateEffectiveRoutingDecision(
  tx: Tx,
  delivery: InboxDelivery,
  inbox: InboxOccurrence,
  subject: PreviewSubject,
): Promise<RoutingPlan> {
  if (await isRoutingRootEcho(tx, inbox)) return emptyPlan("ignored", "root_echo");
  if (inbox.actor.isBot && !inbox.actor.machine && !inbox.activeWakeBotRouting) {
    const resolved = await readPassiveBotInbox(tx, inbox, delivery);
    if (!resolved) return emptyPlan("ignored", "bot_actor");
    const profile = await findOwnedChannelContextProfile(tx, resolved);
    const principal = profile
      ? await readWakeBotPrincipal(
          tx,
          profile.task.projectId,
          resolved,
          ownerMachineUserId(resolved, profile),
        )
      : null;
    const eligibility = profile
      ? {
          active: Boolean(
            principal && (await canWakeTask(tx, profile.task.id, resolved, principal, delivery.id)),
          ),
          unsupportedMatch: false,
        }
      : await hasWakeBotCandidate(tx, delivery, resolved, subject.senderLinkingUnavailable);
    if (eligibility.active)
      return evaluateEffectiveRoutingDecision(
        tx,
        delivery,
        { ...resolved, activeWakeBotRouting: true },
        subject,
      );
    if (!profile?.claim?.channelId || profile.rejectAcceptance)
      return withUnsupportedMatch(emptyPlan("ignored", "bot_actor"), eligibility.unsupportedMatch);
    const result = await readOwnerDecision(tx, resolved, delivery, profile, subject);
    if (result?.decision === "refused" || result?.reason === "forge_automation_not_configured")
      return result;
    const state = await tx
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, profile.task.id))
      .limit(1);
    if (
      result?.reason === "context_only" &&
      state[0] &&
      state[0].phase !== "closed" &&
      !isUnconfirmedRootClaim(profile.claim) &&
      (!profile.claim.hardExpiresAt || profile.claim.hardExpiresAt > (await dueWorkTime(tx))) &&
      evaluateOwnerDisposition(profile, state[0], false, false).kind === "input" &&
      (await readChannelContextSource(tx, profile.task.id, resolved, profile.claim.channelId))
    )
      return result;
    return emptyPlan("ignored", "bot_actor");
  }
  const group = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.decisionGroup;
  const groupKey = group?.key(inbox);
  if (groupKey) {
    const [root] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(
        and(
          eq(integrationInboxDeliveries.decisionKey, groupKey),
          eq(integrationInboxDeliveries.decisionReserved, true),
          isNull(integrationInboxDeliveries.decisionGroupId),
        ),
      );
    if (root?.decisionState)
      return emptyPlan(
        root.decisionState.phase === "awaiting" ? "awaiting_decision" : "held",
        "decision_group_pending",
      );
  }
  const claims = await readClaimsDecision(tx, inbox, delivery, subject);
  if (claims.plan) return claims.plan;
  if (inbox.parentSubjectKey) {
    const marker = {
      scope: scopedKey(inbox, "pending-root", inbox.parentSubjectKey),
      key: inbox.parentSubjectKey,
    };
    if (!inbox.routingKeys.some((key) => key.scope === marker.scope && key.key === marker.key)) {
      const marked = await readClaimsDecision(
        tx,
        { ...inbox, routingKeys: [...inbox.routingKeys, marker] },
        delivery,
        subject,
      );
      claims.mismatch ||= marked.mismatch;
      if (marked.plan) return marked.plan;
    }
    const parent = await pendingRootDecision(
      tx,
      inbox,
      delivery,
      undefined,
      subject.beforeIdentity,
      subject.viewerUserId,
      subject.senderLinkingUnavailable,
    );
    if (parent) return parent;
  }
  const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
  if (!type) return emptyPlan("refused", "unsupported_class");
  if (type.needsDecision && !claims.mismatch && (await type.needsDecision(tx, inbox))?.length)
    return emptyPlan("awaiting_decision", null);
  const plan = claims.mismatch
    ? undefined
    : await planCreateCandidates(tx, delivery, inbox, undefined, subject.senderLinkingUnavailable);
  let ownerSkip: string | null = subject.ownerSkip ?? null;
  let followupConditions: RoutingPlan["conditionResults"] = [];
  let unsupportedMatch = false;
  for await (const {
    candidate,
    revision,
    config,
    evaluation,
    unsupported,
  } of readFollowUpCandidates(tx, delivery, inbox, subject.senderLinkingUnavailable, plan)) {
    if (!evaluation.matched) {
      if (!followupConditions.length && evaluation.firstFailure)
        followupConditions = evaluation.results;
      continue;
    }
    if (unsupported) {
      unsupportedMatch = true;
      continue;
    }
    if (
      inbox.actor.isBot &&
      !inbox.actor.machine &&
      !(await readWakeBot(tx, candidate.projectId, inbox))
    )
      continue;
    const owner = await type.resolveFollowUpOwner?.(tx, inbox, config.ownerResolver);
    if (!owner) continue;
    if ("refused" in owner) return emptyPlan("refused", owner.refused);
    const [target] = await tx
      .select({ task: tasks })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, owner.taskId), eq(projects.accountId, inbox.accountId)))
      .limit(1);
    if (!target) return emptyPlan("refused", "owner_unauthorized");
    if (target.task.projectId !== candidate.projectId) continue;
    if (
      inbox.actor.isBot &&
      !inbox.actor.machine &&
      !(await readWakeBotPrincipal(
        tx,
        candidate.projectId,
        inbox,
        revision.runAsUserId ?? target.task.createdBy,
      ))
    )
      continue;
    const result = await readOwnerDecision(
      tx,
      inbox,
      delivery,
      {
        task: target.task,
        revision,
        candidate,
      },
      subject,
    );
    if (result) return result;
    ownerSkip = subject.ownerSkip ?? ownerSkip;
  }
  if (claims.mismatch || !plan) return emptyPlan("ignored", "claim_filter_mismatch");
  const projectRefusal = delivery.routingTrace.find((entry) => entry.step === "project_selection");
  if (projectRefusal) return emptyPlan("refused", projectRefusal.reason);
  if (!plan.conditionResults.length) plan.conditionResults = followupConditions;
  if (plan.decision !== "created" || !plan.revision || !plan.renderedIntent)
    return withUnsupportedMatch(withFollowUpOwnerSkip(plan, ownerSkip), unsupportedMatch);
  const holders = await findRoutingHolder(
    tx,
    materializationKeys(inbox, plan.revision, plan.renderedIntent),
    inbox.accountId,
    inbox,
  );
  if (holders.length) {
    const holder = await readClaimSetDecision(tx, inbox, delivery, holders, true, subject);
    if (holder.plan) return holder.plan;
  }
  const canonical = await readFrozenForgeOwner(tx, inbox, { forCreate: true });
  if (canonical)
    return emptyPlan("refused", "refused" in canonical ? canonical.refused : "owner_unauthorized");
  const checked = await preflightCreate(tx, inbox, plan, subject);
  if (
    checked.decision === "created" &&
    group &&
    groupKey &&
    checked.candidate &&
    (await group.candidates(tx, inbox, checked.candidate.projectId)).length
  )
    return { ...checked, decision: "awaiting_decision" };
  return checked;
}
