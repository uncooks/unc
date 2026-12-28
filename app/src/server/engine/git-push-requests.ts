import { removalPending } from "./agent-data-removal-state";
import { AUTO_PUSH_RETRY_LIMIT, retryPushId } from "./persisted-push";
import { agentLifecycleEventPayloadSchema } from "@/lib/lifecycle-events";
import { DORMANCY_PARK_STOP_REASON, IDLE_TTL_STOP_REASON } from "./idle-agent-rest";
import { beforeTagOwnerChange } from "@/server/integrations/forge/tag-owner";
import { applicableForgeAutomation } from "@/lib/forge-automation";
import { loadGoalPublicationOwner } from "@/server/task-state/effects/goal-publication-owner";
import { pinnedPushCheckoutMatches } from "@/server/git/task-repository";
import { isDeepStrictEqual } from "node:util";
import { normalizeBranchName } from "@/lib/git-ref";
import { findLinkedForgeActor } from "@/server/git/linked-user";
import { credentialAccounts, users } from "@/server/db/schema";
import {
  requireRemoteSelection,
  observeRemoteAutomationAnchor,
  currentRemoteSelection,
  lockProjectCoverage,
  finishRemoteFence,
  type RemoteAnchor,
} from "@/server/git/remote-connection";
import {
  prepareRemoteCredential,
  renewRemoteCredential,
  pinnedPushProbeCredential,
} from "@/server/git/remote-credentials";
import { convertedPushOwner, latestRequest } from "./converted-push-owner";
import { lockPinnedBranch } from "./results/pinned-publication-fence";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import {
  canonicalVerifiedForgeOrigin,
  verifiedRepositoryOwnerSchema,
} from "@/server/git/verified-repository-owner";
import { sshPushExecutionSchema } from "@/server/task-state/effects/git-push-witness";
import { idleClaimProbe, readIdleCandidate } from "@/server/scheduler/idle-claim-probe";
import { publicationConnectionChangedReason } from "@/server/engine/results/publication-fence";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { describeLockContention } from "@/server/db/error";
import { withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import {
  createSendWitness,
  withUnsentDispatchContention,
  isLockContention,
  type SendWitness,
} from "@/server/task-state/effects/lock-contention";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import {
  isCommandAckLostError,
  isTaskExecutionPausedError,
  TaskExecutionPausedBeforeDispatchError,
} from "@/server/runtime/command-errors";
import { unlinkBlockedWork } from "@/server/external-failure/cause";
import {
  prepareEffectExternalOperation,
  externalEffectTracksOperation,
} from "@/server/task-state/effects/external";
import { externalEffectRecordedBlockedSql } from "@/server/task-state/effects/external-selection";
import { resolvedCredentialIdentity } from "@/server/git/credential-identity";
import type { CredentialIdentity } from "@/lib/connection-label";
import { ExternalCauseBlockedError, withExternalCause } from "@/server/external-failure";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { forgeSelfOperations } from "@/server/db/schema";
import { recordForgeSelfOperation } from "@/server/integrations/routing/self-activity";
import { dispatchPolicySchema } from "@/server/runtime/dispatch-policy-schema";
import { z } from "zod";
import { fullGitShaSchema } from "@/server/db/json-types";
import { codeTargetPushBlockedReason, isCodeTargetTask } from "@/lib/task-state/code-target";
import { insertPendingAgentInput } from "./pending-input-insert";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import {
  defineDispatchOwnerPolicy,
  executeDispatchOwnerPolicy,
  type RuntimeOwnerCheck,
} from "@/server/runtime/dispatch-policy";
import { registerRuntimePolicyError } from "@/server/replica/runtime-policy-errors";
import { reportPublicFailure, reportRuntimeDispatchFailure } from "@/server/public-error";
import {
  assertUserCredentialFence,
  UserCredentialChangedError,
} from "@/server/git/user-credential-fence";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  bindingMatches,
  sshKeyBinding,
  type SecretBinding,
  type SealedEnvelope,
} from "@/lib/sealed-secret";
import {
  PushCredentialMismatchError,
  verifyGitTransportOwner,
  type ResolvedGitCredential,
  validateGitCredentialEnvelope,
  type GitActor,
} from "@/server/git/credentials";
import { RepoNotReadyError } from "@/server/engine/repo";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { projectBranchRules } from "@/server/db/schema";
import {
  SIGNED_COMMITS_REQUIRED,
  SIGNED_COMMITS_SETTINGS_SUFFIX,
  signedCommitsBaseMessage,
} from "@/lib/connection-label";
import {
  holdSigningRules,
  recheckRecordedSigningRules,
  type RecordedSigningRules,
} from "@/server/git/remote-branch-rules";
import { matchesRepositoryRoute, readTaskPinnedRepository } from "@/server/git/repository-conflict";
import { wireCommandId } from "@/server/runtime/command-id";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { loadCurrentPushId } from "@/server/task-state/effects/current-push";
/**
 * Runtime pushes of a task's coordinator branch, one `git_push_requests` row
 * each.
 *
 * `GitPush` / `GitPushSsh` only start a push: the runtime ACKs
 * `{ pushId, started }`, runs the repository's pre-push hook and the push in
 * the background, and reports `GitPushFinished`. The row tracks that push and
 * its owner effect runs the follow-ups:
 *
 * - `git_push` effects own `auto`, `manual` and `ssh` rows;
 * - `goal_reached_publish` owns `goal` rows;
 * - `result_publish` owns `publication` rows.
 *
 * Settlement CASes the row terminal and makes the owner effect claimable.
 * Target leases and durable refusal notices commit with that CAS; input delivery
 * runs after commit, and artifact/PR follow-ups run in the owner effect.
 */
import { and, desc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { TaskEntityMutationCommit } from "@/server/task-state/entity-mutation";
import { isSessionSupersededError } from "@/server/runtime/session-superseded-error";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  agents,
  gitPushRequests,
  projectGitRemotes,
  projects,
  pendingAgentInputs,
  events,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  type GitPushErrorClass,
  type GitPushRequestOrigin,
  type GitProvider,
} from "@/server/db/schema";
import { retryDelayMs } from "@/lib/agent-error-policy";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { executionRepoIsReadOnly } from "@/server/engine/agent-execution-repo";

import { assertCoverageFence, CoverageChangedError } from "@/server/git/connection";
import {
  RepoRuntimeTargetError,
  UnsentPushReservationRenewed,
  resolveRepoRuntimeTarget,
  sendRepoRuntimeCommand,
} from "@/server/engine/repo-runtime";
import {
  CommandAckRejectedError,
  gitPushCommand,
  gitPushSshCommand,
} from "@/server/runtime/commands";
import { CommandNotDispatchedError } from "@/server/runtime/connection";
import {
  gitPushResultSchema,
  runtimeCommandBodySchema,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import { insertTaskEventRowIfAbsent, publishInsertedTaskEvent } from "@/server/engine/events";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import type { TaskEffectRow } from "@/server/task-state/effects/claim";
import {
  completeEffect,
  deferEffectWithoutAttempt,
  lockActiveEffectLeaseForCommit,
  lockEffectLeaseForSend,
} from "@/server/task-state/effects/lease";
import type { EffectHandlerResult } from "@/server/task-state/effects/routing";
import { landingHoldForE2e } from "./results/publication-e2e-hold";
import {
  hasCurrentResultPublicationOwner,
  PublicationStartPending,
  PublicationValidationPending,
  PublicationWait,
} from "@/server/engine/results/publication";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { agentStartInProgressSql } from "@/server/engine/spawn-owner-query";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  continuePinnedPublication,
  PullRequestStageError,
  ownsReachedGoalPush,
  pushStartFailureCause,
  recordSuccessfulPush,
} from "@/server/engine/push";
import { GithubAppTokenRefusedError, ProjectRepositoryMismatchError } from "@/server/git/errors";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import {
  pushFailureReason,
  publicFailureReason,
  type PublicFailureCause,
} from "@/server/engine/chat-failure-copy";
import { insertChatFailureEvent } from "@/server/engine/chat-failure-events";
import { externalFailureFromError } from "@/server/external-failure";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { EffectLeaseLostError } from "@/server/task-state/effects/handler-fence";
import {
  admitEvidence,
  prelockEvidenceAccount,
  retirePinnedRequests,
} from "@/server/integrations/forge/ci-demand";
export type GitPushRequestRow = typeof gitPushRequests.$inferSelect;
export function pinnedFence(row: Pick<GitPushRequestRow, "credentialFence">) {
  const f = row.credentialFence;
  return f && "checkout" in f ? f : null;
}

function terminalPublicationAccessRefusal(row: GitPushRequestRow) {
  return (
    row.origin === "publication" &&
    row.state === "failed" &&
    row.completedAt !== null &&
    row.failureCause !== "runtime_no_report" &&
    (row.errorClass === "permission_denied" ||
      row.errorClass === "credential_rejected" ||
      row.errorClass === "credential_reissue_exhausted")
  );
}

function publicationPushId(runtimeCommandId: string, sequence: number) {
  return sequence === 0
    ? runtimeCommandId
    : derivedWireCommandId(`result-publish-push:${runtimeCommandId}:${String(sequence)}`);
}

async function refusedPublicationPush(
  db: AppDbOrTx,
  effectId: string,
  runtimeCommandId: string,
  nextSequence: number,
) {
  if (nextSequence < 1) return null;
  const [failed] = await db
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.id, publicationPushId(runtimeCommandId, nextSequence - 1)),
        eq(gitPushRequests.ownerEffectId, effectId),
      ),
    )
    .limit(1);
  return failed && terminalPublicationAccessRefusal(failed) ? failed : null;
}

/** Reserve the new operation during browser Retry, under the exact Result owner locks. */
export async function reserveRepairedPublicationPush(
  tx: Tx,
  input: {
    effect: TaskEffectRow;
    runtimeCommandId: string;
    task: TaskRow;
    project: GitPushRequestInsert["project"];
    coordinator: typeof agents.$inferSelect;
    actorUserId: string;
    sourceSha: string;
    headBranch: string;
    baseBranch: string;
  },
) {
  const { task, project, coordinator, effect } = input;
  const sequence = effect.resultPublishPushSequence;
  const failed = await refusedPublicationPush(tx, effect.id, input.runtimeCommandId, sequence);
  const pin = failed && pinnedFence(failed);
  if (
    !pin ||
    failed.taskId !== task.id ||
    failed.projectId !== project.id ||
    pin.actorId !== task.createdBy ||
    pin.sourceSha !== input.sourceSha ||
    (task.kind === "goal" && (await loadGoalPublicationOwner(tx, task.id, effect.originCycle)))
  )
    return;
  const checkout = await publicationCheckout(tx, task, coordinator);
  if (!checkout || !sameCheckoutGeneration(pin.checkout, checkout.execution)) return;
  if (
    !task.remoteId ||
    !(await observeRemoteAutomationAnchor(tx, {
      accountId: project.accountId,
      projectId: project.id,
      remoteId: task.remoteId,
    }))
  )
    return;
  await insertGitPushRequest(tx, {
    pushId: publicationPushId(input.runtimeCommandId, sequence),
    origin: "publication",
    actorUserId: input.actorUserId,
    sourceSha: input.sourceSha,
    taskId: task.id,
    project,
    coordinator: { id: coordinator.id, branchName: input.headBranch },
    runtimeId: checkout.runtimeId,
    ownerEffectId: effect.id,
    mergeCheckBase: project.nudgeOnMergeConflict ? input.baseBranch : null,
  });
}

async function repairedPublicationWriterAuthorized(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  pin: NonNullable<ReturnType<typeof pinnedFence>>,
) {
  // For publication, actorUserId identifies the browser command that reserved
  // this successor; the credential actor remains the task creator.
  if (row.origin !== "publication" || !row.actorUserId || !row.ownerEffectId) return false;
  const [effect] = await db
    .select({
      runtimeCommandId: sql<string | null>`${taskEffects.payload}->>'runtimeCommandId'`,
      sequence: taskEffects.resultPublishPushSequence,
    })
    .from(taskEffects)
    .where(and(eq(taskEffects.id, row.ownerEffectId), eq(taskEffects.effectKind, "result_publish")))
    .limit(1);
  if (
    !effect?.runtimeCommandId ||
    row.id !== publicationPushId(effect.runtimeCommandId, effect.sequence)
  )
    return false;
  const failed = await refusedPublicationPush(
    db,
    row.ownerEffectId,
    effect.runtimeCommandId,
    effect.sequence,
  );
  const prior = failed && pinnedFence(failed);
  return (
    !!prior &&
    failed.taskId === row.taskId &&
    failed.projectId === row.projectId &&
    failed.repoUrl === row.repoUrl &&
    failed.branch === row.branch &&
    failed.defaultBranch === row.defaultBranch &&
    failed.codeTargetEpoch === row.codeTargetEpoch &&
    failed.expectedRemoteHeadSha === row.expectedRemoteHeadSha &&
    prior.actorId === pin.actorId &&
    prior.sourceSha === pin.sourceSha &&
    sameCheckoutGeneration(prior.checkout, pin.checkout)
  );
}

// Each pinned reservation freezes its task base.
// The remote default selects a base for future work.
function generationOf(anchor: RemoteAnchor, baseBranch: string) {
  const { remoteId, ...generation } = anchor;
  if (!remoteId) throw new CoverageChangedError();
  return { ...generation, defaultBranch: baseBranch };
}

function pushAnchor(row: GitPushRequestRow, task: TaskRow) {
  const pin = pinnedFence(row);
  if (!pin) return null;
  const a = pin.generation;
  if (
    !a ||
    !task.remoteId ||
    a.projectId !== row.projectId ||
    a.repoUrl !== effectiveGitRepoUrl(row.repoUrl) ||
    a.provider !== row.gitProvider ||
    a.forgeRepoId !== row.forgeRepoId ||
    a.defaultBranch !== row.defaultBranch ||
    pin.actorId !== (gitPushActor(row, task)?.userId ?? null)
  )
    throw new CoverageChangedError();
  return { ...a, remoteId: task.remoteId };
}

/** Only a command frozen with a linked account depends on its actor's current link. */
async function lockWriterChoice(tx: AppDbOrTx, row: GitPushRequestRow, anchor: RemoteAnchor) {
  const linkId = row.credentialUserFence?.linkId;
  if (!linkId) return;
  const actorId = pinnedFence(row)?.actorId;
  if (!actorId) throw new CoverageChangedError();
  const [actor] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, actorId))
    .for("update", { noWait: true });
  if (!actor) throw new CoverageChangedError();
  await tx
    .select({ id: credentialAccounts.id })
    .from(credentialAccounts)
    .where(eq(credentialAccounts.userId, actorId))
    .for("share", { noWait: true });
  const link = await findLinkedForgeActor(
    tx,
    {
      id: row.projectId,
      accountId: anchor.accountId,
      repoUrl: row.repoUrl,
      gitProvider: row.gitProvider,
    },
    { userId: actorId },
  );
  if (link?.id !== linkId) throw new CoverageChangedError();
}

const pushProjectSelection = {
  id: projects.id,
  accountId: projects.accountId,
  slug: projects.slug,
  prePushHookTimeoutSeconds: projects.prePushHookTimeoutSeconds,
  nudgeOnMergeConflict: projects.nudgeOnMergeConflict,
};
type ProjectRow = Pick<typeof projects.$inferSelect, keyof typeof pushProjectSelection>;
type TaskRow = typeof tasks.$inferSelect;
type SshPushExecution = z.infer<typeof sshPushExecutionSchema>;

// Publication can fail before it reserves a request. Capture the actor's link
// at landing, independently of the transport credential (including SSH).
async function landingReview(tx: AppDbOrTx, task: TaskRow, push: GitPushRequestRow) {
  const actor = gitPushActor(push, task);
  if (!task.remoteId || task.codeTarget || !actor || !push.forgeRepoId) return null;
  const [remote] = await tx
    .select()
    .from(projectGitRemotes)
    .where(eq(projectGitRemotes.id, task.remoteId));
  const saved = remote?.forgeAutomation;
  const repoUrl = effectiveGitRepoUrl(push.repoUrl);
  if (
    !remote ||
    !saved ||
    remote.state !== "attached" ||
    remote.repositoryConflictRevision ||
    remote.projectId !== push.projectId ||
    remote.repoUrl !== push.repoUrl ||
    remote.gitProvider !== push.gitProvider ||
    remote.forgeRepoId !== push.forgeRepoId ||
    !applicableForgeAutomation(saved, {
      provider: push.gitProvider,
      host: new URL(repoUrl).host,
      repositoryId: push.forgeRepoId,
      connectionKey: saved.connectionKey,
    })
  )
    return null;
  const link = await findLinkedForgeActor(
    tx,
    {
      id: push.projectId,
      accountId: remote.accountId,
      repoUrl,
      gitProvider: push.gitProvider,
    },
    actor,
  );
  return (
    link && {
      pushId: push.id,
      linkId: link.id,
      accountId: link.accountId,
      providerId: link.providerId,
      connectionKey: saved.connectionKey,
    }
  );
}

function sshExecutionFor(
  task: TaskRow,
  coordinator: typeof agents.$inferSelect,
  identity: { runtimeId: string | null; spawnIncarnationId: string | null } = {
    runtimeId: coordinator.runtimeId,
    spawnIncarnationId: coordinator.turnIncarnationId,
  },
) {
  const snapshot = coordinator.executionRepo;
  if (
    snapshot?.kind !== "git" ||
    snapshot.readOnly ||
    snapshot.projectId !== task.projectId ||
    coordinator.taskId !== task.id ||
    identity.runtimeId === null ||
    (task.runtimeId !== null && task.runtimeId !== identity.runtimeId) ||
    !snapshot.verifiedOwner ||
    snapshot.verifiedOwner.provider !== snapshot.gitProvider ||
    snapshot.effectiveRepoUrl !== effectiveGitRepoUrl(snapshot.repoUrl) ||
    snapshot.verifiedOwner.forgeOrigin !==
      canonicalVerifiedForgeOrigin(snapshot.effectiveRepoUrl, snapshot.gitProvider)
  )
    return null;
  const parsed = sshPushExecutionSchema.safeParse({
    worktreePath: coordinator.worktreePath,
    expectedExecutionGeneration: coordinator.executionGeneration,
    expectedSpawnIncarnationId: identity.spawnIncarnationId,
    verifiedOwner: snapshot.verifiedOwner,
  });
  return parsed.success
    ? { execution: parsed.data, snapshot, runtimeId: identity.runtimeId }
    : null;
}

/** A push cannot pin a coordinator process that is still starting; its publication waits. */
async function requireStartedCoordinator(db: AppDbOrTx, coordinatorId: number) {
  const [starting] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(eq(agents.id, coordinatorId), agentStartInProgressSql()))
    .limit(1);
  if (starting) throw new PublicationStartPending();
}

/** Result publication can use the retained checkout of a proved reversible exit.
 * The runtime still checks the exact exit's keep-worktree inode witness. */
async function publicationCheckout(
  db: AppDbOrTx,
  task: TaskRow,
  coordinator: typeof agents.$inferSelect,
) {
  const live = sshExecutionFor(task, coordinator);
  if (live) return live;
  if (
    !task.runtimeId ||
    !coordinator.lastLifecycleEventId ||
    coordinator.runtimeId !== null ||
    coordinator.turnIncarnationId !== null ||
    coordinator.state !== "unknown" ||
    coordinator.pid !== null ||
    coordinator.processUnconfirmedAt !== null ||
    coordinator.intentionalStopAt === null ||
    coordinator.shutdownRequestedAt !== null ||
    (coordinator.stopReason !== IDLE_TTL_STOP_REASON &&
      coordinator.stopReason !== DORMANCY_PARK_STOP_REASON)
  )
    return null;
  const [event] = await db
    .select({ payload: events.payload })
    .from(events)
    .where(
      and(
        eq(events.id, coordinator.lastLifecycleEventId),
        eq(events.taskId, task.id),
        eq(events.lifecycleSubjectKind, "agent"),
        eq(events.lifecycleAgentId, coordinator.id),
        eq(events.eventType, "AgentLifecycleExited"),
      ),
    )
    .limit(1);
  const parsed = agentLifecycleEventPayloadSchema.safeParse(event?.payload);
  if (
    !parsed.success ||
    parsed.data.type !== "AgentLifecycleExited" ||
    parsed.data.reason !== "stopped" ||
    parsed.data.agentId !== coordinator.id ||
    parsed.data.runtimeId !== task.runtimeId ||
    parsed.data.executionGeneration !== coordinator.executionGeneration ||
    parsed.data.spawnIncarnationId === null
  )
    return null;
  return sshExecutionFor(task, coordinator, {
    runtimeId: parsed.data.runtimeId,
    spawnIncarnationId: parsed.data.spawnIncarnationId,
  });
}

interface SshRoute {
  repoUrl: string;
  gitProvider: GitProvider;
  defaultBranch: string;
  remoteId: string;
  origin: string;
  forgeRepoId: string;
}

interface SshAdmission {
  binding: SecretBinding;
  expectedRoute?: Pick<SshRoute, "remoteId" | "repoUrl">;
}

type SshProject = Pick<ProjectRow, "id" | "accountId">;
type SshTask = Pick<TaskRow, "id" | "projectId" | "remoteId" | "baseBranch">;

/** Router preflight; push admission rechecks the route under the project and task locks. */
export async function readSshPushRoute(
  db: AppDbOrTx,
  project: SshProject,
  task: SshTask,
): Promise<SshRoute | null> {
  const route = await readSshPushIdentityRoute(db, project, task);
  return route && !route.conflicted ? route : null;
}

async function readSshPushIdentityRoute(
  db: AppDbOrTx,
  project: SshProject,
  task: SshTask,
  lock?: "share" | "nowait",
): Promise<(SshRoute & { conflicted: boolean }) | null> {
  if (task.projectId !== project.id) return null;
  if (task.remoteId && task.baseBranch) {
    const remote = await readTaskPinnedRepository(
      db,
      {
        accountId: project.accountId,
        projectId: project.id,
        taskId: task.id,
      },
      { lock },
    );
    if (!remote || remote.id !== task.remoteId) return null;
    return {
      conflicted: remote.repositoryConflictRevision !== null,
      remoteId: remote.id,
      origin: remote.origin,
      repoUrl: remote.repoUrl,
      gitProvider: remote.gitProvider,
      defaultBranch: task.baseBranch,
      forgeRepoId: remote.forgeRepoId,
    };
  }
  return null;
}

function sshBindingMatches(binding: SecretBinding, repoUrl: string): boolean {
  try {
    return bindingMatches(binding, sshKeyBinding(effectiveGitRepoUrl(repoUrl)));
  } catch {
    return false;
  }
}

type SshPushRow = Pick<
  GitPushRequestRow,
  | "id"
  | "ownerEffectId"
  | "projectId"
  | "repoUrl"
  | "gitProvider"
  | "forgeRepoId"
  | "defaultBranch"
  | "taskId"
  | "coordinatorAgentId"
  | "branch"
  | "runtimeId"
  | "codeTargetEpoch"
>;

async function frozenSshExecution(
  db: AppDbOrTx,
  row: SshPushRow,
): Promise<SshPushExecution | null> {
  if (!row.ownerEffectId) return null;
  const [effect] = await db
    .select({ payload: taskEffects.payload })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.id, row.ownerEffectId),
        eq(taskEffects.taskId, row.taskId),
        eq(taskEffects.effectKind, "git_push"),
      ),
    )
    .limit(1);
  const payload = effect?.payload as GitPushEffectPayload | undefined;
  if (payload?.pushId !== row.id) return null;
  const parsed = sshPushExecutionSchema.safeParse(payload.sshExecution);
  return parsed.success ? parsed.data : null;
}

// A retained writable checkout can record the project default at launch while
// the task pin names the custom base actually used for its worktree.
function checkoutBase(task: TaskRow, snapshotDefault: string): string | null {
  if (task.remoteId === null) return snapshotDefault;
  const base = normalizeBranchName(task.baseBranch);
  if (!base.ok || !base.value || base.value !== task.baseBranch) return null;
  if (task.codeTarget && task.codeTarget.baseBranch !== base.value) return null;
  return base.value;
}

function pinnedCheckoutTransport(
  row: Pick<SshPushRow, "projectId" | "repoUrl">,
  checkout: SshPushExecution,
  snapshot: typeof agents.$inferSelect.executionRepo,
) {
  const owner = {
    ref: { projectId: row.projectId },
    savedUrl: row.repoUrl,
    verifiedOwner: checkout.verifiedOwner,
  };
  return pinnedPushCheckoutMatches(owner, snapshot) ? snapshot.effectiveRepoUrl : null;
}

async function checkoutOwnerMatches(
  db: AppDbOrTx,
  row: SshPushRow,
  lock: boolean,
  options: {
    tokenCheckout?: SshPushExecution;
    resultPublication?: true;
    transport?: string;
    historical?: true;
    sshCheckoutOnly?: true;
    sentExecution?: SshPushExecution;
    nonWaiting?: true;
    admission?: SshAdmission;
    reportSignedPolicy?: true;
    requireAvailableCheckout?: true;
    startAdmission?: true;
  } = {},
): Promise<boolean> {
  const frozen = options.tokenCheckout ?? (await frozenSshExecution(db, row));
  if (!frozen) return false;
  const taskQuery = db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const lockOptions = options.nonWaiting ? ({ noWait: true } as const) : undefined;
  const [task] = lock ? await taskQuery.for(TASK_ROW_LOCK, lockOptions) : await taskQuery;
  const agentQuery = db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, row.taskId), eq(agents.wireName, "coordinator")))
    .limit(1);
  const [coordinator] = lock ? await agentQuery.for("share", lockOptions) : await agentQuery;
  if (
    !task ||
    !coordinator ||
    task.projectId !== row.projectId ||
    coordinator.id !== row.coordinatorAgentId ||
    coordinator.branchName !== row.branch ||
    (task.codeTarget !== null && task.codeTargetEpoch !== row.codeTargetEpoch)
  )
    return false;
  if (options.requireAvailableCheckout && (await removalPending(db, row.runtimeId, coordinator.id)))
    throw new GitPushFenceError("Agent data removal is pending for this checkout");
  if (options.startAdmission && options.resultPublication)
    await requireStartedCoordinator(db, coordinator.id);
  const current = options.resultPublication
    ? await publicationCheckout(db, task, coordinator)
    : sshExecutionFor(task, coordinator);
  if (
    !current ||
    current.runtimeId !== row.runtimeId ||
    (options.tokenCheckout
      ? pinnedCheckoutTransport(row, frozen, current.snapshot) !==
        (options.transport ?? current.snapshot.effectiveRepoUrl)
      : current.snapshot.repoUrl !== row.repoUrl) ||
    current.snapshot.gitProvider !== row.gitProvider ||
    checkoutBase(task, current.snapshot.defaultBranch) !== row.defaultBranch ||
    current.execution.verifiedOwner.repositoryId !== row.forgeRepoId ||
    !sameSshExecution(frozen, current.execution) ||
    (options.sentExecution && !sameSshExecution(frozen, options.sentExecution))
  )
    return false;
  if (
    task.codeTarget &&
    ((task.codeTarget.repository.forgeRepoId !== null &&
      task.codeTarget.repository.forgeRepoId !== row.forgeRepoId) ||
      task.codeTarget.branch !== row.branch ||
      task.codeTarget.repository.provider !== row.gitProvider ||
      !sameRepositoryUrl(task.codeTarget.repository.repoUrl, row.repoUrl, row.gitProvider))
  )
    return false;
  if (options.historical && !options.tokenCheckout) return true;
  if (
    (!options.sshCheckoutOnly && codeTargetPushBlockedReason(task)) ||
    (task.codeTarget === null && row.codeTargetEpoch !== null)
  )
    return false;
  const projectQuery = db
    .select(pushProjectSelection)
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1);
  const [project] = lock ? await projectQuery.for("share", lockOptions) : await projectQuery;
  if (!project) return false;
  const route = await readSshPushIdentityRoute(
    db,
    project,
    task,
    lock && options.nonWaiting ? "nowait" : lock ? "share" : undefined,
  );
  if (
    !route ||
    (options.tokenCheckout && (!route.remoteId || route.repoUrl !== row.repoUrl)) ||
    route.gitProvider !== row.gitProvider ||
    (!options.sshCheckoutOnly && route.conflicted)
  )
    return false;
  if (
    route.forgeRepoId !== row.forgeRepoId ||
    canonicalVerifiedForgeOrigin(effectiveGitRepoUrl(route.repoUrl), route.gitProvider) !==
      current.execution.verifiedOwner.forgeOrigin ||
    route.defaultBranch !== row.defaultBranch ||
    !matchesRepositoryRoute(route, row)
  )
    return false;
  // Terminal bookkeeping checks checkout ownership, not permission for another write.
  if (options.sshCheckoutOnly) return true;
  const admission = options.admission;
  if (
    admission &&
    (!sshBindingMatches(admission.binding, row.repoUrl) ||
      !sshBindingMatches(admission.binding, route.repoUrl) ||
      (admission.expectedRoute &&
        (admission.expectedRoute.remoteId !== route.remoteId ||
          admission.expectedRoute.repoUrl !== route.repoUrl)))
  )
    return false;

  const { remoteId, gitProvider, defaultBranch } = route;
  const rules = !remoteId
    ? []
    : lock
      ? await holdSigningRules(db, {
          anchor: {
            projectId: row.projectId,
            remoteId,
            repoUrl: effectiveGitRepoUrl(route.repoUrl),
            provider: gitProvider,
          },
          branches: [defaultBranch],
          nonWaiting: options.nonWaiting,
        })
      : await db
          .select()
          .from(projectBranchRules)
          .where(
            and(
              eq(projectBranchRules.remoteId, remoteId),
              eq(projectBranchRules.branch, defaultBranch),
            ),
          );
  if (rules.some((rule) => rule.gitProvider === gitProvider && rule.requiresSignedCommits)) {
    if (options.reportSignedPolicy)
      throw new RepoNotReadyError(project.slug, [
        {
          code: SIGNED_COMMITS_REQUIRED,
          message: `Branch ${route.defaultBranch}${SIGNED_COMMITS_SETTINGS_SUFFIX}`,
        },
      ]);
    return false;
  }
  return true;
}

function sameSshExecution(a: SshPushExecution, b: SshPushExecution): boolean {
  return (
    sameCheckoutGeneration(a, b) && a.expectedSpawnIncarnationId === b.expectedSpawnIncarnationId
  );
}

function sameCheckoutGeneration(a: SshPushExecution, b: SshPushExecution): boolean {
  return (
    a.worktreePath === b.worktreePath &&
    a.expectedExecutionGeneration === b.expectedExecutionGeneration &&
    a.verifiedOwner.provider === b.verifiedOwner.provider &&
    a.verifiedOwner.forgeOrigin === b.verifiedOwner.forgeOrigin &&
    a.verifiedOwner.repositoryId === b.verifiedOwner.repositoryId
  );
}

export const ACTIVE_GIT_PUSH_STATES = ["dispatching", "awaiting_result", "running"] as const;

/** ACK budget for a push start. The ACK confirms the start, not the push. */
export const GIT_PUSH_START_ACK_TIMEOUT_MS = 30_000;

/** Slack on top of the hook timeout for the clone sync and the push itself. */
const DEADLINE_SLACK_SECONDS = 600;

export const GIT_PUSH_OBSOLETE_REASON = "push obsolete: repository or coordinator changed";
export const GIT_PUSH_IGNORED_REASON =
  "push result ignored: repository or coordinator changed during the push";
export const GIT_PUSH_DEADLINE_REASON = publicFailureReason("runtime_no_report");
export const PUSH_CHECKOUT_REMOVAL_PENDING = "coordinator-checkout-removal-pending";

const RUNTIME_REDACTION_FULL_REASON = "runtime redaction registry is full";

/** Reasons that are a precondition not yet met, not a failure worth a chat row. */
export const BENIGN_PUSH_REASONS: ReadonlySet<string> = new Set([
  "not-dirty",
  "task-paused",
  "task-not-found",
  "project-not-found",
  "project-missing-git-config",
  "no-coordinator",
  "coordinator-no-runtime",
  "runtime-disconnected",
  "runtime-unreachable",
  "coordinator-no-branch",
  "coordinator-no-worktree",
  "coordinator-worktree-pending",
  PUSH_CHECKOUT_REMOVAL_PENDING,
]);

/** A push whose owner (repository or coordinator) moved before the socket send. */
class GitPushFenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitPushFenceError";
  }
}

export function isActiveGitPushState(state: GitPushRequestRow["state"]): boolean {
  return (ACTIVE_GIT_PUSH_STATES as readonly string[]).includes(state);
}

export async function loadGitPushRequest(
  db: AppDbOrTx,
  pushId: string,
): Promise<GitPushRequestRow | null> {
  let id = pushId;
  for (;;) {
    const [row] = await db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, id))
      .limit(1);
    if (!row) return null;
    const [replacement] = await db
      .select({ id: gitPushRequests.id })
      .from(gitPushRequests)
      .where(eq(gitPushRequests.credentialReissueOf, id))
      .limit(1);
    if (!replacement) return row;
    id = replacement.id;
  }
}

function effectiveCredentialPrincipal(row: GitPushRequestRow) {
  return row.renewalCredentialPrincipal ?? row.credentialPrincipal;
}

/**
 * A retry keeps the writer of the failed push. Linked accounts never write new pushes, so
 * the project's credential succeeds a linked writer.
 */
function continuesWriter(prior: CredentialIdentity | null, next: CredentialIdentity | null) {
  return prior?.key.startsWith("user:") === true || isDeepStrictEqual(prior, next);
}

/**
 * The exact credential a settled push's outcome is attributable to. A push that never sent,
 * or whose requested renewal was not proven delivered, attributes to no credential.
 */
export function pushOutcomeCredentialIdentity(row: GitPushRequestRow): CredentialIdentity | null {
  if (row.sendAttempts === 0) return null;
  if (row.renewalRequestId === null) return row.credentialIdentity;
  if (pinnedFence(row))
    return row.state === "succeeded" &&
      row.renewalCommand?.body.pinned &&
      row.renewalCommand.body.pushId === row.id &&
      row.renewalCommand.body.renewalId === row.renewalRequestId &&
      row.renewalCredentialPrincipal === row.credentialPrincipal &&
      isDeepStrictEqual(row.credentialUserFence, row.renewalCredentialUserFence) &&
      isDeepStrictEqual(row.credentialIdentity, row.renewalCredentialIdentity)
      ? row.credentialIdentity
      : null;
  return row.renewalDeliveredAt ? row.renewalCredentialIdentity : null;
}

async function automationOnlyPush(db: AppDbOrTx, row: GitPushRequestRow): Promise<boolean> {
  if (row.credentialReissueReason === "link_changed") return true;
  if (!row.ownerEffectId) return false;
  const [consumed] = await db
    .select({ id: gitPushRequests.id })
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.ownerEffectId, row.ownerEffectId),
        eq(gitPushRequests.credentialReissueReason, "link_changed"),
      ),
    )
    .limit(1);
  return consumed !== undefined;
}

export type CodeTargetPushRefusal = "code_target_repository_mismatch" | "code_target_push_blocked";

export function isTerminalCodeTargetPushFailure(reason: string): boolean {
  return reason === "code_target_repository_mismatch" || reason === "code_target_push_blocked";
}

/** Admission refuses unsafe target pushes before credential or runtime availability matters. */
export function codeTargetPushAdmissionRefusal(task: TaskRow): CodeTargetPushRefusal | null {
  if (!isCodeTargetTask(task)) return null;
  if (!task.remoteId) return "code_target_repository_mismatch";
  return codeTargetPushBlockedReason(task);
}

export const REMOTE_HEAD_MOVED_NOTICE =
  "PR branch moved externally; push refused. Archive this task, then send a follow-up to reopen it on the current PR head. Do not retry this push.";

export const REMOTE_HEAD_MOVED_REASON = "PR branch moved externally; push refused";

export interface GitPushRequestInsert {
  pushId: string;
  origin: GitPushRequestOrigin;
  taskId: string;
  project: Pick<
    ProjectRow,
    "id" | "accountId" | "prePushHookTimeoutSeconds" | "nudgeOnMergeConflict"
  >;
  coordinator: { id: number; branchName: string };
  runtimeId: string;
  ownerEffectId: string | null;
  /**
   * Base branch the runtime must find the head mergeable into before it
   * pushes. Only Result publication sets it, and only while the project
   * nudges on merge conflicts.
   */
  mergeCheckBase?: string | null;
  actorUserId?: string | null;
  sshAdmission?: SshAdmission;
  sourceSha?: string;
  /** Wait for a starting coordinator. An authorized Retry reserves during a start instead. */
  startAdmission?: true;
}

// A conversation reset can reuse the checkout across generations. Neither a
// new process nor a new tip proves the earlier commits have been published.
function unpublishedAutoWriters(
  row: GitPushRequestRow,
  actorId: string | null,
  { worktreePath, verifiedOwner }: SshPushExecution,
) {
  return and(
    eq(gitPushRequests.taskId, row.taskId),
    eq(gitPushRequests.projectId, row.projectId),
    eq(gitPushRequests.coordinatorAgentId, row.coordinatorAgentId),
    eq(gitPushRequests.runtimeId, row.runtimeId),
    eq(gitPushRequests.branch, row.branch),
    sql`${gitPushRequests.codeTargetEpoch} IS NOT DISTINCT FROM ${row.codeTargetEpoch}`,
    eq(gitPushRequests.origin, "auto"),
    eq(gitPushRequests.state, "failed"),
    sql`${gitPushRequests.credentialIdentity} IS NOT NULL`,
    sql`${gitPushRequests.credentialFence} @> ${JSON.stringify({
      actorId,
      checkout: { worktreePath, verifiedOwner },
    })}::jsonb AND ${gitPushRequests.credentialFence}->>'publishedByPushId' IS NULL`,
  );
}

function unresolvedPinnedWait(
  owner: Pick<GitPushRequestRow, "taskId" | "branch" | "repoUrl" | "forgeRepoId">,
) {
  return and(
    eq(gitPushRequests.taskId, owner.taskId),
    eq(gitPushRequests.branch, owner.branch),
    eq(gitPushRequests.repoUrl, owner.repoUrl),
    sql`${gitPushRequests.forgeRepoId} = ${owner.forgeRepoId}`,
    sql`${gitPushRequests.credentialFence} ? 'checkout'
        AND ${gitPushRequests.credentialFence}->>'recoveredByPushId' IS NULL
        AND (${gitPushRequests.credentialFence} ? 'recoveredByPushId'
          OR ${gitPushRequests.failureCause} = 'runtime_no_report')`,
  );
}

/**
 * Insert a push row. `push-in-progress` when the task already has an active
 * push (one per task); `exists` when this id was inserted before.
 */
export async function insertGitPushRequest(
  tx: Tx,
  input: GitPushRequestInsert,
): Promise<
  | "inserted"
  | "exists"
  | "push-in-progress"
  | CodeTargetPushRefusal
  | typeof PUSH_CHECKOUT_REMOVAL_PENDING
> {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, input.taskId))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (!task?.remoteId || task.projectId !== input.project.id)
    return "code_target_repository_mismatch";
  const pinned = input.origin !== "ssh";
  const [sshAgent] = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.id, input.coordinator.id), eq(agents.wireName, "coordinator")))
    .for("share")
    .limit(1);
  if (sshAgent?.taskId === task.id && (await removalPending(tx, input.runtimeId, sshAgent.id)))
    return PUSH_CHECKOUT_REMOVAL_PENDING;
  if (input.startAdmission && sshAgent?.taskId === task.id)
    await requireStartedCoordinator(tx, sshAgent.id);
  const ssh = !sshAgent
    ? null
    : input.origin === "publication"
      ? await publicationCheckout(tx, task, sshAgent)
      : sshExecutionFor(task, sshAgent);
  if (
    !ssh ||
    !sshAgent ||
    ssh.runtimeId !== input.runtimeId ||
    sshAgent.branchName !== input.coordinator.branchName
  )
    return "code_target_repository_mismatch";
  // The attachment URL identifies the durable reservation.
  const repo = pinned
    ? await readSshPushIdentityRoute(tx, input.project, task, "nowait")
    : ssh.snapshot;
  if (!repo) return "code_target_repository_mismatch";
  const defaultBranch = checkoutBase(task, repo.defaultBranch);
  if (defaultBranch === null) return "code_target_repository_mismatch";
  const owner = {
    id: input.pushId,
    ownerEffectId: input.ownerEffectId,
    projectId: input.project.id,
    runtimeId: input.runtimeId,
    taskId: input.taskId,
    coordinatorAgentId: input.coordinator.id,
    repoUrl: repo.repoUrl,
    gitProvider: repo.gitProvider,
    defaultBranch,
    branch: input.coordinator.branchName,
    codeTargetEpoch: task.codeTarget ? task.codeTargetEpoch : null,
    forgeRepoId: ssh.execution.verifiedOwner.repositoryId,
  };
  if (
    !(await checkoutOwnerMatches(tx, owner, true, {
      tokenCheckout: pinned ? ssh.execution : undefined,
      resultPublication: input.origin === "publication" ? true : undefined,
      sentExecution: ssh.execution,
      admission: input.sshAdmission,
      reportSignedPolicy: true,
    }))
  )
    return "code_target_repository_mismatch";
  const refusal = codeTargetPushBlockedReason(task);
  if (refusal) return refusal;
  if (
    pinned &&
    input.origin === "publication" &&
    !fullGitShaSchema.safeParse(input.sourceSha).success
  )
    return "code_target_repository_mismatch";
  if (pinned && input.origin !== "manual") {
    const [unresolved] = await tx
      .select({ id: gitPushRequests.id })
      .from(gitPushRequests)
      .where(unresolvedPinnedWait(owner))
      .limit(1);
    if (unresolved) return "push-in-progress";
  }
  const generation =
    pinned && task.remoteId
      ? generationOf(
          (
            await requireRemoteSelection(tx, {
              projectId: task.projectId,
              remoteId: task.remoteId,
              accountId: input.project.accountId,
            })
          ).anchor,
          owner.defaultBranch,
        )
      : undefined;
  const timeoutSeconds = input.project.prePushHookTimeoutSeconds;
  const inserted = await tx
    .insert(gitPushRequests)
    .values({
      ...owner,
      credentialFence: pinned
        ? {
            checkout: ssh.execution,
            generation,
            sourceSha: input.sourceSha,
            actorId: input.origin === "manual" ? (input.actorUserId ?? null) : task.createdBy,
          }
        : null,
      origin: input.origin,
      actorUserId: input.actorUserId ?? null,
      mergeCheckBase: input.mergeCheckBase ?? null,
      expectedRemoteHeadSha: task.codeTarget ? task.codeTargetRemoteHeadSha : null,
      timeoutSeconds,
      deadlineAt: dbNowPlus(
        sql`(${timeoutSeconds + DEADLINE_SLACK_SECONDS} * interval '1 second')`,
      ),
    })
    .onConflictDoNothing()
    .returning();
  if (inserted.length > 0) return "inserted";
  return (await loadGitPushRequest(tx, input.pushId)) ? "exists" : "push-in-progress";
}

/** Whether the live project and coordinator still own the frozen push. */
export async function gitPushOwnerMatches(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  lock: boolean,
  options?: {
    historical?: true;
    sshCheckoutOnly?: true;
    sentExecution?: SshPushExecution;
    nonWaiting?: true;
    requireAvailableCheckout?: true;
    /** Before a send: a publication throws while the coordinator is starting. */
    startAdmission?: true;
    transport?: string;
  },
): Promise<boolean> {
  if (row.origin === "ssh") return checkoutOwnerMatches(db, row, lock, options);
  const pin = pinnedFence(row);
  if (pin)
    return checkoutOwnerMatches(db, row, lock, {
      ...options,
      tokenCheckout: pin.checkout,
      resultPublication: row.origin === "publication" ? true : undefined,
      transport: row.command?.repoUrl ?? options?.transport,
      sshCheckoutOnly: options?.historical ?? options?.sshCheckoutOnly,
    });
  // Converted rows can prove historical landings, not fresh sends.
  return (await convertedPushOwner(db, row, lock)) !== null;
}

/** The caller holds the task and push locks before locking this effect. */
async function replacementOwnerMatches(
  tx: Tx,
  row: GitPushRequestRow,
  checkGoalCycle = false,
  purpose: "dispatch" | "start" | "settlement" | "receipt" | "validationHold" = "dispatch",
): Promise<boolean> {
  const settlement = purpose === "settlement" || purpose === "receipt";
  if (!row.ownerEffectId) return false;
  const [effect] = await tx
    .select()
    .from(taskEffects)
    .where(eq(taskEffects.id, row.ownerEffectId))
    .for("update")
    .limit(1);
  if (
    !effect ||
    effect.taskId !== row.taskId ||
    effect.retryGaveUpAt !== null ||
    (effect.state !== "pending" && effect.state !== "leased")
  )
    return false;
  if (purpose === "validationHold" && effect.effectKind !== "result_publish") return false;
  if (effect.effectKind === "git_push") {
    const payload = effect.payload as { pushId?: string };
    if (!payload.pushId || (await loadGitPushRequest(tx, payload.pushId))?.id !== row.id)
      return false;
  } else if (
    effect.effectKind === "goal_reached_publish" ||
    effect.effectKind === "result_publish"
  ) {
    if ((await loadCurrentPushId(tx, effect.id, effect.effectKind)) !== row.id) return false;
    if (effect.effectKind === "result_publish") {
      const validation =
        purpose === "dispatch" || purpose === "settlement"
          ? undefined
          : purpose === "start"
            ? "wait"
            : purpose;
      if (!(await hasCurrentResultPublicationOwner(tx, effect, validation))) return false;
      if (
        pinnedFence(row) &&
        !settlement &&
        (await loadGoalPublicationOwner(tx, row.taskId, effect.originCycle))
      )
        return false;
    } else if (checkGoalCycle) {
      const [goal] = await tx
        .select({ kind: tasks.kind, progressPct: tasks.progressPct })
        .from(tasks)
        .where(eq(tasks.id, row.taskId))
        .limit(1);
      if (!goal || !(await ownsReachedGoalPush(tx, effect, goal))) return false;
    }
  } else return false;
  return gitPushOwnerMatches(tx, row, true, settlement ? { sshCheckoutOnly: true } : undefined);
}

// Only a reservation live when validation acquired the task may receive a
// new window. Compare database timestamps without rounding through JS.
function liveAtValidationAdmission(roundId?: string) {
  return sql`exists(select 1 from validation_rounds v join task_effects e
    on e.task_id=v.task_id and e.target=v.attempt_id
    where e.id=${gitPushRequests.ownerEffectId} and e.effect_kind='result_publish'
    and v.task_id=${gitPushRequests.taskId} and v.opened_at < ${gitPushRequests.deadlineAt}
    and ${roundId ? sql`v.id=${roundId}` : sql`v.status='running'`})`;
}

function renewedWindow(row: GitPushRequestRow, now?: Date) {
  const budget = row.timeoutSeconds + DEADLINE_SLACK_SECONDS;
  return {
    deadlineAt: now
      ? new Date(now.getTime() + budget * 1000)
      : sql`clock_timestamp()+${budget}*interval '1 second'`,
    deadlineClaimToken: null,
    deadlineClaimUntil: null,
  };
}

/** Under the task fence after PASS/unavailability or a proven first-send refund. */
export async function renewReleasedPush(tx: Tx, taskId: string, roundId: string, pushId?: string) {
  const [row] = await tx
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.taskId, taskId),
        eq(gitPushRequests.origin, "publication"),
        eq(gitPushRequests.state, "dispatching"),
        eq(gitPushRequests.sendAttempts, 0),
        pushId ? eq(gitPushRequests.id, pushId) : undefined,
        liveAtValidationAdmission(roundId),
      ),
    )
    .for("update");
  if (
    !row?.command?.pinned ||
    !pinnedFence(row) ||
    row.linkChangePending ||
    !(await latestRequest(tx, row)) ||
    !(await replacementOwnerMatches(tx, row, true))
  )
    return;
  await tx.update(gitPushRequests).set(renewedWindow(row)).where(eq(gitPushRequests.id, row.id));
}

async function setRowState(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  from: readonly GitPushRequestRow["state"][],
  to: "running" | "awaiting_result",
): Promise<void> {
  await db
    .update(gitPushRequests)
    .set({ state: to })
    .where(and(eq(gitPushRequests.id, row.id), inArray(gitPushRequests.state, [...from])));
}

/** Mark an active row failed. No-op on a terminal row. */
async function failRow(
  db: AppDb,
  pushId: string,
  error: string,
  errorClass: GitPushErrorClass | null = null,
): Promise<void> {
  await settleGitPush(db, { pushId, outcome: { state: "failed", error, errorClass } });
}

/** The fence reason of a runtime that is offline now and may come back. */
const RUNTIME_DISCONNECTED_REASON = "runtime-disconnected";

export type GitPushCredential = { kind: "token" } | { kind: "ssh"; privateKey: SealedEnvelope };

export interface DriveGitPushOptions {
  credential: GitPushCredential;
  leaseToken?: string;
  /** A durable owner can re-arm the same push after an unsent refusal. */
  nonWaiting?: true;
  /** Owner checks of the caller, run on the socket-send transaction. */
  lockOwners?: RuntimeOwnerCheck;
}

/**
 * Send the start command of a `dispatching` row, at most once per call.
 *
 * - The owner fence runs before a credential is read. A failed fence fails a
 *   row that never sent and parks one that may have (`awaiting_result`).
 * - `send_attempts` is incremented and committed before the send.
 * - Accepted: `running`. ACK lost or timed out: stays `dispatching`, and the
 *   next drive re-sends only scalar commands. Pinned and SSH starts wait for reports. Rejected or not sent: `failed`
 *   when only this attempt could have sent, else `awaiting_result`.
 *
 * Rows in any other state are left alone. Returns the row as it stands after.
 */
export async function driveGitPush(
  db: AppDb,
  pushId: string,
  options: DriveGitPushOptions,
): Promise<GitPushRequestRow | null> {
  const witness = createSendWitness();
  return withUnsentDispatchContention(
    "GitPush preparation",
    () => driveGitPushInner(db, pushId, options, witness),
    undefined,
    witness,
  ).catch(async (error: Error) => {
    if (
      error instanceof GitPushFenceError ||
      error instanceof CoverageChangedError ||
      error instanceof PushCredentialMismatchError ||
      error instanceof RepoNotReadyError ||
      error instanceof ProjectRepositoryMismatchError
    ) {
      const current = await loadGitPushRequest(db, pushId);
      if (current && pinnedFence(current) && !witness.sendStarted) {
        if (!current.sendAttempts)
          await settleUnsentCredentialRefusal(db, current, "credential_mismatch");
        return loadGitPushRequest(db, pushId);
      }
      return null;
    }
    if (error.name !== "CredentialKeyRetiredError") throw error;
    const current = await loadGitPushRequest(db, pushId);
    if (current)
      await settleGitPush(db, {
        pushId: current.id,
        unsent: pinnedFence(current)
          ? { ownerEffectId: current.ownerEffectId, cause: "credential_mismatch" }
          : undefined,
        unfrozen: current.command ? undefined : "initial",
        outcome: { state: "failed", error: error.message, errorClass: "credential_key_retired" },
      });
    return loadGitPushRequest(db, pushId);
  });
}

const unsentCredentialCauses = [
  "access_missing",
  "permission_denied",
  "credential_mismatch",
] as const;
type UnsentCredentialCause = (typeof unsentCredentialCauses)[number];

function unsentCredentialRefusal(error: Error): UnsentCredentialCause | null {
  if (error instanceof RepoNotReadyError || error instanceof CoverageChangedError)
    return "access_missing";
  if (error instanceof GithubAppTokenRefusedError) return "permission_denied";
  if (error instanceof PushCredentialMismatchError) return "credential_mismatch";
  return null;
}

function settleUnsentCredentialRefusal(
  db: AppDb,
  row: GitPushRequestRow,
  cause: UnsentCredentialCause,
) {
  return settleGitPush(db, {
    pushId: row.id,
    unsent: { ownerEffectId: row.ownerEffectId, cause },
    outcome: {
      state: "failed",
      error: publicFailureReason(cause),
      errorClass: "credential_rejected",
    },
  });
}

type TokenCommand = Extract<RuntimeCommandBody, { type: "GitPush" }>;
type RenewalCommand = Extract<RuntimeCommandBody, { type: "RenewGitPushCredential" }>;
type ProbeAuthority = NonNullable<NonNullable<GitPushRequestRow["command"]>["probeAuthority"]>;

function probeCoverage(authority: ProbeAuthority | undefined) {
  return authority?.kind === "bot" ? authority.coverageFence : null;
}

function isLinkedGitLabPush(row: GitPushRequestRow): boolean {
  return (
    row.gitProvider === "gitlab" &&
    (row.command?.authScheme === "gitlab_oauth" ||
      effectiveCredentialPrincipal(row)?.startsWith("user:") === true)
  );
}

async function assertPushEnvelopes(
  tx: AppDbOrTx,
  row: Pick<GitPushRequestRow, "projectId" | "credentialFence">,
  command: TokenCommand | RenewalCommand,
  probeAuthority: ProbeAuthority | undefined,
): Promise<void> {
  const [project] = await tx
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1);
  if (
    !project ||
    !command.gitToken ||
    Boolean(command.probeCredential) !== Boolean(probeAuthority) ||
    (command.authScheme === "gitlab_oauth") !== Boolean(probeAuthority)
  )
    throw new GitPushFenceError("Push credential authority is missing");
  await lockAccountKeyGenerations(tx, project.accountId);
  if (
    probeAuthority &&
    (command.probeCredential?.authScheme !== "gitlab_private_token" || !pinnedFence(row))
  )
    throw new CoverageChangedError();
  for (const envelope of [command.gitToken, command.probeCredential?.gitToken]) {
    if (!envelope) continue;
    await validateGitCredentialEnvelope(tx, {
      accountId: project.accountId,
      repoUrl: command.repoUrl,
      envelope,
      pushPreparation: true,
    });
  }
}

async function prepareTokenPushBinding(
  db: AppDb,
  row: GitPushRequestRow,
  project: Pick<ProjectRow, "accountId">,
  coordinator: typeof agents.$inferSelect,
  writer: ResolvedGitCredential,
  anchor?: RemoteAnchor | null,
) {
  const snapshot = coordinator.executionRepo;
  const pin = pinnedFence(row);
  let repoUrl = effectiveGitRepoUrl(row.repoUrl);
  if (pin) {
    const transport = pinnedCheckoutTransport(row, pin.checkout, snapshot);
    if (!transport || (row.command && row.command.repoUrl !== transport))
      throw new GitPushFenceError("Push execution repository identity changed");
    repoUrl = row.command?.repoUrl ?? transport;
  }
  const owner = verifiedRepositoryOwnerSchema.safeParse({
    provider: row.gitProvider,
    forgeOrigin: canonicalVerifiedForgeOrigin(repoUrl, row.gitProvider),
    repositoryId: row.forgeRepoId,
  });
  if (!owner.success) throw new GitPushFenceError("Push repository identity is missing");
  if (
    !pin &&
    row.repoUrl !== repoUrl &&
    (snapshot?.kind !== "git" ||
      snapshot.repoUrl !== row.repoUrl ||
      snapshot.effectiveRepoUrl !== repoUrl ||
      snapshot.verifiedOwner?.repositoryId !== owner.data.repositoryId ||
      snapshot.verifiedOwner.forgeOrigin !== owner.data.forgeOrigin ||
      snapshot.verifiedOwner.provider !== owner.data.provider)
  )
    throw new GitPushFenceError("Push HTTPS repository identity is missing");
  if (
    snapshot?.kind === "git" &&
    snapshot.repoUrl === row.repoUrl &&
    snapshot.verifiedOwner &&
    (snapshot.verifiedOwner.repositoryId !== owner.data.repositoryId ||
      snapshot.verifiedOwner.forgeOrigin !== owner.data.forgeOrigin ||
      snapshot.verifiedOwner.provider !== owner.data.provider)
  )
    throw new GitPushFenceError("Push execution repository identity changed");

  await validateGitCredentialEnvelope(db, {
    accountId: project.accountId,
    repoUrl,
    envelope: writer.envelope,
    pushPreparation: true,
  });
  const reader =
    writer.authScheme === "gitlab_oauth"
      ? anchor && (await pinnedPushProbeCredential(db, anchor))
      : undefined;
  if (writer.authScheme === "gitlab_oauth" && !reader)
    throw new GitPushFenceError("GitLab push requires an authorized repository identity probe");
  const probeAuthority = reader?.authority;
  if (
    reader &&
    (reader.authScheme !== "gitlab_private_token" ||
      (probeAuthority?.kind !== "pat" && probeAuthority?.kind !== "bot"))
  )
    throw new GitPushFenceError("GitLab push requires an authorized repository identity probe");

  // The runtime probes again under the store lock, even on queued/retried work.
  if (!anchor && (reader || row.repoUrl !== repoUrl)) {
    const credential = reader ?? writer;
    const verified = await verifyGitTransportOwner(db, {
      accountId: project.accountId,
      provider: row.gitProvider,
      repoUrl: row.repoUrl,
      forgeRepoId: owner.data.repositoryId,
      credential,
      taskId: row.taskId,
    });
    if (
      verified.repositoryId !== owner.data.repositoryId ||
      verified.provider !== owner.data.provider ||
      verified.forgeOrigin !== owner.data.forgeOrigin
    )
      throw new GitPushFenceError("Push HTTPS repository identity changed");
  }
  return {
    repoUrl,
    verifiedOwner: owner.data,
    ...(reader && (probeAuthority?.kind === "pat" || probeAuthority?.kind === "bot")
      ? {
          probeCredential: {
            gitToken: reader.envelope,
            authScheme: "gitlab_private_token" as const,
          },
          probeAuthority,
        }
      : {}),
  };
}

/** A frozen start without a v36 owner is disk/DB compatibility only, never a live command. */
function legacyPushCommand(row: GitPushRequestRow): boolean {
  return row.command !== null && !Object.hasOwn(row.command, "verifiedOwner");
}

function matchesFrozenTokenCommand(
  row: GitPushRequestRow,
  command: Omit<TokenCommand, "type"> & { type: string },
): boolean {
  return (
    command.type === "GitPush" &&
    command.pushId === row.id &&
    command.agentId === String(row.coordinatorAgentId) &&
    command.branch === row.branch &&
    command.prePushHookTimeoutSecs === row.timeoutSeconds &&
    (command.expectedRemoteHeadSha ?? null) === row.expectedRemoteHeadSha &&
    (command.mergeCheckBase ?? null) === row.mergeCheckBase
  );
}

async function driveGitPushInner(
  db: AppDb,
  pushId: string,
  options: DriveGitPushOptions,
  witness: SendWitness,
): Promise<GitPushRequestRow | null> {
  const row = await loadGitPushRequest(db, pushId);
  if (row?.credentialReissueOf && row.id !== pushId)
    return driveGitPushInner(db, row.id, options, witness);
  if (row?.state !== "dispatching") return row;
  if (
    row.origin === "auto" &&
    (await readTaskExecutionPaused(db, { taskId: row.taskId, agentId: row.coordinatorAgentId }))
  )
    return row;

  if ((row.origin === "ssh") !== (options.credential.kind === "ssh")) return row;
  const pin = pinnedFence(row);
  if (pin && row.sendAttempts > 0) return row;
  const liftLegacy = legacyPushCommand(row);
  if (pin && (liftLegacy || row.credentialReissueOf)) return null;
  if (row.sendAttempts > 0 && (row.origin === "ssh" || liftLegacy || !row.command)) {
    // Counted legacy starts (including null dispatch stamps) cannot acquire a
    // v36 identity. SSH keys are single-use even for current-version starts.
    await setRowState(db, row, ["dispatching"], "awaiting_result");
    return loadGitPushRequest(db, pushId);
  }

  const fenceFailed = async (reason: string) => {
    // A runtime that dropped before any send failed nothing on the remote:
    // the same push may run once it reconnects.
    if (row.sendAttempts === 0) {
      await settleGitPush(db, {
        pushId: row.id,
        unsent: pin ? { ownerEffectId: row.ownerEffectId, cause: "push_not_started" } : undefined,
        outcome: {
          state: "failed",
          error: reason,
          errorClass: reason === RUNTIME_DISCONNECTED_REASON ? "transient" : "permanent",
        },
      });
    } else await setRowState(db, row, ["dispatching"], "awaiting_result");
    return loadGitPushRequest(db, pushId);
  };

  if (
    (!pin && row.origin !== "ssh") ||
    (options.credential.kind === "ssh" &&
      !sshBindingMatches(options.credential.privateKey.bind, row.repoUrl)) ||
    !(await gitPushOwnerMatches(db, row, false, { startAdmission: true }))
  )
    return fenceFailed(GIT_PUSH_OBSOLETE_REASON);
  const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const [project] = await db
    .select(pushProjectSelection)
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, row.taskId);
  if (!task || !project || !coordinator) return fenceFailed(GIT_PUSH_OBSOLETE_REASON);
  const resolution = await resolveRepoRuntimeTarget(db, task, coordinator);
  if (resolution.outcome !== "available") {
    if (pin && row.command && resolution.outcome === "unavailable") return row;
    return fenceFailed(
      resolution.outcome === "unreachable" ? "runtime-unreachable" : RUNTIME_DISCONNECTED_REASON,
    );
  }
  if (resolution.target.runtimeId !== row.runtimeId) {
    return fenceFailed("push obsolete: the repository runtime changed");
  }

  // A command that may have left this replica must keep its original bytes.
  if (options.credential.kind === "token" && row.command === null && row.sendAttempts > 0)
    return row;
  const anchor = pushAnchor(row, task);
  const prepared = await (async () => {
    if (options.credential.kind !== "token" || row.command !== null) return { credential: null };
    try {
      if (!anchor || !task.remoteId) throw new CoverageChangedError();
      await currentRemoteSelection(db, anchor, { branchIndependent: true });
      const prepared = await prepareRemoteCredential(
        db,
        { accountId: project.accountId, projectId: row.projectId, remoteId: task.remoteId },
        "push",
      );
      if (!isDeepStrictEqual(anchor, { ...prepared.anchor, defaultBranch: row.defaultBranch }))
        throw new CoverageChangedError();
      return { credential: prepared.credential };
    } catch (error) {
      if (!(error instanceof Error) || isLockContention(error)) throw error;
      const refusal = unsentCredentialRefusal(error);
      if (refusal) {
        await settleUnsentCredentialRefusal(db, row, refusal);
        return { refused: true } as const;
      }
      await db
        .update(gitPushRequests)
        .set({ preparationFailure: "credential" })
        .where(
          and(
            eq(gitPushRequests.id, row.id),
            eq(gitPushRequests.state, "dispatching"),
            eq(gitPushRequests.sendAttempts, 0),
            sql`${gitPushRequests.command} IS NULL`,
          ),
        );
      throw error;
    }
  })();
  if (prepared.refused) return loadGitPushRequest(db, pushId);
  const candidateCredential = prepared.credential;
  const preparedBinding = await (async () => {
    try {
      if (candidateCredential)
        return await prepareTokenPushBinding(
          db,
          row,
          project,
          coordinator,
          candidateCredential,
          anchor,
        );
      if (
        liftLegacy &&
        row.command?.gitToken &&
        row.command.authScheme &&
        row.command.repoUrl === row.repoUrl &&
        matchesFrozenTokenCommand(row, row.command) &&
        row.command.probeCredential === undefined &&
        row.command.probeAuthority === undefined &&
        row.renewalCommand === null &&
        row.attemptedHeadSha === null &&
        row.headSha === null
      ) {
        return await prepareTokenPushBinding(db, row, project, coordinator, {
          envelope: row.command.gitToken,
          authScheme: row.command.authScheme,
          principal: row.credentialPrincipal ?? "pat",
          expiresAt: row.credentialExpiresAt,
          coverageFence:
            row.credentialFence && "integrationId" in row.credentialFence
              ? row.credentialFence
              : null,
          userFence: row.credentialUserFence,
          authority: null,
        });
      }
      return null;
    } catch (error) {
      if (!(error instanceof PushCredentialMismatchError) || liftLegacy) throw error;
      await settleUnsentCredentialRefusal(db, row, "credential_mismatch");
      return null;
    }
  })();
  if ((candidateCredential || liftLegacy) && !preparedBinding)
    return loadGitPushRequest(db, pushId);
  const sshExecution = row.origin === "ssh" ? await frozenSshExecution(db, row) : null;
  if (row.origin === "ssh" && !sshExecution) return fenceFailed(GIT_PUSH_OBSOLETE_REASON);
  const { probeAuthority: preparedProbe, ...binding } = preparedBinding ?? {};
  const lifted =
    liftLegacy && row.command && preparedBinding
      ? runtimeCommandBodySchema.safeParse({ ...row.command, ...binding })
      : null;
  if (liftLegacy && (!lifted?.success || lifted.data.type !== "GitPush")) return row;
  // Result publication gates the exact credential it sends: a resolved candidate, else the
  // credential sealed into `command`, whose own cause decides even after selection moved on.
  const frozen =
    options.credential.kind === "token" && row.command !== null && candidateCredential === null;
  if (
    frozen &&
    row.sendAttempts > 0 &&
    externalEffectTracksOperation("push") &&
    (await recordedCauseBlocked(db, row, row.credentialIdentity))
  ) {
    // A counted send may have started: send nothing more, keep reconciling its outcome.
    await setRowState(db, row, ["dispatching"], "awaiting_result");
    return loadGitPushRequest(db, pushId);
  }
  const pinnedIdentity = pin
    ? (resolvedCredentialIdentity(candidateCredential) ?? row.credentialIdentity)
    : null;
  if (pin && !pinnedIdentity) throw new CoverageChangedError();
  let repairedWriter = false;
  if (pin && row.ownerEffectId && !row.command) {
    // A retry keeps the failed push's actor, checkout, connection and credential identity.
    // The project's credential may also follow a linked writer.
    const [prior] = await db
      .select()
      .from(gitPushRequests)
      .where(
        and(
          eq(gitPushRequests.ownerEffectId, row.ownerEffectId),
          ne(gitPushRequests.id, row.id),
          sql`${gitPushRequests.credentialIdentity} IS NOT NULL`,
        ),
      )
      .orderBy(desc(gitPushRequests.createdAt), desc(gitPushRequests.id))
      .limit(1);
    if (prior) {
      const witness = pinnedFence(prior);
      // A Result spans same-generation resumes. Each reservation independently
      // fences its exact incarnation at count, dispatch, renewal and landing.
      const checkoutMatches =
        row.origin === "publication" ? sameCheckoutGeneration : sameSshExecution;
      if (
        !witness ||
        witness.actorId !== pin.actorId ||
        !checkoutMatches(witness.checkout, pin.checkout)
      )
        throw new CoverageChangedError();
      if (
        !isDeepStrictEqual(witness.generation, pin.generation) ||
        !continuesWriter(prior.credentialIdentity, pinnedIdentity)
      ) {
        repairedWriter = !!anchor && (await repairedPublicationWriterAuthorized(db, row, pin));
        if (!repairedWriter) throw new CoverageChangedError();
      }
    }
  }
  const externalAdmission = pinnedIdentity
    ? await prepareEffectExternalOperation("push", pinnedIdentity.key, undefined, {
        fresh: true,
        pinnedPushId: row.id,
        fingerprint: pinnedIdentity.fingerprint,
      })
    : null;
  if (externalAdmission?.blocked) {
    const refused = await settleGitPush(db, {
      pushId: row.id,
      unsent: { ownerEffectId: row.ownerEffectId, cause: "push_not_started" },
      outcome: {
        state: "failed",
        error: publicFailureReason("push_not_started"),
        errorClass: "transient",
      },
    });
    if (refused.settled) throw new ExternalCauseBlockedError(externalAdmission);
    // A concurrent driver counted the send: reconcile it as started, never block its owner.
    if (row.ownerEffectId)
      await unlinkBlockedWork(db, externalAdmission, {
        workKind: "task_effects",
        workId: row.ownerEffectId,
      });
    return loadGitPushRequest(db, pushId);
  }
  // Only authenticated terminal evidence from an earlier negotiated send can
  // authorize reconciliation of a head different from this task's lease.
  const [priorAttempt] =
    task.codeTarget !== null &&
    row.expectedRemoteHeadSha !== null &&
    row.codeTargetEpoch === task.codeTargetEpoch &&
    row.expectedRemoteHeadSha.toLowerCase() === task.codeTargetRemoteHeadSha?.toLowerCase()
      ? await db
          .select({ sha: gitPushRequests.attemptedHeadSha })
          .from(gitPushRequests)
          .where(
            and(
              eq(gitPushRequests.taskId, row.taskId),
              ne(gitPushRequests.id, row.id),
              eq(gitPushRequests.state, "failed"),
              sql`${gitPushRequests.forgeRepoId} IS NOT DISTINCT FROM ${row.forgeRepoId}::text`,
              sql`${gitPushRequests.sendAttempts} > 0`,
              sql`${gitPushRequests.attemptedHeadSha} IS NOT NULL`,
              sql`lower(${gitPushRequests.expectedRemoteHeadSha}) = ${row.expectedRemoteHeadSha.toLowerCase()}`,
              eq(gitPushRequests.codeTargetEpoch, row.codeTargetEpoch),
              eq(gitPushRequests.repoUrl, row.repoUrl),
              eq(gitPushRequests.gitProvider, row.gitProvider),
              eq(gitPushRequests.branch, row.branch),
            ),
          )
          .orderBy(desc(gitPushRequests.completedAt), desc(gitPushRequests.id))
          .limit(1)
      : [];
  const start = {
    pushId: row.id,
    ...(priorAttempt?.sha ? { alreadyLandedProofSha: priorAttempt.sha } : {}),
    prePushHookTimeoutSecs: row.timeoutSeconds,
    ...(row.expectedRemoteHeadSha === null
      ? {}
      : { expectedRemoteHeadSha: row.expectedRemoteHeadSha }),
  };
  const candidate =
    options.credential.kind === "ssh" && sshExecution
      ? gitPushSshCommand(
          String(row.coordinatorAgentId),
          effectiveGitRepoUrl(row.repoUrl),
          options.credential.privateKey,
          row.branch,
          { ...start, ...sshExecution, taskId: row.taskId },
        )
      : lifted?.success && lifted.data.type === "GitPush"
        ? lifted.data
        : candidateCredential && preparedBinding
          ? gitPushCommand(
              String(row.coordinatorAgentId),
              preparedBinding.repoUrl,
              candidateCredential,
              row.branch,
              {
                ...start,
                pinned: pin
                  ? {
                      taskId: row.taskId,
                      worktreePath: pin.checkout.worktreePath,
                      expectedExecutionGeneration: pin.checkout.expectedExecutionGeneration,
                      expectedSpawnIncarnationId: pin.checkout.expectedSpawnIncarnationId,
                      sourceSha: pin.sourceSha,
                    }
                  : undefined,
                verifiedOwner: preparedBinding.verifiedOwner,
                probeCredential: preparedBinding.probeCredential,
                ...(row.mergeCheckBase === null ? {} : { mergeCheckBase: row.mergeCheckBase }),
              },
            )
          : null;
  const counted = await db
    .transaction(async (tx) => {
      const expectedProbe = preparedProbe ?? row.command?.probeAuthority;
      if (anchor) {
        await lockProjectCoverage(tx, anchor.accountId, [row.projectId], { nonWaiting: true });
        await lockWriterChoice(tx, row, anchor);
        await lockProjectRow(tx, row.projectId, "share", { nonWaiting: true });
        if (
          !(await gitPushOwnerMatches(tx, row, true, {
            nonWaiting: true,
            startAdmission: true,
            transport: preparedBinding?.repoUrl,
          }))
        )
          throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
        await finishRemoteFence(tx, anchor, undefined, "read", { branchIndependent: true });
      } else await assertCoverageFence(tx, probeCoverage(expectedProbe));
      await assertUserCredentialFence(
        tx,
        row.command ? row.credentialPrincipal : candidateCredential?.principal,
        row.command ? row.credentialUserFence : candidateCredential?.userFence,
      );
      if (liftLegacy || expectedProbe) await lockProjectRow(tx, row.projectId, "share");
      if (liftLegacy) {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, row.taskId))
          .for(TASK_ROW_LOCK)
          .limit(1);
      }
      const locked = await tx
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, row.id))
        .for("update")
        .limit(1);
      const current = locked[0];
      if (pin && (current?.sendAttempts !== 0 || !isDeepStrictEqual(current.command, row.command)))
        return null;
      if (current?.state !== "dispatching" || current.ownerEffectId !== row.ownerEffectId)
        return null;
      if (
        repairedWriter &&
        (!pin ||
          !anchor ||
          !(await replacementOwnerMatches(tx, current)) ||
          !(await repairedPublicationWriterAuthorized(tx, current, pin)))
      )
        throw new CoverageChangedError();
      if (
        current.sendAttempts > 0 &&
        (current.origin === "ssh" || !current.command || legacyPushCommand(current))
      )
        return null;
      if (
        liftLegacy &&
        (current.sendAttempts !== 0 ||
          JSON.stringify(current.command) !== JSON.stringify(row.command) ||
          current.linkChangePending ||
          current.renewalRequestId !== null ||
          current.renewalCommand !== null ||
          current.renewalDeliveredAt !== null ||
          current.failureCause !== null ||
          current.attemptedHeadSha !== null ||
          current.headSha !== null ||
          !(await replacementOwnerMatches(tx, current, true)))
      )
        return null;
      if (pin && current.origin === "auto" && !current.command) {
        const [prior] = await tx
          .select({
            credentialFence: gitPushRequests.credentialFence,
            identity: gitPushRequests.credentialIdentity,
          })
          .from(gitPushRequests)
          .where(unpublishedAutoWriters(current, pin.actorId, pin.checkout))
          .orderBy(desc(gitPushRequests.createdAt), desc(gitPushRequests.id))
          .limit(1);
        // A goal amendment changes the next reservation's base independently of its writer grant.
        const grant = prior && pinnedFence(prior)?.generation;
        if (
          prior &&
          (!grant ||
            !continuesWriter(prior.identity, pinnedIdentity) ||
            !isDeepStrictEqual({ ...grant, defaultBranch: current.defaultBranch }, pin.generation))
        )
          throw new CoverageChangedError();
      }
      const writeCommand = liftLegacy || current.command === null;
      const { probeAuthority: frozenProbe, ...stored } = current.command ?? {};
      const probeAuthority = writeCommand ? preparedProbe : frozenProbe;
      if (probeAuthority && (!expectedProbe || !isDeepStrictEqual(expectedProbe, probeAuthority)))
        return null;
      const command = writeCommand ? candidate : (stored as TokenCommand);
      if (!command) return null;
      const parsed = runtimeCommandBodySchema.safeParse(command);
      if (!parsed.success) throw new GitPushFenceError("Frozen push command is invalid");
      if (command.type === "GitPush") {
        if (
          !matchesFrozenTokenCommand(current, command) ||
          command.repoUrl !==
            (pin
              ? (current.command?.repoUrl ?? preparedBinding?.repoUrl)
              : effectiveGitRepoUrl(current.repoUrl)) ||
          command.verifiedOwner.repositoryId !== current.forgeRepoId ||
          command.verifiedOwner.provider !== current.gitProvider ||
          (command.authScheme === "gitlab_oauth" &&
            (!(current.credentialPrincipal ?? candidateCredential?.principal)?.startsWith(
              "user:",
            ) ||
              !(current.credentialUserFence ?? candidateCredential?.userFence)))
        )
          throw new GitPushFenceError("Frozen push command does not match its authority");
        await assertPushEnvelopes(tx, current, command, probeAuthority);
      }
      const [updated] = await tx
        .update(gitPushRequests)
        .set({
          sendAttempts: current.sendAttempts + 1,
          // Refunds preserve the command and require fresh dispatch admission.
          credentialFence: pin
            ? {
                ...pin,
                episode: externalAdmission?.causeId
                  ? {
                      causeId: externalAdmission.causeId,
                      episode: externalAdmission.episode,
                      failureRevision: externalAdmission.failureRevision,
                      credentialEpoch: externalAdmission.credentialEpoch,
                    }
                  : undefined,
              }
            : current.command === null && command.type === "GitPush"
              ? (candidateCredential?.coverageFence ?? null)
              : current.credentialFence,
          ...(command.type === "GitPush" && writeCommand
            ? {
                command: { ...command, ...(probeAuthority ? { probeAuthority } : {}) },
                preparationFailure: null,
              }
            : {}),
          ...(command.type === "GitPush" && current.command === null
            ? {
                credentialPrincipal: candidateCredential?.principal ?? null,
                credentialExpiresAt: candidateCredential?.expiresAt ?? null,
                credentialUserFence: candidateCredential?.userFence ?? null,
                credentialIdentity: resolvedCredentialIdentity(candidateCredential),
              }
            : {}),
        })
        .where(eq(gitPushRequests.id, row.id))
        .returning();
      if (!updated) return null;
      if (row.forgeRepoId) {
        const [project] = await tx
          .select({ accountId: projects.accountId })
          .from(projects)
          .where(eq(projects.id, row.projectId))
          .limit(1);
        if (!project) throw new GitPushFenceError("Push project is missing");
        await recordForgeSelfOperation(tx, {
          accountId: project.accountId,
          provider: row.gitProvider,
          host: new URL(effectiveGitRepoUrl(row.repoUrl)).host,
          repoId: row.forgeRepoId,
          kind: "push",
          target: row.branch,
          sha: null,
          pushRequestId: row.id,
        });
      }
      return {
        sendAttempts: updated.sendAttempts,
        command,
        // The coverage of the probe and the write user's link remain independent.
        coverageFence: anchor
          ? null
          : (probeCoverage(probeAuthority) ??
            (updated.credentialFence && "integrationId" in updated.credentialFence
              ? updated.credentialFence
              : null)),
        userCredential: {
          principal: updated.credentialPrincipal,
          fence: updated.credentialUserFence,
        },
      };
    })
    .catch(async (error: Error) => {
      if (error instanceof PushCredentialMismatchError && !liftLegacy) {
        await settleUnsentCredentialRefusal(db, row, "credential_mismatch");
        return null;
      }
      if (!(error instanceof UserCredentialChangedError)) throw error;
      if (pin) {
        await settleUnsentCredentialRefusal(db, row, "credential_mismatch");
        return null;
      }
      await settleGitPush(db, {
        pushId: row.id,
        unfrozen: row.command ? undefined : "initial",
        outcome: {
          state: "failed",
          error: error.message,
          errorClass: "user_link_changed",
        },
      });
      return null;
    });
  if (!counted) return loadGitPushRequest(db, pushId);
  const command = counted.command;

  // A sole Result attempt that started no runtime job is refunded with its terminal settle, so
  // its outcome attributes to no credential; other owners keep their counted refusal.
  const failNotStarted = (error: string, errorClass: GitPushErrorClass) =>
    row.origin === "publication" && counted.sendAttempts === 1
      ? settleGitPush(db, {
          pushId: row.id,
          refundNotStarted: true,
          outcome: { state: "failed", error, errorClass },
        })
      : failRow(db, row.id, error, errorClass);
  const notStarted = async (reason: string, errorClass: GitPushErrorClass) => {
    if (counted.sendAttempts <= 1) await failNotStarted(reason, errorClass);
    else await setRowState(db, row, ["dispatching"], "awaiting_result");
  };

  try {
    let nonWaiting = options.nonWaiting;
    if (row.origin === "publication") {
      const hold = landingHoldForE2e(row.taskId, row.id, "beforeSend");
      if (hold) {
        await hold;
        // Background work can hold the task row at release. Wait it out, so the
        // released test send always reaches its owner check.
        nonWaiting = undefined;
      }
    }
    const send = () => {
      // A bridge invocation may dispatch remotely; its owner supplies any unsent proof.
      witness.sendStarted = true;
      return sendRepoRuntimeCommand(db, resolution.target, command, {
        timeoutMs: GIT_PUSH_START_ACK_TIMEOUT_MS,
        commandId: wireCommandId(row.id),
        nonWaiting,
        coverageFence: counted.coverageFence,
        pushAnchor: anchor ?? undefined,
        userCredential: counted.userCredential,
        lockOwners:
          options.lockOwners && !options.lockOwners.policy
            ? async (tx) => {
                await lockGitPushStartOwner(
                  tx,
                  row,
                  counted.sendAttempts,
                  sshExecution,
                  options.leaseToken,
                );
                await options.lockOwners?.(tx).catch((error: Error) => {
                  if (error instanceof PublicationWait || isLockContention(error)) throw error;
                  console.error("[git-push] owner check failed:", error);
                  throw new GitPushFenceError("Push owner check failed");
                });
              }
            : gitPushOwnerPolicy.bind({
                row,
                sendAttempts: counted.sendAttempts,
                sshExecution,
                caller: options.lockOwners?.policy,
                leaseToken: options.leaseToken,
              }),
      });
    };
    const ack = externalAdmission ? await withExternalCause(externalAdmission, send) : await send();
    const started = gitPushResultSchema.safeParse(ack.result);
    if (!started.success || started.data.pushId !== row.id) {
      // The runtime accepted something; keep waiting for its outcome.
      await setRowState(db, row, ["dispatching"], "awaiting_result");
    } else {
      await setRowState(db, row, ["dispatching"], "running");
    }
  } catch (error) {
    // Refund only the invocation whose frozen row still matches this observation.
    const refusedRound =
      error instanceof PublicationValidationPending && counted.sendAttempts === 1
        ? error.roundId
        : undefined;
    if (refusedRound) await landingHoldForE2e(row.taskId, row.id, "beforeRefund");
    const refundSend = () =>
      withDbRetry(
        () =>
          db.transaction(async (tx) => {
            if (refusedRound)
              await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, row.taskId))
                .for(TASK_ROW_LOCK);
            const [current] = await tx
              .select()
              .from(gitPushRequests)
              .where(eq(gitPushRequests.id, row.id))
              .for("update")
              .limit(1);
            if (
              current?.state !== "dispatching" ||
              current.sendAttempts !== counted.sendAttempts ||
              current.ownerEffectId !== row.ownerEffectId ||
              current.taskId !== row.taskId ||
              current.projectId !== row.projectId ||
              current.origin !== row.origin ||
              current.repoUrl !== row.repoUrl ||
              current.forgeRepoId !== row.forgeRepoId ||
              current.coordinatorAgentId !== row.coordinatorAgentId ||
              current.runtimeId !== row.runtimeId ||
              current.branch !== row.branch
            )
              return;
            await tx
              .update(gitPushRequests)
              .set({ sendAttempts: current.sendAttempts - 1 })
              .where(
                and(
                  eq(gitPushRequests.id, current.id),
                  eq(gitPushRequests.state, "dispatching"),
                  eq(gitPushRequests.sendAttempts, counted.sendAttempts),
                ),
              );
            if (refusedRound) await renewReleasedPush(tx, row.taskId, refusedRound, current.id);
          }),
        { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
      ).catch((refundError: Error) => {
        console.warn("[git-push] unsent send-attempt refund deferred", {
          pushId: row.id,
          site: describeLockContention(refundError, "GitPush send-attempt refund"),
        });
      });
    // The repository runtime wrapper translates a proven no-send into an unavailable target.
    const pausedBeforeDispatch =
      error instanceof Error &&
      (isTaskExecutionPausedError(error) ||
        (error instanceof RepoRuntimeTargetError &&
          error.cause instanceof Error &&
          isTaskExecutionPausedError(error.cause)));
    if (error instanceof UnsentDispatchContentionError && row.origin === "ssh") {
      // The inline SSH key cannot be replayed. A certified no-send is terminal.
      await notStarted(reportRuntimeDispatchFailure(error, "git-push"), "transient");
      return loadGitPushRequest(db, pushId);
    }
    // The repository wrapper classifies ACK loss separately, including relay
    // reply loss. Only a pre-write session refusal can re-arm this command.
    const sessionLostBeforeDispatch =
      pin &&
      error instanceof RepoRuntimeTargetError &&
      error.outcome === "unavailable" &&
      ((error.cause instanceof Error &&
        !isCommandAckLostError(error.cause) &&
        isSessionSupersededError(error.cause)) ||
        (error.cause instanceof CommandNotDispatchedError && error.cause.sessionUnavailable));
    if (
      error instanceof UnsentDispatchContentionError ||
      error instanceof PublicationWait ||
      pausedBeforeDispatch ||
      sessionLostBeforeDispatch
    ) {
      await refundSend();
      if (pausedBeforeDispatch || sessionLostBeforeDispatch) return loadGitPushRequest(db, pushId);
      throw error;
    }
    if (error instanceof UserCredentialChangedError) {
      await settleGitPush(db, {
        pushId: row.id,
        provenFirstSendRefusal: counted.sendAttempts === 1,
        outcome: {
          state: "failed",
          error: error.message,
          errorClass: "user_link_changed",
        },
      });
    } else if (error instanceof Error && isCommandAckLostError(error)) {
      // Pinned starts and SSH keys are single-send even if the runtime drops its ACK cache.
      if (pin || row.origin === "ssh")
        await setRowState(db, row, ["dispatching"], "awaiting_result");
    } else if (error instanceof CommandAckRejectedError) {
      if (error.errorCode === "redaction_capacity_exceeded")
        await failNotStarted("runtime redaction registry is full", "redaction_capacity_exceeded");
      else {
        reportPublicFailure(error, "git-push");
        await notStarted(publicFailureReason("push_runtime_refused"), "permanent");
      }
    } else if (error instanceof GitPushFenceError || error instanceof CoverageChangedError) {
      await notStarted(error.message, "permanent");
    } else if (error instanceof CommandNotDispatchedError) {
      await notStarted(reportRuntimeDispatchFailure(error, "git-push"), "transient");
    } else if (error instanceof RepoRuntimeTargetError) {
      await notStarted(error.message, error.outcome === "unavailable" ? "transient" : "permanent");
    } else {
      throw error;
    }
    // A start ACK or send error carries no terminal forge outcome, so it charges no shared
    // cause; attribution uses the persisted terminal result.
  }
  return loadGitPushRequest(db, pushId);
}

/** Recover delivery and transcript publication from the durable refusal reservation. */
export async function replayGitPushRefusalNotice(db: AppDb, row: GitPushRequestRow): Promise<void> {
  if (row.errorClass !== "remote_head_moved") return;
  const [failure] = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, row.taskId), eq(events.dedupeKey, `git-push:${row.id}`)))
    .limit(1);
  if (failure) await publishInsertedTaskEvent(db, failure);
  const [pending] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.notificationId, `git-push-remote-head-moved:${row.id}`))
    .limit(1);
  if (!pending) return;
  if (pending.triggeringEventId) {
    const [event] = await db
      .select()
      .from(events)
      .where(eq(events.id, pending.triggeringEventId))
      .limit(1);
    if (event) await publishInsertedTaskEvent(db, event);
  }

  await requestPendingInputDrain(db, pending.targetAgentId, { kind: "dispatch" });
}

/**
 * CAS an active row terminal and make its owner effect claimable now. One
 * short DB-only step: the follow-ups run in the owner effect. Returns the
 * owner effect id when this call settled the row.
 */
export async function settleGitPush(
  db: AppDb,
  input: {
    pushId: string;
    /** Required for a runtime report: only the runtime the push went to settles it. */
    runtimeId?: string;
    /** Exact GitPushFinished body from the authenticated runtime signal receipt transaction. */
    authenticatedReport?: { branch: string; receiptReplay?: true };
    deadlineClaimToken?: string;
    unfrozen?: "initial" | "renewal";
    /** Proven local credential refusal; a frozen command alone does not prove a send. */
    unsent?: {
      ownerEffectId: string | null;
      cause: UnsentCredentialCause | "push_not_started" | "signed_commits_required";
    };
    /** Only a refused first send can prove that no runtime job started. Rechecked under lock. */
    provenFirstSendRefusal?: boolean;
    /**
     * The sole counted attempt provably started no runtime job: settle only that still-dispatching
     * reservation and refund it in the same UPDATE. A competing counted send is left to reconcile.
     */
    refundNotStarted?: boolean;
    now?: Date;
    outcome:
      | { state: "succeeded"; headSha: string }
      | {
          state: "failed";
          error: string;
          attemptedHeadSha?: string;
          errorClass?: GitPushErrorClass | "auth_rejected" | "user_link_changed" | null;
        };
  },
  /** The caller's open transaction, such as a signal receipt. */
  outer?: AppDbOrTx,
): Promise<{ settled: boolean; ownerEffectId: string | null }> {
  const runner = outer ?? db;
  const [target] = await runner
    .select({
      taskId: gitPushRequests.taskId,
      projectId: gitPushRequests.projectId,
    })
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, input.pushId))
    .limit(1);
  if (!target) return { settled: false, ownerEffectId: null };
  const boundary = productionTaskEntityMutationBoundary(db);
  const emitted: (typeof events.$inferSelect)[] = [];
  let refusal: GitPushRequestRow | undefined;
  const settle = async (
    transaction: Promise<
      TaskEntityMutationCommit<{ settled: boolean; ownerEffectId: string | null }>
    >,
  ) => {
    if (outer !== undefined && !("$client" in runner)) {
      const committed = await transaction;
      // A savepoint is not the receipt commit. Root fanout must not wait on its
      // still-open transaction, and a rolled-back receipt must install no frame.
      if (
        !collectPostcommitPublication(
          runner,
          `task-entity:${target.taskId}:zz-git-push:${input.pushId}`,
          async () => {
            await boundary.settle(Promise.resolve(committed), [target.taskId]);
          },
        )
      )
        boundary.evict([target.taskId]);
      return committed.value;
    }
    return boundary.settle(transaction, [target.taskId]);
  };
  const result = await settle(
    runner.transaction(async (tx) => {
      // Only a reported success can admit evidence below.
      if (input.authenticatedReport && input.outcome.state === "succeeded")
        await prelockEvidenceAccount(tx, target.projectId);
      await lockProjectRow(tx, target.projectId, "share");
      return boundary.mutateInTransaction(tx, target.taskId, async (ownerTx) => {
        // Check the current identity before a failed goal root advances its sequence.
        const [candidate] = await ownerTx
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, input.pushId))
          .for("update")
          .limit(1);
        if (
          (input.unfrozen === "initial" && candidate?.command !== null) ||
          (input.unfrozen === "renewal" && candidate?.renewalCommand !== null) ||
          (input.unsent !== undefined &&
            (candidate?.state !== "dispatching" ||
              candidate.sendAttempts !== 0 ||
              candidate.ownerEffectId !== input.unsent.ownerEffectId ||
              (!pinnedFence(candidate) &&
                !(await replacementOwnerMatches(ownerTx, candidate, true)))))
        ) {
          return {
            value: { settled: false, ownerEffectId: candidate?.ownerEffectId ?? null },
            sources: [],
          };
        }
        const report = input.authenticatedReport;
        if (
          candidate &&
          pinnedFence(candidate) &&
          input.outcome.state === "succeeded" &&
          (!report || !fullGitShaSchema.safeParse(input.outcome.headSha).success)
        ) {
          return { value: { settled: false, ownerEffectId: null }, sources: [] };
        }
        if (
          report &&
          (!candidate ||
            !input.runtimeId ||
            candidate.runtimeId !== input.runtimeId ||
            candidate.branch !== report.branch ||
            candidate.sendAttempts <= 0)
        ) {
          return { value: { settled: false, ownerEffectId: null }, sources: [] };
        }
        // A start ACK and a deadline are not outcomes. Only an authenticated
        // GitPushFinished for this exact reservation can replace "no report".
        const lateReport =
          report !== undefined &&
          candidate?.state === "failed" &&
          candidate.failureCause === "runtime_no_report" &&
          (input.outcome.state === "failed" ||
            candidate.origin === "ssh" ||
            fullGitShaSchema.safeParse(input.outcome.headSha).success);
        // Historical failures and scalar receipts settle only the child journal.
        // They cannot retry credentials, modify a task or resume a displaced owner.
        const evidenceOnly =
          lateReport &&
          (input.outcome.state === "failed" ||
            (candidate.origin !== "ssh" && !pinnedFence(candidate)));
        if (report?.receiptReplay && !lateReport) {
          return { value: { settled: false, ownerEffectId: null }, sources: [] };
        }
        const linkRefused =
          input.outcome.state === "failed" && input.outcome.errorClass === "user_link_changed";
        const deadlineRelease = Boolean(input.deadlineClaimToken);
        const failureCause: GitPushRequestRow["failureCause"] =
          deadlineRelease && candidate
            ? candidate.sendAttempts > 0
              ? "runtime_no_report"
              : candidate.preparationFailure === "credential"
                ? "credential_preparation_failed"
                : "push_not_started"
            : null;
        const waitingForTerminal =
          candidate?.linkChangePending && input.runtimeId === undefined && !deadlineRelease;
        if (
          candidate &&
          isActiveGitPushState(candidate.state) &&
          (waitingForTerminal ||
            (linkRefused &&
              candidate.sendAttempts > 0 &&
              !(input.provenFirstSendRefusal && candidate.sendAttempts === 1)))
        ) {
          if (linkRefused)
            await ownerTx
              .update(gitPushRequests)
              .set({
                state: "awaiting_result",
                linkChangePending: true,
                deadlineClaimToken: null,
                deadlineClaimUntil: null,
              })
              .where(eq(gitPushRequests.id, candidate.id));
          return {
            value: { settled: false, ownerEffectId: candidate.ownerEffectId },
            sources: [],
          };
        }
        const [currentTask] = await ownerTx
          .select()
          .from(tasks)
          .where(eq(tasks.id, target.taskId))
          .limit(1);
        const currentLease =
          candidate?.expectedRemoteHeadSha?.toLowerCase() ===
          currentTask?.codeTargetRemoteHeadSha?.toLowerCase();
        const outcome: typeof input.outcome =
          !evidenceOnly &&
          input.outcome.state === "succeeded" &&
          !(candidate && pinnedFence(candidate)) &&
          candidate?.origin !== "ssh" &&
          candidate?.expectedRemoteHeadSha !== null &&
          currentTask?.codeTarget &&
          (!currentLease ||
            candidate?.codeTargetEpoch !== currentTask.codeTargetEpoch ||
            !fullGitShaSchema.safeParse(input.outcome.headSha).success)
            ? {
                state: "failed" as const,
                error: REMOTE_HEAD_MOVED_REASON,
                errorClass: "remote_head_moved" as const,
              }
            : input.outcome;
        const reason =
          outcome.state === "failed" && outcome.errorClass !== "remote_head_moved"
            ? linkRefused || candidate?.linkChangePending
              ? "link_changed"
              : outcome.errorClass === "auth_rejected"
                ? "auth"
                : null
            : null;
        const [consumed] =
          reason && candidate?.ownerEffectId
            ? await ownerTx
                .select({ id: gitPushRequests.id })
                .from(gitPushRequests)
                .where(
                  and(
                    eq(gitPushRequests.ownerEffectId, candidate.ownerEffectId),
                    sql`${gitPushRequests.credentialReissueOf} IS NOT NULL`,
                    sql`coalesce(${gitPushRequests.credentialReissueReason}, 'auth') = ${reason}`,
                  ),
                )
                .limit(1)
            : [];
        // Deadline release supplies no proof that the original credential stopped being used.
        const canReplace =
          candidate !== undefined &&
          !pinnedFence(candidate) &&
          candidate.origin !== "ssh" &&
          !isLinkedGitLabPush(candidate) &&
          isActiveGitPushState(candidate.state) &&
          reason !== null &&
          !consumed &&
          !deadlineRelease &&
          (reason === "link_changed" ||
            effectiveCredentialPrincipal(candidate)?.startsWith("user:")) &&
          (await replacementOwnerMatches(ownerTx, candidate));
        // The goal sequence counts failures. Check the owning sequence before changing state.
        const candidatePin = candidate && pinnedFence(candidate);
        // Only a frozen, never-sent launch may wait past its reservation deadline.
        // Recheck the live submission under the same locks as terminal settlement.
        if (
          input.deadlineClaimToken &&
          candidate?.deadlineClaimToken === input.deadlineClaimToken &&
          candidate.origin === "publication" &&
          candidate.state === "dispatching" &&
          candidate.sendAttempts === 0 &&
          candidatePin &&
          candidate.command?.pinned &&
          !candidate.linkChangePending &&
          currentLease &&
          (await latestRequest(ownerTx, candidate)) &&
          (await replacementOwnerMatches(ownerTx, candidate, true, "validationHold"))
        ) {
          const [renewed] = await ownerTx
            .update(gitPushRequests)
            .set(renewedWindow(candidate, input.now))
            .where(
              and(
                eq(gitPushRequests.id, candidate.id),
                eq(gitPushRequests.deadlineClaimToken, input.deadlineClaimToken),
                lte(gitPushRequests.deadlineAt, input.now ?? dbNow()),
                liveAtValidationAdmission(),
              ),
            )
            .returning({ id: gitPushRequests.id });
          if (renewed) return { value: { settled: false, ownerEffectId: null }, sources: [] };
        }
        const pinnedOwner =
          !evidenceOnly &&
          candidate &&
          candidatePin &&
          currentLease &&
          (await isCurrentOwner(ownerTx, candidate, { sshCheckoutOnly: true })) &&
          (await replacementOwnerMatches(
            ownerTx,
            candidate,
            true,
            report &&
              candidate.expectedRemoteHeadSha !== null &&
              (outcome.state === "succeeded" || outcome.errorClass === "remote_head_moved")
              ? "receipt"
              : "settlement",
          ));
        if (outcome.state === "succeeded" && candidate)
          await beforeTagOwnerChange(ownerTx, [candidate.taskId]);
        const settled = await ownerTx
          .update(gitPushRequests)
          .set({
            state: outcome.state,
            // Displaced success preserves the recovery requirement.
            ...(candidatePin && (failureCause === "runtime_no_report" || lateReport)
              ? {
                  credentialFence: {
                    ...candidatePin,
                    recoveredByPushId:
                      candidatePin.recoveredByPushId ??
                      (lateReport && (evidenceOnly || pinnedOwner) ? undefined : null),
                  },
                }
              : {}),
            headSha: outcome.state === "succeeded" ? outcome.headSha.toLowerCase() : null,
            attemptedHeadSha:
              outcome.state === "failed" &&
              input.runtimeId !== undefined &&
              candidate?.sendAttempts &&
              candidate.expectedRemoteHeadSha !== null &&
              outcome.errorClass !== "remote_head_moved" &&
              outcome.errorClass !== "conflict" &&
              outcome.attemptedHeadSha?.length === 40 &&
              fullGitShaSchema.safeParse(outcome.attemptedHeadSha).success
                ? outcome.attemptedHeadSha.toLowerCase()
                : null,
            error:
              outcome.state === "failed"
                ? failureCause
                  ? publicFailureReason(failureCause)
                  : outcome.error
                : null,
            failureCause,
            errorClass:
              outcome.state === "failed"
                ? candidate &&
                  pinnedFence(candidate) &&
                  (outcome.errorClass === "auth_rejected" ||
                    linkRefused ||
                    candidate.linkChangePending)
                  ? "credential_rejected"
                  : outcome.errorClass === "remote_head_moved"
                    ? "remote_head_moved"
                    : deadlineRelease && candidate?.linkChangePending
                      ? "credential_reissue_exhausted"
                      : outcome.errorClass === "user_link_changed" || candidate?.linkChangePending
                        ? consumed
                          ? "credential_reissue_exhausted"
                          : "credential_expired"
                        : outcome.errorClass === "auth_rejected"
                          ? sql`CASE WHEN EXISTS (SELECT 1 FROM git_push_requests consumed WHERE consumed.owner_effect_id = ${gitPushRequests.ownerEffectId} AND consumed.credential_reissue_of IS NOT NULL AND coalesce(consumed.credential_reissue_reason, 'auth') = 'auth') THEN 'credential_reissue_exhausted' WHEN coalesce(${gitPushRequests.renewalCredentialPrincipal}, ${gitPushRequests.credentialPrincipal}) LIKE 'user:%' OR ${gitPushRequests.credentialExpiresAt} IS NOT NULL THEN 'credential_expired' ELSE 'credential_rejected' END`
                          : (outcome.errorClass ?? null)
                : null,
            ...(input.refundNotStarted ? { sendAttempts: 0 } : {}),
            completedAt: input.now ?? dbNow(),
            deadlineClaimToken: null,
            deadlineClaimUntil: null,
          })
          .where(
            and(
              eq(gitPushRequests.id, input.pushId),
              input.deadlineClaimToken
                ? eq(gitPushRequests.deadlineClaimToken, input.deadlineClaimToken)
                : undefined,
              input.deadlineClaimToken
                ? lte(gitPushRequests.deadlineAt, input.now ?? dbNow())
                : undefined,
              input.unsent !== undefined
                ? and(eq(gitPushRequests.state, "dispatching"), eq(gitPushRequests.sendAttempts, 0))
                : input.refundNotStarted
                  ? and(
                      eq(gitPushRequests.state, "dispatching"),
                      eq(gitPushRequests.sendAttempts, 1),
                    )
                  : lateReport
                    ? and(
                        eq(gitPushRequests.state, "failed"),
                        eq(gitPushRequests.origin, candidate.origin),
                        eq(gitPushRequests.failureCause, "runtime_no_report"),
                        eq(gitPushRequests.sendAttempts, candidate.sendAttempts),
                        eq(gitPushRequests.branch, report.branch),
                      )
                    : inArray(gitPushRequests.state, [...ACTIVE_GIT_PUSH_STATES]),
              input.runtimeId === undefined
                ? undefined
                : eq(gitPushRequests.runtimeId, input.runtimeId),
            ),
          )
          .returning();
        const settledPush = settled[0];
        if (evidenceOnly)
          return { value: { settled: !!settledPush, ownerEffectId: null }, sources: [] };
        if (
          settledPush?.state === "succeeded" &&
          report &&
          currentTask?.remoteId &&
          (pinnedFence(settledPush) || settledPush.origin === "ssh")
        ) {
          const review = await landingReview(ownerTx, currentTask, settledPush);
          await ownerTx
            .update(gitPushRequests)
            .set({
              credentialFence: { ...settledPush.credentialFence, review },
            })
            .where(eq(gitPushRequests.id, settledPush.id));
        }
        if (settledPush?.headSha || settledPush?.attemptedHeadSha) {
          await ownerTx
            .update(forgeSelfOperations)
            .set({
              sha: settledPush.headSha ?? settledPush.attemptedHeadSha,
            })
            .where(eq(forgeSelfOperations.pushRequestId, settledPush.id));
        }
        const terminal = settled[0];
        const pin = terminal && pinnedFence(terminal);
        const currentPinned =
          terminal &&
          pin &&
          pinnedOwner &&
          (!pin.sourceSha || !terminal.headSha || terminal.headSha === pin.sourceSha);
        let targetChanged = false;
        if (
          terminal?.state === "failed" &&
          !currentTask?.dirty &&
          (currentPinned || (pin && (await ownsAmendedDirtyClaim(ownerTx, terminal, currentTask))))
        ) {
          await ownerTx.update(tasks).set({ dirty: true }).where(eq(tasks.id, terminal.taskId));
          targetChanged = true;
        }
        const currentSsh =
          terminal?.origin === "ssh" &&
          terminal.state === "succeeded" &&
          report &&
          currentTask?.remoteId &&
          currentLease &&
          fullGitShaSchema.safeParse(terminal.headSha).success &&
          (await isCurrentOwner(ownerTx, terminal, { sshCheckoutOnly: true }));
        if (
          terminal?.state === "succeeded" &&
          report &&
          currentTask &&
          (currentPinned || currentSsh)
        ) {
          // A teammate can land the task owner's work without becoming its automatic writer.
          const checkout = pin?.checkout ?? (await frozenSshExecution(ownerTx, terminal));
          if (checkout)
            await ownerTx
              .update(gitPushRequests)
              .set({
                credentialFence: sql`credential_fence || jsonb_build_object('publishedByPushId', ${terminal.id}::text)`,
              })
              .where(unpublishedAutoWriters(terminal, currentTask.createdBy, checkout));
        }
        if (
          terminal?.state === "succeeded" &&
          report &&
          ((currentPinned && terminal.origin === "manual") || currentSsh)
        ) {
          // Record supersession under the task lock. Historical reports can change the
          // wait's outcome but cannot establish or erase this recovery decision.
          const waits = await ownerTx
            .update(gitPushRequests)
            .set({
              credentialFence: sql`credential_fence || jsonb_build_object('recoveredByPushId', ${terminal.id}::text)`,
            })
            .where(
              and(
                unresolvedPinnedWait(terminal),
                sql`(created_at,id) < (select created_at,id from git_push_requests where id=${terminal.id})`,
              ),
            )
            .returning({ ownerEffectId: gitPushRequests.ownerEffectId });
          for (const wait of waits)
            if (wait.ownerEffectId)
              await rearmEffect(ownerTx, wait.ownerEffectId, {
                predicate: eq(taskEffects.state, "pending"),
              });
        }
        if (
          terminal &&
          input.unsent &&
          terminal.origin !== "auto" &&
          terminal.origin !== "publication"
        ) {
          // The signing refusal's own error names the branch.
          const { cause } = input.unsent;
          const copy =
            (cause === "signed_commits_required" ? terminal.error : null) ??
            publicFailureReason(cause);
          const failed = await insertChatFailureEvent(ownerTx, {
            taskId: terminal.taskId,
            agentId: terminal.coordinatorAgentId,
            payload: {
              type: "SystemPushFailed",
              reason: pushFailureReason(copy, terminal.error),
            },
            dedupeKey: `git-push:${terminal.id}`,
            publication: "caller",
          });
          if (failed.inserted) emitted.push(failed.row);
        }
        const authenticatedSshResult = report !== undefined && terminal?.origin === "ssh";
        if (
          terminal &&
          terminal.expectedRemoteHeadSha !== null &&
          (pin
            ? currentPinned
            : authenticatedSshResult && terminal.errorClass === "remote_head_moved"
              ? currentLease && (await isCurrentOwner(ownerTx, terminal, { sshCheckoutOnly: true }))
              : await gitPushOwnerMatches(
                  ownerTx,
                  terminal,
                  true,
                  authenticatedSshResult ? { sshCheckoutOnly: true } : undefined,
                ))
        ) {
          const task = currentTask;
          if (
            task?.codeTarget &&
            terminal.codeTargetEpoch === task.codeTargetEpoch &&
            task.codeTargetAdoptFromSha === null &&
            sameRepositoryUrl(
              terminal.repoUrl,
              task.codeTarget.repository.repoUrl,
              task.codeTarget.repository.provider,
            ) &&
            terminal.gitProvider === task.codeTarget.repository.provider &&
            terminal.branch === task.codeTarget.branch
          ) {
            if (
              terminal.state === "succeeded" &&
              terminal.headSha &&
              fullGitShaSchema.safeParse(terminal.headSha).success &&
              currentLease &&
              terminal.headSha.toLowerCase() !== terminal.expectedRemoteHeadSha.toLowerCase()
            ) {
              await ownerTx
                .update(tasks)
                .set({ codeTargetRemoteHeadSha: terminal.headSha.toLowerCase() })
                .where(eq(tasks.id, task.id));
            } else if (terminal.errorClass === "remote_head_moved") {
              await ownerTx
                .update(tasks)
                .set({ codeTargetPushRefusedAt: input.now ?? dbNow(), dirty: true })
                .where(eq(tasks.id, task.id));
              targetChanged = true;
              if (terminal.origin !== "auto") {
                const failed = await insertChatFailureEvent(ownerTx, {
                  taskId: task.id,
                  agentId: terminal.coordinatorAgentId,
                  payload: {
                    type: "SystemPushFailed",
                    reason: pushFailureReason(REMOTE_HEAD_MOVED_REASON, terminal.error),
                  },
                  dedupeKey: `git-push:${terminal.id}`,
                  publication: "caller",
                });
                if (failed.inserted) emitted.push(failed.row);
              }
              const [state] = await ownerTx
                .select()
                .from(taskStates)
                .where(eq(taskStates.taskId, task.id))
                .limit(1);
              if (state && state.phase !== "closed") {
                const notice = await insertPendingAgentInput(
                  ownerTx,
                  {
                    kind: "git_push_request",
                    id: ulid(),
                    taskId: task.id,
                    targetAgentId: terminal.coordinatorAgentId,
                    payload: REMOTE_HEAD_MOVED_NOTICE,
                    notificationId: `git-push-remote-head-moved:${terminal.id}`,
                    dispatchGuard: {
                      kind: "git_push_remote_head_moved",
                      cycle: state.cycle,
                      coordinatorAgentId: terminal.coordinatorAgentId,
                      epoch: task.codeTargetEpoch,
                    },
                  },
                  { emit: { kind: "git_push_request" } },
                  { ignoreConflict: true },
                );
                if (notice.event && notice.row) {
                  await ownerTx
                    .update(pendingAgentInputs)
                    .set({ triggeringEventId: notice.event.id })
                    .where(eq(pendingAgentInputs.id, notice.row.id));
                  emitted.push(notice.event);
                }
                refusal = terminal;
              }
            }
          }
        }
        if (
          !terminal &&
          candidate?.errorClass === "remote_head_moved" &&
          (input.runtimeId === undefined || input.runtimeId === candidate.runtimeId)
        )
          refusal = candidate;
        if (
          terminal?.state === "succeeded" &&
          terminal.headSha &&
          currentTask?.remoteId &&
          (currentPinned || currentSsh)
        ) {
          await admitEvidence(ownerTx, {
            taskId: terminal.taskId,
            pushId: terminal.id,
            sha: terminal.headSha,
          });
          await retirePinnedRequests(ownerTx, terminal.taskId);
        }
        if (terminal && canReplace) {
          // The terminal parent retains its frozen command. Its unique child owns a new command id.
          await ownerTx
            .insert(gitPushRequests)
            .values({
              id: derivedWireCommandId(
                `${reason === "auth" ? "git-push-user-reissue" : "git-push-link-reissue"}:${terminal.id}`,
              ),
              credentialReissueOf: terminal.id,
              credentialReissueReason: reason,
              taskId: terminal.taskId,
              projectId: terminal.projectId,
              runtimeId: terminal.runtimeId,
              coordinatorAgentId: terminal.coordinatorAgentId,
              repoUrl: terminal.repoUrl,
              forgeRepoId: terminal.forgeRepoId,
              gitProvider: terminal.gitProvider,
              defaultBranch: terminal.defaultBranch,
              branch: terminal.branch,
              origin: terminal.origin,
              ownerEffectId: terminal.ownerEffectId,
              actorUserId: terminal.actorUserId,
              mergeCheckBase: terminal.mergeCheckBase,
              expectedRemoteHeadSha: terminal.expectedRemoteHeadSha,
              codeTargetEpoch: terminal.codeTargetEpoch,
              timeoutSeconds: terminal.timeoutSeconds,
              deadlineAt: dbNowPlus(
                sql`(${terminal.timeoutSeconds + DEADLINE_SLACK_SECONDS} * interval '1 second')`,
              ),
            })
            .onConflictDoNothing();
        }
        const ownerEffectId = settled[0]?.ownerEffectId ?? null;
        if (terminal && ownerEffectId !== null && (!lateReport || !pin || currentPinned)) {
          await rearmEffect(ownerTx, ownerEffectId, {
            now: input.now,
            predicate:
              lateReport && !pin
                ? and(
                    eq(taskEffects.effectKind, "git_push"),
                    eq(taskEffects.taskId, terminal.taskId),
                    sql`${taskEffects.payload}->>'pushId' = ${terminal.id}`,
                    inArray(taskEffects.state, ["pending", "succeeded"]),
                  )
                : eq(taskEffects.state, "pending"),
          });
        }
        // `availableAt` feeds no entity field or slice; the owner's own
        // follow-ups publish what they change.
        return {
          value: { settled: settled.length > 0, ownerEffectId },
          sources: targetChanged ? ["tasks"] : [],
        };
      });
    }),
  );
  for (const event of emitted) {
    if (outer === undefined || "$client" in runner) await publishInsertedTaskEvent(runner, event);
    else
      collectPostcommitPublication(runner, `git-push-event:${event.id}`, async (root) => {
        await publishInsertedTaskEvent(root, event);
      });
  }
  if (refusal) {
    const row = refusal;
    const deliver = (root: AppDb) => replayGitPushRefusalNotice(root, row);
    if (
      !collectPostcommitPublication(runner, `git-push-refusal:${row.id}`, deliver) &&
      (outer === undefined || "$client" in runner)
    )
      runAfterCommit(db, "git-push-refusal", deliver);
  }
  return result;
}

/** Fail every active row past its deadline. Returns the owner effects woken. */
export async function sweepGitPushDeadlines(
  db: AppDb,
  options: { now?: Date } = {},
): Promise<string[]> {
  const overdue = await claimGitPushDeadlines(db, { limit: 200, now: options.now });
  const woken: string[] = [];
  for (const claim of overdue) {
    const result = await settleClaimedGitPushDeadline(db, claim);
    if (result.ownerEffectId) woken.push(result.ownerEffectId);
  }
  return woken;
}

export interface ClaimedGitPushDeadline {
  row: typeof gitPushRequests.$inferSelect;
  now?: Date;
}

export function gitPushDeadlineCandidatesQuery(
  db: AppDbOrTx,
  options: { limit: number; now?: Date; pushId?: string },
  lock = true,
) {
  const query = db
    .select()
    .from(gitPushRequests)
    .where(
      and(
        sql`${gitPushRequests.state} IN ('dispatching', 'awaiting_result', 'running')`,
        options.pushId ? eq(gitPushRequests.id, options.pushId) : undefined,
        lte(gitPushRequests.deadlineAt, options.now ?? dbNow()),
        sql`(${gitPushRequests.deadlineClaimToken} IS NULL OR ${gitPushRequests.deadlineClaimUntil} < ${options.now ? sql`${options.now}::timestamptz` : dbNow()})`,
      ),
    )
    .orderBy(gitPushRequests.deadlineAt, gitPushRequests.id)
    .limit(options.limit);
  return lock ? query.for("update", { skipLocked: true }) : query;
}

export async function claimGitPushDeadlines(
  db: AppDb,
  options: { limit: number; now?: Date; pushId?: string; signal?: AbortSignal },
): Promise<ClaimedGitPushDeadline[]> {
  if (idleClaimProbe(db)) {
    const candidate = gitPushDeadlineCandidatesQuery(db, { ...options, limit: 1 }, false);
    if (!(await readIdleCandidate(db, candidate, async () => (await candidate).length > 0)))
      return [];
  }
  options.signal?.throwIfAborted();
  return db.transaction(async (tx) => {
    const rows = await gitPushDeadlineCandidatesQuery(tx, options);
    const claims: ClaimedGitPushDeadline[] = [];
    for (const row of rows) {
      const [claimed] = await tx
        .update(gitPushRequests)
        .set({
          deadlineClaimToken: ulid(),
          deadlineClaimUntil: options.now
            ? new Date(options.now.getTime() + 60_000)
            : dbNowPlus(sql`interval '60 seconds'`),
        })
        .where(eq(gitPushRequests.id, row.id))
        .returning();
      if (claimed) claims.push({ row: claimed, now: options.now });
    }
    return claims;
  });
}

export async function releaseUnstartedGitPushDeadline(
  tx: Tx,
  { row }: ClaimedGitPushDeadline,
): Promise<void> {
  if (!row.deadlineClaimToken) return;
  await tx
    .update(gitPushRequests)
    .set({ deadlineClaimToken: null, deadlineClaimUntil: null })
    .where(
      and(
        eq(gitPushRequests.id, row.id),
        eq(gitPushRequests.deadlineClaimToken, row.deadlineClaimToken),
      ),
    );
}

export async function runClaimedGitPushDeadline(
  db: AppDb,
  claim: ClaimedGitPushDeadline,
): Promise<void> {
  await settleClaimedGitPushDeadline(db, claim);
}

async function settleClaimedGitPushDeadline(db: AppDb, claim: ClaimedGitPushDeadline) {
  return settleGitPush(db, {
    pushId: claim.row.id,
    deadlineClaimToken: claim.row.deadlineClaimToken ?? "",
    now: claim.now,
    outcome: { state: "failed", error: GIT_PUSH_DEADLINE_REASON },
  });
}

/** Run woken owner effects now instead of at the next periodic sweep. Best effort. */
export async function runOwnerEffects(db: AppDb, effectIds: readonly string[]): Promise<void> {
  if (effectIds.length === 0) return;

  await runEffectSweep(db, {
    kinds: NORMAL_RUNTIME_EFFECT_KINDS,
    effectIds,
    limit: effectIds.length,
  }).catch((err: Error) => {
    console.warn("[git-push] owner effect run failed", err);
  });
}

export async function manualLandingCurrent(tx: AppDbOrTx, row: GitPushRequestRow) {
  if (
    (row.origin !== "ssh" && (row.origin !== "manual" || !pinnedFence(row))) ||
    row.state !== "succeeded" ||
    !(await isCurrentOwner(tx, row, { sshCheckoutOnly: true }))
  )
    return false;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId));
  return (
    !!task &&
    (task.codeTarget === null ||
      task.codeTargetRemoteHeadSha?.toLowerCase() === row.headSha?.toLowerCase())
  );
}

export async function pinnedLandingOwned(tx: AppDbOrTx, row: GitPushRequestRow) {
  if (
    "$client" in tx ||
    !(await isCurrentOwner(tx, row, { sshCheckoutOnly: true })) ||
    !(await replacementOwnerMatches(tx, row, true, "settlement"))
  )
    return false;
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId));
  return (
    !!task &&
    (task.codeTarget === null || task.codeTargetRemoteHeadSha?.toLowerCase() === row.headSha)
  );
}

/** Wait on the original reservation. Supersession survives a late report on the original row. */
export async function reconcileMissingReport(
  db: AppDb,
  effect: TaskEffectRow,
  row: GitPushRequestRow,
) {
  const pin = pinnedFence(row);
  if (!pin || (row.failureCause !== "runtime_no_report" && pin.recoveredByPushId === undefined))
    return null;
  return db.transaction(async (tx) => {
    await lockProjectRow(tx, row.projectId, "share");
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .for(TASK_ROW_LOCK);
    const current = await loadGitPushRequest(tx, row.id);
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return { outcome: "lost_lease" } as const;
    const recoveryId = current ? pinnedFence(current)?.recoveredByPushId : undefined;
    if (recoveryId) {
      const manual = await loadGitPushRequest(tx, recoveryId);
      if (manual?.state !== "succeeded") throw new Error("Missing manual recovery proof");
      const checkout =
        manual.origin === "ssh"
          ? await frozenSshExecution(tx, manual)
          : pinnedFence(manual)?.checkout;
      return {
        outcome: "recovered",
        manual,
        sameCheckout: !!checkout && sameSshExecution(pin.checkout, checkout),
      } as const;
    }
    const wait = recoveryId === null || current?.failureCause === "runtime_no_report";
    await rearmEffect(tx, effect.id, {
      predicate: heldLease(effect),
      availableAt: wait ? sql`statement_timestamp()+interval '1 day'` : undefined,
    });
    return { outcome: "retry_scheduled" } as const;
  });
}

/**
 * Put a leased owner effect back until its push settles, as a no-progress
 * failure that charges the retry budget. Locks the push row first, the order
 * settlement uses, so a settlement that commits first is seen here (`settled`)
 * and one that commits after finds the effect pending and wakes it. An
 * `ownerWait` runs before the charge, under the task row taken without waiting
 * (renewal locks push, then task). A busy task row or an `ownerWait` throw
 * leaves the effect uncharged; an owner change that committed first is seen.
 */
export async function deferUntilGitPushSettles(
  db: AppDb,
  effect: TaskEffectRow,
  pushId: string,
  /** A lockless owner read before the charge; a throw leaves the effect uncharged. */
  ownerWait?: (tx: Tx, effect: TaskEffectRow) => Promise<void>,
): Promise<"retry_scheduled" | "lost_lease" | "settled"> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: gitPushRequests.id })
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, pushId))
      .for("update")
      .limit(1);
    const effective = await loadGitPushRequest(tx, pushId);
    const [row] = await tx
      .select({ state: gitPushRequests.state, origin: gitPushRequests.origin })
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, effective?.id ?? pushId))
      .for("update")
      .limit(1);
    if (row && !isActiveGitPushState(row.state)) return "settled" as const;
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return "lost_lease" as const;
    if (ownerWait) {
      await withUnsentDispatchContention("push wait owner", () =>
        tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, effect.taskId))
          .for(TASK_ROW_LOCK, { noWait: true }),
      );
      await ownerWait(tx, lease.effect);
    }
    const deferred = await deferEffectWithoutAttempt(tx, {
      effect: lease.effect,
      leaseToken: effect.leaseToken ?? "",
      reason: `waiting for push ${pushId}`,
    });
    return deferred.outcome === "applied" ? ("retry_scheduled" as const) : ("lost_lease" as const);
  });
}

/**
 * Whether `row` is still the task's latest push and its owner is unchanged.
 * Call it inside the transaction that writes on its answer: it locks the
 * project and coordinator rows.
 */
async function isCurrentOwner(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  options?: { sshCheckoutOnly?: true },
): Promise<boolean> {
  if (!(await gitPushOwnerMatches(db, row, true, options))) return false;
  return latestRequest(db, row);
}

function failedSshSettlement(row: GitPushRequestRow) {
  return (pinnedFence(row) || row.origin === "ssh") && row.state === "failed"
    ? { sshCheckoutOnly: true as const }
    : undefined;
}

// A base amendment moves the destination, not the unpublished checkout.
// This comparison is only for returning a failed automatic claim, never for I/O or landing.
async function ownsAmendedDirtyClaim(tx: Tx, row: GitPushRequestRow, task?: TaskRow) {
  const pin = pinnedFence(row);
  if (
    !task?.remoteId ||
    task.kind !== "goal" ||
    task.codeTarget ||
    !task.baseBranch ||
    task.baseBranch === row.defaultBranch ||
    row.origin !== "auto" ||
    row.state !== "failed" ||
    !pin ||
    pin.actorId !== task.createdBy ||
    pin.publishedByPushId ||
    pin.recoveredByPushId ||
    row.expectedRemoteHeadSha !== null ||
    row.codeTargetEpoch !== null
  )
    return false;
  const retained = { ...row, defaultBranch: task.baseBranch };
  return (
    (await isCurrentOwner(tx, retained, { sshCheckoutOnly: true })) &&
    replacementOwnerMatches(tx, retained, true, "settlement")
  );
}

/**
 * Put back the `dirty` flag a push claimed, when `row` is still the current
 * owner. Declares nothing: `dirty` is not an entity field.
 */
async function restoreDirtyIfCurrent(db: AppDb, row: GitPushRequestRow): Promise<void> {
  const boundary = productionTaskEntityMutationBoundary(db);
  await boundary.settle(
    db.transaction(async (tx) => {
      // `isCurrentOwner` locks the project; it goes before the task lock.
      await lockProjectRow(tx, row.projectId, "share");
      return boundary.mutateInTransaction(tx, row.taskId, async (ownerTx) => {
        const current = await loadGitPushRequest(ownerTx, row.id);
        const [task] = await ownerTx.select().from(tasks).where(eq(tasks.id, row.taskId));
        if (
          current?.id === row.id &&
          current.state === "failed" &&
          !pinnedFence(current)?.publishedByPushId &&
          ((await isCurrentOwner(ownerTx, current, failedSshSettlement(current))) ||
            (await ownsAmendedDirtyClaim(ownerTx, current, task)))
        ) {
          await ownerTx.update(tasks).set({ dirty: true }).where(eq(tasks.id, row.taskId));
        }
        return { value: undefined, sources: [] };
      });
    }),
    [row.taskId],
  );
}

/**
 * Append the push's one chat row, `SystemPushFailed`, deduped by push id.
 * With `restoreDirty`, the same transaction puts `dirty` back when `row` is
 * still the current owner.
 */
async function recordPushFailedEvent(
  db: AppDb,
  row: GitPushRequestRow,
  reason: string,
  restoreDirty: boolean,
): Promise<void> {
  if (row.origin === "auto") {
    if (restoreDirty) await restoreDirtyIfCurrent(db, row);
    return;
  }
  const boundary = productionTaskEntityMutationBoundary(db);
  const inserted = await boundary.settle(
    db.transaction(async (tx) => {
      // `isCurrentOwner` locks the project; it goes before the task lock.
      await lockProjectRow(tx, row.projectId, "share");
      return boundary.mutateInTransaction(tx, row.taskId, async (ownerTx) => {
        const event = await insertChatFailureEvent(ownerTx, {
          taskId: row.taskId,
          agentId: row.coordinatorAgentId,
          payload: {
            type: "SystemPushFailed",
            reason: pushFailureReason(reason, restoreDirty ? row.error : null),
          },
          dedupeKey: `git-push:${row.id}`,
          publication: "caller",
        });
        if (restoreDirty && (await isCurrentOwner(ownerTx, row, failedSshSettlement(row)))) {
          await ownerTx.update(tasks).set({ dirty: true }).where(eq(tasks.id, row.taskId));
        }
        return { value: event.inserted ? event.row : null, sources: [] };
      });
    }),
    [row.taskId],
  );
  if (inserted) await publishInsertedTaskEvent(db, inserted);
}

/**
 * Follow-ups of a settled row for its owner. The `branch-pushed` artifact
 * (task, branch, sha) and the chat row (push id) are deduped, so a retried
 * effect writes neither twice. PR creation reconciles the durable admission
 * against provider state before another mutation is admitted.
 *
 * Every write rechecks the owner inside its own transaction. Returns
 * `obsolete` when the repository or coordinator changed during the push,
 * `succeeded` / `failed` otherwise.
 */
export async function applyGitPushOutcome(
  db: AppDb,
  row: GitPushRequestRow,
  effect?: TaskEffectRow,
): Promise<"succeeded" | "failed" | "obsolete"> {
  if (row.origin !== "ssh" && row.codeTargetEpoch !== null) {
    const [task] = await db
      .select({ epoch: tasks.codeTargetEpoch })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .limit(1);
    if (task?.epoch !== row.codeTargetEpoch) return "obsolete";
  }
  const ssh = row.origin === "ssh";
  const historical =
    (ssh || pinnedFence(row)) && row.state === "succeeded"
      ? { historical: true as const }
      : undefined;
  if (!(await gitPushOwnerMatches(db, row, false, historical ?? failedSshSettlement(row)))) {
    if (row.origin === "auto" && row.state === "failed" && pinnedFence(row))
      await restoreDirtyIfCurrent(db, row);
    await recordPushFailedEvent(db, row, GIT_PUSH_IGNORED_REASON, false);
    return "obsolete";
  }
  if (row.errorClass === "remote_head_moved") {
    await replayGitPushRefusalNotice(db, row);
    return "failed";
  }
  if (row.state === "succeeded" && row.headSha) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
    const [project] = await db
      .select(pushProjectSelection)
      .from(projects)
      .where(eq(projects.id, row.projectId))
      .limit(1);
    if (!task || !project) return "obsolete";

    const recorded = await recordSuccessfulPush(
      db,
      row.taskId,
      project,
      { id: row.coordinatorAgentId, branchName: row.branch },
      row.headSha,
      {
        repositoryHeadAdvance: false,
        ssh: ssh ? true : undefined,
        publicationRepository: {
          repoUrl: row.repoUrl,
          provider: row.gitProvider,
          forgeRepoId: row.forgeRepoId,
        },
        stillOwned: (tx) =>
          pinnedFence(row)
            ? pinnedLandingOwned(tx, row)
            : gitPushOwnerMatches(tx, row, true, historical),
      },
    );
    if (recorded === "not-owned") {
      await recordPushFailedEvent(db, row, GIT_PUSH_IGNORED_REASON, false);
      return "obsolete";
    }
    if (
      task.remoteId &&
      effect?.leaseToken &&
      row.ownerEffectId === effect.id &&
      task.deliveryCode === "required" &&
      !task.codeTarget &&
      row.defaultBranch
    ) {
      const checkout = ssh ? await frozenSshExecution(db, row) : pinnedFence(row)?.checkout;
      const owner = checkout
        ? { generation: checkout.expectedExecutionGeneration, baseBranch: row.defaultBranch }
        : await convertedPushOwner(db, row, false);
      if (!owner) return "obsolete";
      if (task.kind === "goal") {
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
        if (state?.phase !== "assess") return "succeeded";
      }
      try {
        const pr = await continuePinnedPublication(db, {
          taskId: task.id,
          projectId: task.projectId,
          cycle: effect.originCycle,
          coordinatorAgentId: row.coordinatorAgentId,
          executionGeneration: owner.generation,
          pushRequestId: row.id,
          headSha: row.headSha.toLowerCase(),
          headBranch: row.branch,
          baseBranch: owner.baseBranch,
          producer: { kind: "push", effect: { id: effect.id, leaseToken: effect.leaseToken } },
        });
        if (pr.kind === "blocked") throw new Error("Pull request publication blocked");
        if (pr.kind === "unresolved") throw new Error("Pull request outcome is unconfirmed");
      } catch (error) {
        if (
          !(error instanceof Error) ||
          isLockContention(error) ||
          error instanceof EffectLeaseLostError
        )
          throw error;
        throw new PullRequestStageError(error);
      }
    }
    return "succeeded";
  }
  const reason = row.error ?? "push failed";
  if (row.origin === "auto" && BENIGN_PUSH_REASONS.has(reason)) {
    await restoreDirtyIfCurrent(db, row);
    return "failed";
  }
  await recordPushFailedEvent(db, row, pushFailureCatalogCopy(row), true);
  return "failed";
}

/** The chat reason of a failed push, naming its class when the runtime reported one. */
function pushFailureInternalReason(reason: string, errorClass: GitPushErrorClass | null): string {
  if (errorClass === "remote_head_moved") return REMOTE_HEAD_MOVED_REASON;
  if (errorClass === "transient") return `${reason} (transient error)`;
  if (
    errorClass === "permanent" ||
    errorClass === "credential_reissue_exhausted" ||
    errorClass === "redaction_capacity_exceeded"
  )
    return `${reason} (permanent error)`;
  if (errorClass === "conflict") return `${reason} (merge conflict)`;
  if (errorClass === "permission_denied") return `${reason} (permission denied)`;
  if (errorClass === "credential_rejected") return `${reason} (credential rejected)`;
  return reason;
}

/** Retries of one auto push after its first transient failure. */
export { AUTO_PUSH_RETRY_LIMIT };

/**
 * `git_push` effect payload. `autoRetry` (1..{@link AUTO_PUSH_RETRY_LIMIT})
 * numbers the retry `pushId` names, and `retryOf` is the failed auto push it
 * repeats. A retry's request row is inserted only when the retry runs.
 */
interface GitPushEffectPayload {
  sshExecution?: SshPushExecution;
  pushId?: string;
  autoRetry?: number;
  retryOf?: string;
}

// A frozen command and Forge correlation can precede a refunded socket
// admission. Only the locked send count proves that the claim is unused.
async function releaseConvertedClaim(
  db: AppDb,
  effect: TaskEffectRow,
  row: GitPushRequestRow,
): Promise<EffectHandlerResult> {
  const boundary = productionTaskEntityMutationBoundary(db);
  return boundary.settle(
    db.transaction(async (tx) => {
      await lockProjectRow(tx, row.projectId, "share");
      return boundary.mutateInTransaction<EffectHandlerResult>(tx, row.taskId, async (ownerTx) => {
        const [current] = await ownerTx
          .select()
          .from(gitPushRequests)
          .where(eq(gitPushRequests.id, row.id))
          .for("update");
        const held = await lockActiveEffectLeaseForCommit(ownerTx, {
          id: effect.id,
          leaseToken: effect.leaseToken ?? "",
        });
        if (held.outcome !== "applied")
          return { value: { outcome: "lost_lease" as const }, sources: [] };
        if (
          current &&
          current.taskId === row.taskId &&
          current.ownerEffectId === effect.id &&
          (await convertedPushOwner(ownerTx, current, true, "unsent"))
        ) {
          if (current.state === "dispatching") {
            await ownerTx
              .update(gitPushRequests)
              .set({
                state: "failed",
                error: GIT_PUSH_OBSOLETE_REASON,
                errorClass: "permanent",
                completedAt: dbNow(),
                deadlineClaimToken: null,
                deadlineClaimUntil: null,
              })
              .where(eq(gitPushRequests.id, current.id));
          }
          await ownerTx.update(tasks).set({ dirty: true }).where(eq(tasks.id, current.taskId));
        }
        return {
          value: { outcome: "compensated" as const, error: GIT_PUSH_IGNORED_REASON },
          sources: [],
        };
      });
    }),
    [row.taskId],
  );
}

/**
 * A busy lock is not a failed push attempt: the effect waits uncharged and runs
 * again. The push row and the pull request journal keep what was already sent.
 * The dispatcher itself defers contention that certifies an unsent call.
 */
async function deferBusyPush(
  run: () => Promise<EffectHandlerResult>,
): Promise<EffectHandlerResult> {
  try {
    return await run();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error instanceof UnsentDispatchContentionError ||
      !isLockContention(error)
    )
      throw error;
    return { outcome: "contention_waiting", site: describeLockContention(error, "git push") };
  }
}

/**
 * The `git_push` effect: drive the row, wait for its outcome, run the
 * follow-ups. An auto push that failed with a transient error is retried by
 * the same effect, see {@link admitAutoPushRetry}.
 */
export function handleGitPushEffect(db: AppDb, effect: TaskEffectRow) {
  return deferBusyPush(() => runGitPush(db, effect));
}

async function runGitPush(db: AppDb, effect: TaskEffectRow): Promise<EffectHandlerResult> {
  const payload = (effect.payload ?? {}) as GitPushEffectPayload;
  const { pushId } = payload;
  if (typeof pushId !== "string") {
    return { outcome: "compensated", error: "git push effect has no push id" };
  }
  let row = await loadGitPushRequest(db, pushId);
  if (row === null && payload.autoRetry !== undefined && payload.retryOf !== undefined) {
    const [task] = await db
      .select({ remote: tasks.remoteId })
      .from(tasks)
      .where(eq(tasks.id, effect.taskId));
    if (task?.remote) {
      const prior = await loadGitPushRequest(db, payload.retryOf);
      if (prior && !pinnedFence(prior))
        return { outcome: "compensated", error: GIT_PUSH_IGNORED_REASON };
    }
    return startAutoPushRetry(db, effect, payload.retryOf, payload.autoRetry);
  }
  if (row?.ownerEffectId !== effect.id) {
    return { outcome: "compensated", error: "git push request is missing" };
  }
  if (
    row.origin === "auto" &&
    !pinnedFence(row) &&
    row.sendAttempts === 0 &&
    (row.state === "dispatching" || row.state === "failed")
  ) {
    const [remote] = await db
      .select({ id: projectGitRemotes.id })
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.projectId, row.projectId))
      .limit(1);
    if (remote) return releaseConvertedClaim(db, effect, row);
  }
  // SSH rows are sent inline with a key that is never stored; the effect only
  // waits for them.
  if (row.state === "dispatching" && row.origin !== "ssh") {
    row = await driveGitPush(db, pushId, {
      credential: { kind: "token" },
      nonWaiting: true,
      leaseToken: effect.leaseToken ?? undefined,
    });
    if (!row) return { outcome: "compensated", error: "git push request is missing" };
  }
  if (isActiveGitPushState(row.state)) {
    const deferred = await deferUntilGitPushSettles(db, effect, pushId);
    if (deferred !== "settled") return { outcome: deferred };
    row = await loadGitPushRequest(db, pushId);
    if (!row) return { outcome: "compensated", error: "git push request is missing" };
  }
  const missing = await reconcileMissingReport(db, effect, row);
  if (missing)
    return missing.outcome === "recovered"
      ? { outcome: "compensated", error: "Superseded by manual landing" }
      : missing;
  const applied = await applyGitPushOutcome(db, row, effect).catch((error: Error) => {
    return pullRequestStageRetry(error, row);
  });
  if (typeof applied !== "string") return applied;
  if (applied === "obsolete") {
    await recordPushFailedEvent(db, row, GIT_PUSH_IGNORED_REASON, false);
    return { outcome: "compensated", error: GIT_PUSH_IGNORED_REASON };
  }
  if (applied === "failed" && row.origin === "auto") {
    return admitAutoPushRetry(db, effect, row, payload.autoRetry ?? 0);
  }
  return { outcome: "succeeded" };
}

function pullRequestStageRetry(error: Error, row: GitPushRequestRow): EffectHandlerResult {
  const connectionReason = publicationConnectionChangedReason(error);
  if (connectionReason !== null) {
    console.warn("[push-pr] connection changed", {
      effectId: row.ownerEffectId,
      reason: connectionReason,
    });
    return { outcome: "retryable", error: connectionReason };
  }
  if (!(error instanceof PullRequestStageError)) throw error;
  return {
    outcome: "retryable",
    error: reportPublicFailure(
      error.cause,
      row.origin === "goal" ? "effect-handler" : "effect-dispatch",
    ),
    external: error.cause instanceof Error ? externalFailureFromError(error.cause) : undefined,
    chatFailure: {
      stage: "push_pr",
      cause: error.publicCause,
      pushId: row.id,
      ...(error.forgeDetail ? { forgeDetail: error.forgeDetail } : {}),
    },
  };
}

export function pushFailureCatalogCopy(row: GitPushRequestRow): string {
  if (row.errorClass === "remote_head_moved") return REMOTE_HEAD_MOVED_REASON;
  if (row.errorClass === "redaction_capacity_exceeded") return RUNTIME_REDACTION_FULL_REASON;
  if (row.failureCause) return publicFailureReason(row.failureCause);
  if (row.error && isTerminalCodeTargetPushFailure(row.error)) {
    const cause = pushStartFailureCause(row.error, false);
    if (cause) return publicFailureReason(cause);
  }
  switch (row.errorClass) {
    case "credential_rejected":
      if (row.sendAttempts === 0) {
        // Unsent refusal copy is generated locally. Match only the known catalog entries.
        for (const cause of unsentCredentialCauses) {
          const text = publicFailureReason(cause);
          if (row.error === text) return text;
        }
      }
      return publicFailureReason("access_missing");
    case "credential_key_retired":
    case "credential_reissue_exhausted":
    case "credential_expired":
      return publicFailureReason("access_missing");
    case "permission_denied":
      return publicFailureReason("permission_denied");
    case "conflict":
      return publicFailureReason("merge_conflict");
    case "transient":
      return publicFailureReason("push_transient_exhausted");
    case "permanent":
    case null: {
      // Only a start that the runtime rejected is stored as this text.
      const runtimeRefused = publicFailureReason("push_runtime_refused");
      return row.error === runtimeRefused ? runtimeRefused : publicFailureReason("push_refused");
    }
  }
}

/** Same-row fence of a handler write: the exact lease this run holds. */
function heldLease(effect: TaskEffectRow) {
  return and(eq(taskEffects.state, "leased"), eq(taskEffects.leaseToken, effect.leaseToken ?? ""));
}

/**
 * Schedule retry `retries + 1` of a failed auto push, or end the effect.
 *
 * The retry waits the network backoff (30s, 2m, 5m) with only the effect
 * payload rewritten to the next derived `pushId`; no request row exists while
 * it waits, so a manual push in the meantime is not blocked. It stands only
 * while `failed` is the task's latest push and its owner is unchanged.
 */
async function admitAutoPushRetry(
  db: AppDb,
  effect: TaskEffectRow,
  failed: GitPushRequestRow,
  retries: number,
  startRefusal?: PublicFailureCause | null,
): Promise<EffectHandlerResult> {
  const next = retries + 1;
  const delayMs = retryDelayMs("network", next);
  const retry =
    next <= AUTO_PUSH_RETRY_LIMIT &&
    delayMs !== null &&
    (startRefusal === "runtime_unavailable" ||
      (startRefusal === undefined &&
        (failed.errorClass === "transient" ||
          (!pinnedFence(failed) && failed.errorClass === "credential_expired"))));
  const result = await db.transaction(async (tx) => {
    await lockProjectRow(tx, failed.projectId, "share");
    const [task] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, failed.taskId))
      .for(TASK_ROW_LOCK);
    // The task lock also serializes a newer manual push with this decision.
    if (!task || !(await isCurrentOwner(tx, failed))) return { outcome: "succeeded" } as const;
    const ref = { id: effect.id, leaseToken: effect.leaseToken ?? "" };
    const lease = await lockActiveEffectLeaseForCommit(tx, ref);
    if (lease.outcome === "lost_lease") return { outcome: "lost_lease" } as const;
    if (retry) {
      const payload: GitPushEffectPayload = {
        ...(lease.effect.payload as GitPushEffectPayload),
        pushId: retryPushId(effect.id, next),
        autoRetry: next,
        retryOf: failed.id,
      };
      const rearmed = await rearmEffect(tx, effect.id, {
        availableAt: dbNowPlus(sql`(${delayMs} * interval '1 millisecond')`),
        predicate: heldLease(effect),
        changes: { payload },
      });
      return { outcome: rearmed.length > 0 ? "retry_scheduled" : "lost_lease" } as const;
    }

    const completed = await completeEffect(tx, ref);
    if (completed.outcome !== "applied") return { outcome: "lost_lease" } as const;
    const reason =
      startRefusal === undefined
        ? failed.error && BENIGN_PUSH_REASONS.has(failed.error)
          ? null
          : pushFailureReason(pushFailureCatalogCopy(failed), failed.error)
        : startRefusal === null
          ? null
          : publicFailureReason(startRefusal);
    const event = reason
      ? await insertChatFailureEvent(tx, {
          taskId: failed.taskId,
          agentId: failed.coordinatorAgentId,
          payload: { type: "SystemPushFailed", reason },
          dedupeKey: `auto-push-failed:${effect.id}`,
          publication: "caller",
        })
      : null;
    return { outcome: "settled", event: event?.inserted ? event.row : null } as const;
  });
  if (result.outcome === "settled" && result.event)
    await publishInsertedTaskEvent(db, result.event);
  return { outcome: result.outcome };
}

/**
 * Run a scheduled auto push retry: insert its request row under the task
 * lock, then hand the dispatching row to the runtime lane. A runtime that is
 * still offline uses up one retry; any other refusal (a newer push, a clean
 * branch, a changed owner) ends the effect.
 */
async function startAutoPushRetry(
  db: AppDb,
  effect: TaskEffectRow,
  retryOf: string,
  retries: number,
): Promise<EffectHandlerResult> {
  const failed = await loadGitPushRequest(db, retryOf);
  if (failed?.ownerEffectId !== effect.id || failed.origin !== "auto") {
    return { outcome: "compensated", error: "auto push retry lost its failed push" };
  }
  const { pushId } = (effect.payload ?? {}) as GitPushEffectPayload;
  if (typeof pushId !== "string") {
    return { outcome: "compensated", error: "git push effect has no push id" };
  }
  let started: StartCoordinatorPushResult;
  try {
    started = await startCoordinatorPush(db, {
      taskId: failed.taskId,
      pushId,
      origin: "auto",
      ownerEffectId: effect.id,
      retryOf: failed,
    });
  } catch (error) {
    if (!(error instanceof RepoNotReadyError)) throw error;
    return admitAutoPushRetry(db, effect, failed, retries, "access_missing");
  }
  if (!started.started) {
    const cause =
      started.reason === RUNTIME_DISCONNECTED_REASON || started.reason === "runtime-unreachable"
        ? "runtime_unavailable"
        : pushStartFailureCause(started.reason, false);
    return admitAutoPushRetry(db, effect, failed, retries, cause);
  }
  // The dispatching row routes the effect to its runtime; drive it there now.
  const outcome = await db.transaction(async (tx) => {
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return "lost_lease" as const;
    const rearmed = await rearmEffect(tx, effect.id, { predicate: heldLease(effect) });
    return rearmed.length > 0 ? ("retry_scheduled" as const) : ("lost_lease" as const);
  });
  return { outcome };
}

export type StartCoordinatorPushResult =
  | { started: true; pushId: string; effectId: string }
  | { started: false; reason: string };

type PushOwner =
  | { origin: "auto" | "manual"; actorUserId?: string | null }
  | { origin: "ssh"; actorUserId?: string | null; sshAdmission?: SshAdmission }
  /** The owner effect already exists; no `git_push` effect is armed. */
  | { origin: "goal"; ownerEffectId: string }
  /**
   * A retry of the failed auto push `retryOf` by its own `git_push` effect.
   * It starts only while `retryOf` is the task's latest push and its owner
   * is unchanged.
   */
  | { origin: "auto"; ownerEffectId: string; retryOf: GitPushRequestRow };

/**
 * Prechecks, then one transaction that inserts the row, arms its `git_push`
 * effect (unless the caller owns it) and claims `tasks.dirty`. The claim is a
 * start-time one: success writes nothing to `dirty`, failure restores it for a
 * current owner.
 *
 * `auto` requires `dirty = true` and returns `not-dirty` otherwise. A refusal
 * is a reason from {@link BENIGN_PUSH_REASONS}, `push-in-progress`,
 * `read-only` for a read-only coordinator, or `superseded` for an auto retry
 * whose failed push is no longer the latest.
 */
export async function startCoordinatorPush(
  db: AppDb,
  input: { taskId: string; pushId?: string } & PushOwner,
): Promise<StartCoordinatorPushResult> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId)).limit(1);
  if (!task) return { started: false, reason: "task-not-found" };
  if (input.origin === "auto" && (await readTaskExecutionPaused(db, { taskId: input.taskId })))
    return { started: false, reason: "task-paused" };
  if (input.origin === "auto" && !task.dirty) return { started: false, reason: "not-dirty" };
  const [project] = await db
    .select(pushProjectSelection)
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  if (!project) return { started: false, reason: "project-not-found" };
  if (!task.remoteId) return { started: false, reason: "project-missing-git-config" };
  const targetRefusal = codeTargetPushAdmissionRefusal(task);
  if (targetRefusal) return { started: false, reason: targetRefusal };
  const coordinator = await getCoordinatorAgentForTask(db, input.taskId);
  if (!coordinator) return { started: false, reason: "no-coordinator" };
  if (executionRepoIsReadOnly(coordinator)) return { started: false, reason: "read-only" };
  // The runtime pushes from the coordinator's worktree (its pre-push hook runs
  // there). Without one no runtime, reconnect or branch can push, so the
  // refusal precedes those prerequisites: a closed task's cleanup removed it
  // for good; an open task's coordinator has not created it yet.
  if (coordinator.worktreePath === "") {
    const [state] = await db
      .select({ phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.taskId))
      .limit(1);
    return {
      started: false,
      reason:
        state?.phase === "closed" ? "coordinator-no-worktree" : "coordinator-worktree-pending",
    };
  }
  if (!task.runtimeId && !coordinator.runtimeId) {
    return { started: false, reason: "coordinator-no-runtime" };
  }
  const resolution = await resolveRepoRuntimeTarget(db, task, coordinator);
  if (resolution.outcome !== "available") {
    return {
      started: false,
      reason: resolution.outcome === "unreachable" ? "runtime-unreachable" : "runtime-disconnected",
    };
  }
  const branchName = coordinator.branchName;
  if (!branchName) return { started: false, reason: "coordinator-no-branch" };

  const pushId = input.pushId ?? ulid();
  const boundary = productionTaskEntityMutationBoundary(db);
  let outcome: InsertAndArmOutcome;
  try {
    outcome = await boundary.settle(
      db.transaction(async (tx) => {
        // The owner checks read the project; take it before the task lock.
        await lockProjectRow(tx, task.projectId, "share");
        return boundary.mutateInTransaction<InsertAndArmOutcome>(
          tx,
          input.taskId,
          async (ownerTx) => {
            const value = await insertAndArm(ownerTx, {
              pushId,
              owner: input,
              task,
              project,
              coordinator: { id: coordinator.id, branchName },
              sshExecution:
                input.origin === "ssh" ? sshExecutionFor(task, coordinator)?.execution : undefined,
              runtimeId: resolution.target.runtimeId,
            });
            if (typeof value === "string") return { value, sources: [] };
            if ((input.origin === "manual" || input.origin === "ssh") && input.actorUserId)
              await recordHumanTaskAction(ownerTx, {
                taskId: input.taskId,
                userId: input.actorUserId,
              });
            await ownerTx.update(tasks).set({ dirty: false }).where(eq(tasks.id, input.taskId));
            // A `git_push` effect feeds no entity field or slice.
            return { value, sources: [] };
          },
        );
      }),
      [input.taskId],
    );
  } catch (error) {
    if (error instanceof GitPushAdmissionRollback) {
      return { started: false, reason: error.message };
    }
    throw error;
  }
  if (typeof outcome === "string") return { started: false, reason: outcome };
  return { started: true, pushId, effectId: outcome.effectId };
}

type InsertAndArmOutcome =
  | { effectId: string }
  | "not-dirty"
  | "task-paused"
  | "push-in-progress"
  | "superseded";

async function insertAndArm(
  tx: Tx,
  input: {
    pushId: string;
    owner: PushOwner;
    task: TaskRow;
    project: ProjectRow;
    coordinator: { id: number; branchName: string };
    runtimeId: string;
    sshExecution?: SshPushExecution;
  },
): Promise<InsertAndArmOutcome> {
  const [locked] = await tx
    .select({ dirty: tasks.dirty })
    .from(tasks)
    .where(eq(tasks.id, input.task.id))
    .for(TASK_ROW_LOCK)
    .limit(1);
  if (
    input.owner.origin === "auto" &&
    (await readTaskExecutionPaused(tx, { taskId: input.task.id, agentId: input.coordinator.id }))
  )
    return "task-paused";
  if (input.owner.origin === "auto" && !locked?.dirty) return "not-dirty";
  if ("retryOf" in input.owner && !(await isCurrentOwner(tx, input.owner.retryOf))) {
    return "superseded";
  }
  let effectId: string;
  if ("ownerEffectId" in input.owner) {
    effectId = input.owner.ownerEffectId;
  } else {
    const [origin] = await tx
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, input.task.id))
      .limit(1);
    if (!origin) throw new Error(`Task ${input.task.id} has no lifecycle projection`);
    if (input.owner.origin === "ssh") {
      if (!input.sshExecution)
        throw new GitPushAdmissionRollback("code_target_repository_mismatch");
    }
    const intents = preallocateEffectIntents([
      {
        kind: "git_push",
        target: input.pushId,
        payload: {
          pushId: input.pushId,
          ...(input.sshExecution ? { sshExecution: input.sshExecution } : {}),
        },
      },
    ]);
    const allocated = intents[0]?.id;
    if (!allocated) throw new Error("git push effect was not allocated");
    effectId = allocated;
    // The row references the effect, so the effect goes in first; a
    // conflicting push rolls both back.
    await armOriginKeyEffects(
      tx,
      {
        taskId: input.task.id,
        originKey: stableTaskEffectOriginKey("git_push", input.pushId),
        originCycle: origin.cycle,
      },
      intents,
    );
  }
  const inserted = await insertGitPushRequest(tx, {
    pushId: input.pushId,
    origin: input.owner.origin,
    actorUserId: "actorUserId" in input.owner ? input.owner.actorUserId : null,
    taskId: input.task.id,
    project: input.project,
    coordinator: input.coordinator,
    runtimeId: input.runtimeId,
    ownerEffectId: effectId,
    sshAdmission: input.owner.origin === "ssh" ? input.owner.sshAdmission : undefined,
  });
  if (inserted !== "inserted")
    throw new GitPushAdmissionRollback(inserted === "exists" ? "push-in-progress" : inserted);
  return { effectId };
}

/** Rolls back effect arming when push admission refuses the request. */
class GitPushAdmissionRollback extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "GitPushAdmissionRollback";
  }
}

/** Record unavailable owner work as a no-progress retry. */
async function deferOwnerEffect(
  db: AppDb,
  effect: TaskEffectRow,
  reason: string,
): Promise<"retry_scheduled" | "lost_lease"> {
  return db.transaction(async (tx) => {
    const lease = await lockActiveEffectLeaseForCommit(tx, {
      id: effect.id,
      leaseToken: effect.leaseToken ?? "",
    });
    if (lease.outcome === "lost_lease") return "lost_lease" as const;
    const deferred = await deferEffectWithoutAttempt(tx, {
      effect: lease.effect,
      leaseToken: effect.leaseToken ?? "",
      reason,
    });
    return deferred.outcome === "applied" ? ("retry_scheduled" as const) : ("lost_lease" as const);
  });
}

/** Read again the recorded signing rules of a goal's base and head branches. */
async function readGoalSigningRules(
  db: AppDb,
  goalTaskId: string,
  row: GitPushRequestRow | null,
): Promise<RecordedSigningRules> {
  const [task] = await db
    .select({
      accountId: projects.accountId,
      projectId: tasks.projectId,
      remoteId: tasks.remoteId,
      baseBranch: tasks.baseBranch,
      deliveryCode: tasks.deliveryCode,
      codeTarget: tasks.codeTarget,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, goalTaskId))
    .limit(1);
  // Once the push landed, only opening a pull request is left to refuse.
  if (
    !task?.remoteId ||
    (row?.state === "succeeded" && (task.deliveryCode !== "required" || task.codeTarget))
  )
    return { outcome: "clear" };
  const head = row?.branch ?? (await getCoordinatorAgentForTask(db, goalTaskId))?.branchName;
  const base = row?.defaultBranch ?? task.baseBranch;
  return recheckRecordedSigningRules(
    withLimitedLockWaits(db),
    { accountId: task.accountId, projectId: task.projectId, remoteId: task.remoteId },
    [base, head].flatMap((branch) => branch ?? []),
  );
}

/** End the goal's publication over the rule, or wait for a runtime to read it. */
async function refuseGoalSigning(
  db: AppDb,
  effect: TaskEffectRow,
  rules: Exclude<RecordedSigningRules, { outcome: "clear" }>,
  unsent: GitPushRequestRow | null,
): Promise<EffectHandlerResult> {
  if (rules.outcome === "no_runtime")
    return { outcome: await deferOwnerEffect(db, effect, RUNTIME_DISCONNECTED_REASON) };
  const error = signedCommitsBaseMessage(rules.branch);
  if (unsent) {
    // Transient, so a restarted owner sends the next push.
    const { settled } = await settleGitPush(db, {
      pushId: unsent.id,
      unsent: { ownerEffectId: unsent.ownerEffectId, cause: "signed_commits_required" },
      outcome: { state: "failed", error, errorClass: "transient" },
    });
    if (!settled) return { outcome: await deferOwnerEffect(db, effect, "push-in-progress") };
  }
  return {
    outcome: "compensated",
    error,
    chatFailure: {
      stage: "goal_push_start",
      pushId: unsent?.id ?? null,
      cause: "signed_commits_required",
      baseBranch: rules.branch,
    },
  };
}

/**
 * The push step of `goal_reached_publish`. Push `n` of the effect has id
 * `goal-push:<effectId>:<n>`, where `n` counts failed chains, so a failure
 * is retried with a fresh push and an uncertain start re-sends the same one.
 * Redaction registry admission refusal terminates the owner.
 */
export function runGoalPush(db: AppDb, effect: TaskEffectRow, goalTaskId: string) {
  return deferBusyPush(() => driveGoalPush(db, effect, goalTaskId));
}

async function driveGoalPush(
  db: AppDb,
  effect: TaskEffectRow,
  goalTaskId: string,
): Promise<EffectHandlerResult> {
  const [exhausted] = await db
    .select()
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.ownerEffectId, effect.id),
        eq(gitPushRequests.state, "failed"),
        sql`(${gitPushRequests.errorClass} IN ('credential_reissue_exhausted', 'remote_head_moved')
          OR (${gitPushRequests.errorClass} = 'credential_rejected' AND ${gitPushRequests.sendAttempts} = 0))`,
      ),
    )
    .limit(1);
  if (exhausted) {
    await applyGitPushOutcome(db, exhausted);
    return {
      outcome: "compensated",
      error: pushFailureInternalReason(
        exhausted.error ?? "push credential replacement failed",
        exhausted.errorClass,
      ),
    };
  }
  const [failed] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(gitPushRequests)
    .where(
      and(
        eq(gitPushRequests.ownerEffectId, effect.id),
        eq(gitPushRequests.state, "failed"),
        sql`NOT (coalesce(${gitPushRequests.credentialFence} ? 'checkout',false) AND ${gitPushRequests.failureCause} IS NOT DISTINCT FROM 'runtime_no_report')`,
        sql`NOT EXISTS (SELECT 1 FROM git_push_requests child WHERE child.credential_reissue_of = ${gitPushRequests.id})`,
      ),
    );
  const failedCount = failed?.count ?? 0;
  // Push n-1 may have failed after its start ACK, while this effect waited.
  // Its chat row comes first (deduped, so a repeat writes nothing), then push n.
  if (failedCount > 0) {
    const previous = await loadGitPushRequest(
      db,
      derivedWireCommandId(`goal-push:${effect.id}:${String(failedCount - 1)}`),
    );
    if (previous?.state === "failed") {
      await applyGitPushOutcome(db, previous);
      if (
        (pinnedFence(previous) && previous.errorClass !== "transient") ||
        previous.errorClass === "remote_head_moved" ||
        isTerminalCodeTargetPushFailure(previous.error ?? "")
      )
        return {
          outcome: "compensated",
          error: pushFailureInternalReason(previous.error ?? "push failed", previous.errorClass),
        };
      if (previous.errorClass === "redaction_capacity_exceeded") {
        return { outcome: "compensated", error: "runtime redaction registry is full" };
      }
    }
  }
  const pushId = await loadCurrentPushId(db, effect.id, "goal_reached_publish");
  let row = await loadGitPushRequest(db, pushId);
  const unsent = !row || (row.state === "dispatching" && row.sendAttempts === 0);
  if (unsent) {
    const rules = await readGoalSigningRules(db, goalTaskId, row);
    if (rules.outcome !== "clear") return refuseGoalSigning(db, effect, rules, row);
  }
  if (!row) {
    let started: StartCoordinatorPushResult;
    try {
      started = await startCoordinatorPush(db, {
        taskId: goalTaskId,
        pushId,
        origin: "goal",
        ownerEffectId: effect.id,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (
        error instanceof UnsentDispatchContentionError ||
        error instanceof ExternalAdmissionSupersededError ||
        error instanceof EffectLeaseLostError ||
        isLockContention(error)
      )
        throw error;
      return {
        outcome: "retryable",
        error: reportPublicFailure(error, "effect-handler"),
        chatFailure: {
          stage: "goal_push_start",
          pushId: null,
          cause:
            error instanceof RepoNotReadyError
              ? "access_missing"
              : isRuntimeAbsentError(error)
                ? "runtime_unavailable"
                : "unknown",
        },
      };
    }
    if (!started.started) {
      if (started.reason === "push-in-progress") {
        return { outcome: await deferOwnerEffect(db, effect, started.reason) };
      }
      const terminal = isTerminalCodeTargetPushFailure(started.reason);
      const startCause = pushStartFailureCause(started.reason, true);
      return {
        outcome: terminal ? "compensated" : "retryable",
        error: started.reason,
        chatFailure: {
          stage: "goal_push_start",
          pushId: null,
          cause: startCause ?? "unknown",
        },
      };
    }
    row = await loadGitPushRequest(db, pushId);
    if (!row) return { outcome: "retryable", error: "goal push row vanished" };
  }
  if (row.state === "dispatching") {
    row = await driveGitPush(db, pushId, {
      credential: { kind: "token" },
      nonWaiting: true,
      leaseToken: effect.leaseToken ?? undefined,
    });
    if (!row) return { outcome: "retryable", error: "goal push row vanished" };
  }
  if (isActiveGitPushState(row.state)) {
    const deferred = await deferUntilGitPushSettles(db, effect, pushId);
    if (deferred !== "settled") return { outcome: deferred };
    row = await loadGitPushRequest(db, pushId);
    if (!row) return { outcome: "retryable", error: "goal push row vanished" };
  }
  const missing = await reconcileMissingReport(db, effect, row);
  if (missing)
    return missing.outcome === "recovered"
      ? { outcome: "compensated", error: "Superseded by manual landing" }
      : missing;
  // An attempt that sent nothing reads the rules before the pull request; a
  // refusal still records the landed push.
  const rules =
    !unsent && row.state === "succeeded"
      ? await readGoalSigningRules(db, goalTaskId, row)
      : ({ outcome: "clear" } as const);
  const applied = await applyGitPushOutcome(
    db,
    row,
    rules.outcome === "clear" ? effect : undefined,
  ).catch((error: Error) => {
    return pullRequestStageRetry(error, row);
  });
  if (typeof applied !== "string") return applied;
  if (applied === "obsolete") {
    await recordPushFailedEvent(db, row, GIT_PUSH_IGNORED_REASON, false);
    return { outcome: "compensated", error: GIT_PUSH_IGNORED_REASON };
  }
  if (rules.outcome !== "clear") return refuseGoalSigning(db, effect, rules, null);
  if (row.state === "succeeded") return { outcome: "succeeded" };
  if (pinnedFence(row) && row.errorClass !== "transient")
    return { outcome: "compensated", error: row.error ?? "push refused" };
  if (row.errorClass === "remote_head_moved" || isTerminalCodeTargetPushFailure(row.error ?? ""))
    return {
      outcome: "compensated",
      error: pushFailureInternalReason(row.error ?? "push failed", row.errorClass),
    };
  if (row.errorClass === "redaction_capacity_exceeded") {
    return { outcome: "compensated", error: "runtime redaction registry is full" };
  }
  if (
    row.errorClass === "credential_reissue_exhausted" ||
    (row.errorClass === "credential_rejected" && row.sendAttempts === 0)
  ) {
    return { outcome: "compensated", error: row.error ?? "push credential replacement failed" };
  }
  // Other failures are retried by the next run with push n+1.
  return { outcome: "retryable", error: row.error ?? "push failed" };
}

/** `PrePushHookStarted` for a known row: one chat line per push. */
export async function recordPrePushHookStarted(
  tx: AppDbOrTx,
  input: { runtimeId: string; pushId: string; branch: string; timeoutSecs: number },
) {
  const row = await loadGitPushRequest(tx, input.pushId);
  if (row?.runtimeId !== input.runtimeId || row.branch !== input.branch) return null;
  const event = await insertTaskEventRowIfAbsent(tx, {
    taskId: row.taskId,
    agentId: row.coordinatorAgentId,
    eventType: "PrePushHookStarted",
    source: "system",
    payload: {
      type: "PrePushHookStarted",
      branch: input.branch,
      timeoutSeconds: input.timeoutSecs,
    },
    dedupeKey: `pre-push-hook:${input.pushId}`,
  });
  return event.inserted ? event.row : null;
}

/** Manual and SSH rows retain the authenticated initiator, including a null legacy actor. */
export function gitPushActor(
  row: Pick<GitPushRequestRow, "origin" | "actorUserId">,
  task: Pick<TaskRow, "createdBy">,
): GitActor {
  return row.origin === "manual" || row.origin === "ssh"
    ? row.actorUserId
      ? { userId: row.actorUserId }
      : null
    : { userId: task.createdBy };
}

/** Runs in the signal receipt transaction; repeated renewal ids reuse the stored reply. */
export async function prepareGitPushCredentialRenewal(
  tx: AppDbOrTx,
  input: { runtimeId: string; pushId: string; renewalId: string },
): Promise<boolean> {
  const [row] = await tx
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, input.pushId))
    .for("update")
    .limit(1);
  if (
    !row ||
    row.runtimeId !== input.runtimeId ||
    !renewablePush(row) ||
    (!pinnedFence(row) && !(await renewalOwnerMatches(tx, row)))
  )
    return false;
  if (row.renewalRequestId !== null) return row.renewalRequestId === input.renewalId;
  await tx
    .update(gitPushRequests)
    .set({ renewalRequestId: input.renewalId })
    .where(eq(gitPushRequests.id, row.id));
  return true;
}

/** Resolve outside receipt transactions, then retain the first fenced reply for every replay. */
async function renewPinnedWriter(db: AppDb, row: GitPushRequestRow, anchor: RemoteAnchor) {
  const cmd = row.command;
  if (!cmd?.gitToken || !cmd.authScheme || !row.credentialPrincipal || !row.credentialIdentity)
    return null;
  const { nowMs } = await currentRemoteSelection(db, anchor, { branchIndependent: true });
  const credential: ResolvedGitCredential = {
    envelope: cmd.gitToken,
    authScheme: cmd.authScheme,
    expiresAt: row.credentialExpiresAt,
    principal: row.credentialPrincipal,
    userFence: row.credentialUserFence,
    authority: null,
    coverageFence: null,
  };
  if (credential.principal !== "github_app") {
    if (credential.expiresAt && credential.expiresAt.getTime() <= nowMs) return null;
    return credential;
  }
  const renewed = await renewRemoteCredential(db, { anchor, operation: "push", credential });
  if (!isDeepStrictEqual(resolvedCredentialIdentity(renewed.credential), row.credentialIdentity))
    return null;
  return renewed.credential;
}

async function resolveGitPushRenewal(
  db: AppDb,
  input: { runtimeId: string; pushId: string; renewalId: string },
): Promise<GitPushRequestRow | null> {
  const [row] = await db
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, input.pushId))
    .limit(1);
  if (
    !row ||
    row.runtimeId !== input.runtimeId ||
    row.renewalRequestId !== input.renewalId ||
    !renewablePush(row)
  )
    return null;
  if (row.linkChangePending || row.renewalCommand) return row;
  if (!(await gitPushOwnerMatches(db, row, false))) return null;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const [project] = await db
    .select(pushProjectSelection)
    .from(projects)
    .where(eq(projects.id, row.projectId))
    .limit(1);
  if (!task || !project) return null;
  const coordinator = await getCoordinatorAgentForTask(db, row.taskId);
  if (!coordinator) return null;
  const automationOnly = await automationOnlyPush(db, row);
  const linkedGitLab = isLinkedGitLabPush(row);
  if (linkedGitLab && (automationOnly || !row.credentialUserFence || !row.credentialPrincipal))
    return null;
  const anchor = pushAnchor(row, task);
  if (!anchor) return null;
  const credential = await renewPinnedWriter(db, row, anchor);
  if (!credential) return null;
  if (
    linkedGitLab &&
    (credential.authScheme !== "gitlab_oauth" ||
      credential.principal !== row.credentialPrincipal ||
      !credential.userFence ||
      credential.userFence.linkId !== row.credentialUserFence?.linkId)
  )
    return null;
  const binding = await prepareTokenPushBinding(db, row, project, coordinator, credential, anchor);
  if (
    linkedGitLab &&
    (!row.command?.probeAuthority ||
      !isDeepStrictEqual(row.command.probeAuthority, binding.probeAuthority ?? null))
  )
    return null;
  const reply: NonNullable<GitPushRequestRow["renewalCommand"]> = {
    commandId: derivedWireCommandId(`git-push-renewal:${row.id}:${input.renewalId}`),
    body: {
      type: "RenewGitPushCredential",
      pinned: true,
      pushId: row.id,
      renewalId: input.renewalId,
      repoUrl: binding.repoUrl,
      verifiedOwner: binding.verifiedOwner,
      probeCredential: binding.probeCredential,
      gitToken: credential.envelope,
      authScheme: credential.authScheme,
      credentialExpiresAt: credential.expiresAt?.toISOString() ?? null,
    },
    ...(binding.probeAuthority ? { probeAuthority: binding.probeAuthority } : {}),
  };
  return db
    .transaction(async (tx) => {
      await lockProjectCoverage(tx, anchor.accountId, [row.projectId], { nonWaiting: true });
      await lockWriterChoice(tx, row, anchor);
      await lockProjectRow(tx, row.projectId, "share", { nonWaiting: true });
      await finishRemoteFence(tx, anchor, undefined, "read", { branchIndependent: true });
      await assertUserCredentialFence(tx, credential.principal, credential.userFence);
      const [locked] = await tx
        .select()
        .from(gitPushRequests)
        .where(eq(gitPushRequests.id, row.id))
        .for("update")
        .limit(1);
      if (
        !locked ||
        locked.runtimeId !== input.runtimeId ||
        locked.renewalRequestId !== input.renewalId ||
        !renewablePush(locked) ||
        !(await renewalOwnerMatches(tx, locked))
      )
        return null;
      if (locked.renewalCommand) return locked;
      await assertPushEnvelopes(tx, locked, reply.body, reply.probeAuthority);
      const [stored] = await tx
        .update(gitPushRequests)
        .set({
          renewalCommand: reply,
          renewalCredentialFence: credential.coverageFence,
          renewalCredentialPrincipal: credential.principal,
          renewalCredentialUserFence: credential.userFence ?? null,
          renewalCredentialIdentity: row.credentialIdentity,
          credentialExpiresAt: credential.expiresAt,
        })
        .where(eq(gitPushRequests.id, row.id))
        .returning();
      return stored ?? null;
    })
    .catch(async (error: Error) => {
      if (!(error instanceof UserCredentialChangedError)) throw error;
      await settleGitPush(db, {
        pushId: row.id,
        unfrozen: "renewal",
        outcome: {
          state: "failed",
          error: error.message,
          errorClass: "user_link_changed",
        },
      });
      return null;
    });
}

function renewablePush(row: GitPushRequestRow): boolean {
  return (
    row.origin !== "ssh" &&
    row.command !== null &&
    !legacyPushCommand(row) &&
    (row.state === "running" ||
      row.state === "awaiting_result" ||
      (row.state === "dispatching" && row.sendAttempts > 0))
  );
}

const sshPermissionRequestSchema = z.strictObject({
  runtimeId: z.string(),
  connectionId: z.string(),
  activeConnectionSeq: z.number().int(),
  pushId: z.string(),
  permissionId: z.uuid(),
});
type SshPermissionRequest = z.infer<typeof sshPermissionRequestSchema>;

function sshPermissionPending(row: GitPushRequestRow, input: SshPermissionRequest) {
  return (
    row.origin === "ssh" &&
    row.runtimeId === input.runtimeId &&
    row.sendAttempts === 1 &&
    row.dispatchInstanceId !== null &&
    isActiveGitPushState(row.state)
  );
}

/** Runs after the authenticated signal receipt commits. No positive reply can be cached or replayed. */
export async function sendGitPushSshPermission(
  db: AppDb,
  input: SshPermissionRequest,
): Promise<void> {
  const row = await loadGitPushRequest(db, input.pushId);
  if (!row || !sshPermissionPending(row, input)) return;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, row.taskId);
  if (!task || !coordinator || task.projectId !== row.projectId) return;
  const resolution = await resolveRepoRuntimeTarget(db, task, coordinator);
  if (resolution.outcome !== "available") return;
  const { target } = resolution;
  if (
    target.runtimeId !== input.runtimeId ||
    target.authority.connectionId !== input.connectionId ||
    target.authority.activeConnectionSeq !== input.activeConnectionSeq
  )
    return;
  const allowed = await checkoutOwnerMatches(db, row, false);
  await sendRepoRuntimeCommand(
    db,
    target,
    {
      type: "SetGitPushSshPermission",
      pushId: row.id,
      permissionId: input.permissionId,
      allowed,
    },
    {
      commandId: derivedWireCommandId(`git-push-ssh-permission:${row.id}:${input.permissionId}`),
      nonWaiting: true,
      lockOwners: sshPermissionOwnerPolicy.bind({
        request: input,
        taskId: row.taskId,
        projectId: row.projectId,
        allowed,
      }),
    },
  );
}

const sshPermissionOwnerPolicy = defineDispatchOwnerPolicy(
  "git-push-ssh-permission-v1",
  z.strictObject({
    request: sshPermissionRequestSchema,
    taskId: z.string(),
    projectId: z.string(),
    allowed: z.boolean(),
  }),
  async (tx, { request, taskId, projectId, allowed }) => {
    const [row] = await tx
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, request.pushId))
      .for("share", { noWait: true })
      .limit(1);
    if (
      !row ||
      row.taskId !== taskId ||
      row.projectId !== projectId ||
      !sshPermissionPending(row, request)
    )
      throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
    if (allowed) await lockPushBranch(tx, row);
    const [runtime] = await tx
      .select({
        id: runtimes.id,
        instanceId: runtimes.activeInstanceId,
        connectionId: runtimes.activeConnectionId,
        connectionSeq: runtimes.activeConnectionSeq,
      })
      .from(runtimes)
      .where(eq(runtimes.id, request.runtimeId))
      .limit(1);
    if (
      !runtime ||
      runtime.instanceId !== row.dispatchInstanceId ||
      runtime.connectionId !== request.connectionId ||
      runtime.connectionSeq !== request.activeConnectionSeq ||
      (allowed && !(await checkoutOwnerMatches(tx, row, true, { nonWaiting: true })))
    )
      throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
    const [fresh] = await tx
      .select({ id: gitPushRequests.id })
      .from(gitPushRequests)
      .where(
        and(eq(gitPushRequests.id, row.id), sql`${gitPushRequests.deadlineAt} > clock_timestamp()`),
      );
    if (!fresh) throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
  },
);

/** Refusal ends the runtime waiter. Its ACK leaves the job owned until GitPushFinished. */
async function sendGitPushRenewalRefusal(
  db: AppDb,
  input: { runtimeId: string; pushId: string; renewalId: string },
  blocked = false,
): Promise<void> {
  const [row] = await db
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, input.pushId))
    .limit(1);
  if (
    !row ||
    !(row.linkChangePending || (blocked && row.renewalDeliveredAt === null)) ||
    !renewablePush(row) ||
    row.runtimeId !== input.runtimeId ||
    row.renewalRequestId !== input.renewalId
  )
    return;
  const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, row.taskId);
  if (!task || !coordinator) return;
  const target = await resolveRepoRuntimeTarget(db, task, coordinator);
  if (target.outcome !== "available" || target.target.runtimeId !== input.runtimeId) return;
  await sendRepoRuntimeCommand(
    db,
    target.target,
    {
      type: "RefuseGitPushCredentialRenewal",
      pushId: row.id,
      renewalId: input.renewalId,
      repoUrl: row.command?.repoUrl ?? effectiveGitRepoUrl(row.repoUrl),
    },
    {
      commandId: derivedWireCommandId(`git-push-renewal-refusal:${row.id}:${input.renewalId}`),
      lockOwners: gitPushRenewalOwnerPolicy.bind({ ...input, refusal: true }),
    },
  );
}

/** Resolve the live socket after receipt commit and lock the push owner through send. */
export async function sendGitPushCredentialRenewal(
  db: AppDb,
  input: { runtimeId: string; pushId: string; renewalId: string },
): Promise<void> {
  const row = await resolveGitPushRenewal(db, input).catch(async (error: Error) => {
    if (
      error instanceof CoverageChangedError ||
      error instanceof GitPushFenceError ||
      error instanceof GithubAppTokenRefusedError
    )
      return null;
    if (error.name !== "CredentialKeyRetiredError") throw error;
    await settleGitPush(db, {
      pushId: input.pushId,
      unfrozen: "renewal",
      outcome: { state: "failed", error: error.message, errorClass: "credential_key_retired" },
    });
    return null;
  });
  if (!row?.renewalCommand || row.linkChangePending) {
    await sendGitPushRenewalRefusal(db, input, true);
    return;
  }
  if (await recordedCauseBlocked(db, row, row.renewalCredentialIdentity)) {
    await sendGitPushRenewalRefusal(db, input, true);
    return;
  }
  const [task] = await db.select().from(tasks).where(eq(tasks.id, row.taskId)).limit(1);
  const coordinator = await getCoordinatorAgentForTask(db, row.taskId);
  if (!task || !coordinator) return;
  const target = await resolveRepoRuntimeTarget(db, task, coordinator);
  if (target.outcome !== "available" || target.target.runtimeId !== row.runtimeId) return;
  const delivered = await sendRepoRuntimeCommand(db, target.target, row.renewalCommand.body, {
    commandId: row.renewalCommand.commandId,
    pushAnchor: pushAnchor(row, task) ?? undefined,
    coverageFence: pinnedFence(row)
      ? null
      : (probeCoverage(row.renewalCommand.probeAuthority) ?? row.renewalCredentialFence),
    userCredential: {
      principal: row.renewalCredentialPrincipal ?? row.credentialPrincipal,
      fence: row.renewalCredentialUserFence,
    },
    lockOwners: gitPushRenewalOwnerPolicy.bind({ ...input, refusal: false }),
  }).then(
    () => true,
    async (error: Error) => {
      if (
        (pinnedFence(row) || isLinkedGitLabPush(row)) &&
        (error instanceof GitPushFenceError ||
          error instanceof CoverageChangedError ||
          error instanceof PushCredentialMismatchError)
      ) {
        await sendGitPushRenewalRefusal(db, input, true);
        return false;
      }
      if (!(error instanceof UserCredentialChangedError)) throw error;
      await settleGitPush(db, {
        pushId: row.id,
        outcome: {
          state: "failed",
          error: error.message,
          errorClass: "user_link_changed",
        },
      });
      await sendGitPushRenewalRefusal(db, input);
      return false;
    },
  );
  if (!delivered) return;
  // An accepted ACK proves the waiting push received this credential.
  await db
    .update(gitPushRequests)
    .set({ renewalDeliveredAt: sql`statement_timestamp()` })
    .where(
      and(
        eq(gitPushRequests.id, row.id),
        eq(gitPushRequests.renewalRequestId, input.renewalId),
        sql`${gitPushRequests.renewalCommand} IS NOT NULL`,
        sql`${gitPushRequests.renewalDeliveredAt} IS NULL`,
      ),
    );
}

/** Read-only: whether a recorded credential's own cause blocks this push's Result owner. */
async function recordedCauseBlocked(
  db: AppDbOrTx,
  row: GitPushRequestRow,
  identity: CredentialIdentity | null,
): Promise<boolean> {
  if (!row.ownerEffectId || !identity) return false;
  const [gate] = await db
    .execute<{ blocked: boolean }>(
      sql`SELECT ${externalEffectRecordedBlockedSql(sql`${row.ownerEffectId}`, "push", identity.key, pinnedFence(row) ? row : undefined)} AS blocked`,
    )
    .then((result) => result.rows);
  return gate?.blocked === true;
}

async function renewalOwnerMatches(tx: AppDbOrTx, row: GitPushRequestRow): Promise<boolean> {
  if (!(await gitPushOwnerMatches(tx, row, true))) return false;
  if (row.origin === "publication" && pinnedFence(row)) return true;
  const [coordinator] = await tx
    .select({ runtimeId: agents.runtimeId })
    .from(agents)
    .where(eq(agents.id, row.coordinatorAgentId))
    .for("share")
    .limit(1);
  return coordinator?.runtimeId === row.runtimeId;
}

registerRuntimePolicyError("GitPushFenceError", GitPushFenceError.prototype);
const pushStartOwnerSchema = z.object({
  id: z.string(),
  origin: z.enum(["auto", "manual", "ssh", "goal", "publication"]),
  runtimeId: z.string(),
  projectId: z.string(),
  taskId: z.string(),
  ownerEffectId: z.string().nullable(),
  coordinatorAgentId: z.number().int(),
  branch: z.string(),
  repoUrl: z.string(),
  gitProvider: z.enum(["github", "gitlab"]),
  forgeRepoId: z.string().nullable(),
  defaultBranch: z.string(),
  codeTargetEpoch: z.number().int().nullable(),
});

async function assertPinnedSendOwner(
  tx: AppDbOrTx,
  row: GitPushRequestRow,
  purpose: "start" | "renewal",
) {
  if (!pinnedFence(row)) return;
  if (
    "$client" in tx ||
    !(await replacementOwnerMatches(tx, row, true, purpose === "start" ? "start" : "dispatch"))
  )
    throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId));
  const anchor = task && pushAnchor(row, task);
  if (!anchor || row.linkChangePending || !row.command?.pinned) throw new CoverageChangedError();
  if (row.expectedRemoteHeadSha?.toLowerCase() !== task.codeTargetRemoteHeadSha?.toLowerCase())
    throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
  await lockWriterChoice(tx, row, anchor);
  const { nowMs } = await currentRemoteSelection(tx, anchor, { branchIndependent: true });
  if (row.credentialExpiresAt && row.credentialExpiresAt.getTime() <= nowMs)
    throw new CoverageChangedError();
  if (await recordedCauseBlocked(tx, row, row.credentialIdentity)) throw new CoverageChangedError();
}

/**
 * The branch lock of the pull request fence, taken by every send of a push, so
 * tasks attached to one repository never write the same branch side by side.
 */
async function lockPushBranch(
  tx: AppDbOrTx,
  row: Pick<GitPushRequestRow, "gitProvider" | "repoUrl" | "forgeRepoId" | "branch">,
) {
  const { gitProvider: provider, forgeRepoId, branch } = row;
  if (!forgeRepoId) return;
  const repoUrl = effectiveGitRepoUrl(row.repoUrl);
  await lockPinnedBranch(tx, { provider, repoUrl, forgeRepoId }, branch, { nonWaiting: true });
}

async function lockGitPushStartOwner(
  tx: AppDbOrTx,
  expected: z.infer<typeof pushStartOwnerSchema>,
  sendAttempts: number,
  sshExecution: SshPushExecution | null,
  leaseToken?: string,
) {
  const nonWaiting = expected.origin === "ssh" ? true : undefined;
  await lockPushBranch(tx, expected);
  const [locked] = await tx
    .select()
    .from(gitPushRequests)
    .where(eq(gitPushRequests.id, expected.id))
    .for("update", nonWaiting ? { noWait: true } : undefined)
    .limit(1);
  if (
    locked?.state !== "dispatching" ||
    locked.sendAttempts < sendAttempts ||
    locked.origin !== expected.origin ||
    locked.runtimeId !== expected.runtimeId ||
    locked.projectId !== expected.projectId ||
    locked.taskId !== expected.taskId ||
    locked.ownerEffectId !== expected.ownerEffectId ||
    locked.coordinatorAgentId !== expected.coordinatorAgentId ||
    locked.branch !== expected.branch ||
    locked.repoUrl !== expected.repoUrl ||
    locked.gitProvider !== expected.gitProvider ||
    locked.forgeRepoId !== expected.forgeRepoId ||
    locked.defaultBranch !== expected.defaultBranch ||
    locked.codeTargetEpoch !== expected.codeTargetEpoch
  )
    throw new GitPushFenceError("push is no longer dispatching");
  if (
    !(await gitPushOwnerMatches(tx, locked, true, {
      sentExecution: sshExecution ?? undefined,
      nonWaiting,
      requireAvailableCheckout: true,
      startAdmission: true,
    }))
  )
    throw new GitPushFenceError(GIT_PUSH_OBSOLETE_REASON);
  try {
    await assertPinnedSendOwner(tx, locked, "start");
  } catch (error) {
    // PASS and the old deadline claim can both win the task lock before the
    // caller refunds this count. Fence that claim while non-send is certain.
    if (
      error instanceof PublicationValidationPending &&
      error.roundId &&
      !("$client" in tx) &&
      locked.origin === "publication" &&
      sendAttempts === 1 &&
      locked.sendAttempts === 1 &&
      locked.command?.pinned &&
      !locked.linkChangePending &&
      (await latestRequest(tx, locked)) &&
      (await replacementOwnerMatches(tx, locked, true, "validationHold"))
    ) {
      const [renewed] = await tx
        .update(gitPushRequests)
        .set(renewedWindow(locked))
        .where(and(eq(gitPushRequests.id, locked.id), liveAtValidationAdmission(error.roundId)))
        .returning({ id: gitPushRequests.id });
      if (renewed) throw new UnsentPushReservationRenewed(error);
    }
    throw error;
  }
  if (
    !("$client" in tx) &&
    pinnedFence(locked) &&
    leaseToken &&
    locked.ownerEffectId &&
    (
      await lockEffectLeaseForSend(
        tx,
        { id: locked.ownerEffectId, leaseToken },
        {
          ackTimeoutMs: GIT_PUSH_START_ACK_TIMEOUT_MS,
        },
      )
    ).outcome === "lost_lease"
  )
    throw new GitPushFenceError("Push lease lost");
  if (locked.origin === "ssh") {
    if (!sshExecution || sendAttempts !== 1 || locked.sendAttempts !== sendAttempts)
      throw new GitPushFenceError("SSH push witness changed");
  } else {
    if (!locked.command || legacyPushCommand(locked))
      throw new GitPushFenceError("Frozen push protocol is not current");
    const { probeAuthority, ...body } = locked.command;
    await assertPushEnvelopes(tx, locked, body, probeAuthority);
  }
  if (
    locked.origin === "auto" &&
    (await readTaskExecutionPaused(tx, {
      taskId: locked.taskId,
      agentId: locked.coordinatorAgentId,
    }))
  )
    throw new TaskExecutionPausedBeforeDispatchError();
  const [runtime] = await tx
    .select({ instanceId: runtimes.activeInstanceId })
    .from(runtimes)
    .where(eq(runtimes.id, locked.runtimeId))
    .limit(1);
  await tx
    .update(gitPushRequests)
    .set({ dispatchInstanceId: runtime?.instanceId ?? null })
    .where(eq(gitPushRequests.id, locked.id));
}

const gitPushOwnerPolicy = defineDispatchOwnerPolicy(
  "git-push-owner",
  z.object({
    row: pushStartOwnerSchema,
    sendAttempts: z.number().int().positive(),
    sshExecution: sshPushExecutionSchema.nullable(),
    caller: dispatchPolicySchema.optional(),
    leaseToken: z.string().optional(),
  }),
  async (tx, { row, sendAttempts, sshExecution, caller, leaseToken }) => {
    await lockGitPushStartOwner(tx, row, sendAttempts, sshExecution, leaseToken);
    if (caller)
      await executeDispatchOwnerPolicy(tx, caller).catch((error: Error) => {
        if (error instanceof PublicationWait || isLockContention(error)) throw error;
        console.error("[git-push] owner check failed:", error);
        throw new GitPushFenceError("Push owner check failed");
      });
  },
);
const gitPushRenewalOwnerPolicy = defineDispatchOwnerPolicy(
  "git-push-renewal-owner",
  z.object({
    pushId: z.string(),
    runtimeId: z.string(),
    renewalId: z.string(),
    refusal: z.boolean(),
  }),
  async (tx, input) => {
    const [locked] = await tx
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, input.pushId))
      .for("update")
      .limit(1);
    if (
      !locked ||
      !renewablePush(locked) ||
      locked.runtimeId !== input.runtimeId ||
      locked.renewalRequestId !== input.renewalId ||
      (input.refusal && !locked.linkChangePending && locked.renewalDeliveredAt !== null) ||
      (!input.refusal && !(await renewalOwnerMatches(tx, locked)))
    )
      throw new GitPushFenceError("push is no longer awaiting this credential");
    if (!input.refusal) {
      await lockPushBranch(tx, locked);
      await assertPinnedSendOwner(tx, locked, "renewal");
      if (
        !locked.renewalCommand ||
        (pinnedFence(locked) && locked.renewalCommand.body.repoUrl !== locked.command?.repoUrl)
      )
        throw new GitPushFenceError("Frozen renewal is missing");
      await assertPushEnvelopes(
        tx,
        locked,
        locked.renewalCommand.body,
        locked.renewalCommand.probeAuthority,
      );
    }
  },
);
