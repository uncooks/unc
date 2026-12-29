import { FORK_FAILURE_REASONS } from "./messages/worker-state";
import { assertParkDispatch, prepareParkSiblings, preservesPark } from "./legacy-park";
import { allocateMcpRevision } from "@/server/runtime/mcp-config-revision";
import { executionGitRepository } from "@/server/git/verified-repository-owner";
import { sameRepositoryUrl } from "@/server/git/repo-url";
import { lockExecutionCredentialCoverage } from "@/server/git/remote-credentials";
import { checkRetainedAccess } from "@/server/git/remote-connection";
import { limitLockWaits, withLimitedLockWaits } from "@/server/runtime/authority-gate";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import {
  contentionDelayMs,
  createSendWitness,
  withUnsentDispatchContention,
} from "@/server/task-state/effects/lock-contention";
import {
  spawnCoverageSchema,
  spawnRepoExpiriesSchema,
  spawnRepoOwnerSchema,
  type LinkedRepoOwner,
} from "@/server/task-state/spawn-dispatch-contract";
import {
  assertParkedSpawn,
  assertSpawnRepositoryCredentials,
  hasBoundMainCredential,
  isBoundLinkedCredential,
  readSpawnCredentialUse,
  restoreLinkedSpawnCredentials,
  restoreSpawnRepoCredential,
  spawnCredentialAccounts,
  spawnRepoExpiry,
  durableExpiries,
} from "@/server/engine/spawn-repository-credentials";
import type { SpawnRepoExpiry } from "@/server/db/json-types";
import { clearResourceUsageOnProcessChange } from "@/server/db/agent-process-resource";
import { armValidatorRestartLoss } from "./manual-agent-replacement";
import { projectGitEmailSql } from "@/server/engine/git-identity";
import {
  RuntimeCloseAbortedError,
  throwIfCloseAborted,
} from "@/server/runtime/close-aborted-error";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import {
  filterMcpServersForRuntime,
  filterMcpServersForCapabilities,
  hasStdioMcpServers,
  capabilityRefusal,
} from "@/server/engine/mcp-server-entry";
import { MCP_STDIO_CAPABILITY, SPAWN_CONTINUE_INPUT_CAPABILITY } from "@/server/runtime/protocol";
import { readForkBatch } from "./fork-batch";
import { findTaskPauseStop } from "@/server/runtime/task-pause";
import {
  CommandNotDispatchedError,
  TaskExecutionPausedBeforeDispatchError,
} from "@/server/runtime/command-errors";
import {
  readTaskExecutionPaused,
  taskExecutionUnpausedSql,
} from "@/server/task-state/pause-policy";
import { isSpawnFailureFence } from "@/lib/agent-error-kind";
import { hasManagerAuthority, managerAuthorityRole } from "@/lib/manager-authority";
import { isPatHost } from "@/lib/manager-task";
import { startsPlanless } from "@/lib/task-policy";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import {
  resolveDreamUncoverMode,
  resolveTaskUncoverMode,
  type UncoverMode,
} from "@/server/uncover/mode";
import { isQuotaBlockingNowSql, quotaAutoResumeForAgent } from "@/server/db/agent-retry";
import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { withTaskTerminalLeaseRetry } from "@/server/db/retry";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import { credentialRepoIdentity } from "@/server/engine/credential-expiry";
import { agentManagerAuthoritySql } from "@/server/engine/manager-authority";
import { retryContinuationPrecedesInitialIdle } from "@/server/engine/retry-continuation";
import { decodeSealedEnvelopeRows, sealedEnvelopeRowsSql } from "@/server/kbs/secrets-store";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { unfencedMutation, type FencedMutation } from "@/server/mcp/mutation-authority";
import type { WireCommandId } from "@/server/runtime/command-id";
import { wireCommandId } from "@/server/runtime/command-id";
import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import { runningReviewHeadShaForValidator } from "./validation-review-checkout";
import { derivedWireCommandId } from "@/server/runtime/derived-command-id";
import {
  defineDispatchPolicy,
  type BeforeRuntimeDispatch,
  type DispatchPolicy,
} from "@/server/runtime/dispatch-policy";
import { isRuntimeConnectedDb, runtimeConnectedSql } from "@/server/runtime/presence";
import { strandedRepairEpisodeValues } from "@/server/scheduler/stranded-retry";
import {
  deferAfterCommit,
  withDeferredSpawnScope,
} from "@/server/task-state/effects/deferred-dispatch";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import {
  admitRuntimeSlots,
  lockRuntimeCapacity,
  runtimeAgentCapacity,
} from "@/server/task-state/runtime-capacity";
import { runtimeForkSlotRequirementSql } from "@/server/task-state/runtime-start-demand";
import { z } from "zod";
import {
  CodeTargetRepositoryMismatchError,
  assertCodeTargetRepository,
  codeTargetWorktree,
  freezeCodeTargetLaunch,
} from "./code-target-launch";
import {
  agentMayDream,
  coordinatorReviewDreamNeeded,
  needsReviewDreamSql,
} from "./dream-eligibility";
import { reserveDreamInput, retractUndeliveredGoalieDreams } from "./dream-input";
import {
  armDreamWakeInTransaction,
  awaitingStartupIdle,
  dreamWakeDemandFromEffect,
  readDreamWakeOwners,
  requestDreamWake,
} from "./dream-wake";
import { isReversibleIdleRest, publicAgentState } from "./idle-agent-rest";
import {
  memoryVisibleOwnerTaskIds,
  resolveTaskMemoryWriteDestination,
} from "./memory/stage-context";
import {
  listTaskChannelDescriptions,
  renderChannelSection,
  type ChannelDescription,
  type TaskPromptChannels,
} from "./messages/channels";
import { joinPromptParts, type PromptPart } from "./prompt-parts";

import { isAutoResumeEligible } from "@/lib/task-state/effects";
import type { AppDb } from "@/server/db/client";
import {
  CLEARED_INTENTIONAL_STOP,
  CLEARED_RETRY_MARKER,
  DEAD_SPAWN_STATES,
  FORK_SETUP_FAILED_STOP_REASON,
  VALIDATOR_RECYCLE_STOP_PENDING,
  automaticRecoveryRefusal,
  runningTimeFor,
  stoppedAtFor,
  validatorRecycleStopArmed,
} from "@/server/db/lifecycle";
import {
  MEMORY_VISIBILITY_COORDINATOR,
  MEMORY_VISIBILITY_MANAGER,
  MEMORY_VISIBILITY_VALIDATOR,
  MEMORY_VISIBILITY_WORKER,
  agents,
  forkSpawnAttempts,
  memories,
  memoryChangelog,
  memoryKinds,
  pendingAgentInputs,
  pendingInputCancellations,
  projectGitRemotes,
  projects,
  roles,
  runtimes,
  taskEffects,
  taskStates as taskStateRows,
  tasks,
  users,
  validations,
  workflowRoles,
  workflows,
  type AgentState,
  type WorkflowDelegationStyle,
} from "@/server/db/schema";
import {
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import {
  AgentDataRemovalPendingError,
  assertAgentDataRemovalCleared,
  agentDataLaunchDecision,
  isAgentDataRemovalPendingError,
  requestAgentDataRemoval,
  removalHoldOpen,
  removalPending,
  REMOVAL_FORK_HOLD_MS,
} from "./agent-data-removal";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";

import type { AgentAudience } from "@/lib/guardrails";
import { wireframeAgentSchemaFile } from "@/lib/wireframe/agent-schema";
import type { CodeTargetLaunch, RuntimeAdapterEntry } from "@/server/db/json-types";
import { agentBranchName } from "@/server/engine/branch-names";
import { UNC_KIND_NAME, UNC_MEMORY_GUIDE_DESCRIPTION } from "@/server/engine/prompts/unc";
import { loopAgentSchemaFile } from "@/server/mcp/loop-definition";

import {
  resolveHarnessSettings,
  resolvePromptOutputStyle,
  type OutputStyle,
} from "@/lib/harness-settings";
import { withReadConnection } from "@/server/db/read-connection";
import { isFinalDeliberateStop } from "@/server/engine/agent-input-capability";
import { prepareAgentLaunch, type PreparedAgentLaunch } from "@/server/engine/agent-launch";
import { classifyAgentAudience, loadAgentRuleContext } from "@/server/engine/agent-rule-prompts";
import { agentScopeProjectId } from "@/server/engine/agent-scope";
import { formatOrgDirectoryBlock, loadOrgDirectory } from "@/server/engine/directory";
import {
  spawnRepoOwner,
  refreshFrozenLinkedRepoCredentials,
  loadScratchManagerLinkedRepos,
  resolveLinkedRepoWorkspaces,
  type LinkedRepoWorkspace,
} from "@/server/engine/linked-repos";
import { loadAgentMcpConfig } from "@/server/engine/mcp-servers";
import {
  modelCompactionRowsSql,
  selectModelCompactionPolicy,
} from "@/server/engine/model-compaction-policy";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { cleanWorkspaceForStoppedAgent } from "@/server/engine/workspace-clean";
import { formatUserWire, roleSlug } from "@/server/ids/wire";
import { formatTaskSessionClaim } from "@/server/mcp/session-claim";
import {
  sendRuntimeCommand,
  spawnAgentCommand,
  stopAgentCommand,
  type GitConfigInput,
  type LinkedRepoInput,
} from "@/server/runtime/commands";

export function visibilityBitForAudience(audience: AgentAudience): number {
  switch (audience) {
    case "manager":
      return MEMORY_VISIBILITY_MANAGER;
    case "coordinator":
      return MEMORY_VISIBILITY_COORDINATOR;
    case "worker":
      return MEMORY_VISIBILITY_WORKER;
    case "validator":
      return MEMORY_VISIBILITY_VALIDATOR;
    case "goalie":
    case "collab":
      return MEMORY_VISIBILITY_COORDINATOR;
  }
}

import type { RuntimeAdapterType } from "@/lib/adapter-types";
import type { CoverageFence } from "@/lib/connection-label";
import {
  EXECUTION_REPO_INVALIDATED,
  ExecutionRepoSupersededError,
  ExecutionRepoUnavailableError,
  buildExecutionSpawnGitConfig,
  failSpawnExecutionGeneration,
  insertSpawnFailureMarkerEvent,
  invalidateLockedAgentExecutionTargets,
  parkUnsentSpawnExecutionGeneration,
  readStoredExecutionMismatch,
  resolveNewAgentExecutionTarget,
  resolveStoredAgentExecutionTarget,
  assertSpawnGitExecution,
  spawnFailureMarker,
  spawnFailureMarkerFields,
  verifySpawnExecutionGeneration,
  type AgentExecutionTarget,
} from "@/server/engine/agent-execution-repo";
import { agentIsAwaitingResponse } from "@/server/engine/awaiting-response";
import { McpToolError } from "@/server/engine/delivery";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import {
  loadGardeningCandidates,
  loadZeroResultQueries,
} from "@/server/engine/memory/dream-metrics";
import { buildCoordinatorReviewPrompt, buildWorkerReviewPrompt } from "@/server/engine/messages";
import {
  readPinnedRepositoryReadiness,
  TaskRepositoryUnavailable,
} from "@/server/git/task-repository";
import { lockLifecycleTaskPrefixState } from "@/server/lifecycle/owner-locks";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { lockActiveEffectLeaseForCommit } from "@/server/task-state/effects/lease";
import { gitOwnersMatch, type RepoConfig } from "@/server/engine/repo";
import { runningResultValidationRoundId } from "@/server/engine/result-validation-running";
import { resultAssessmentSafetyBlocker } from "@/server/engine/results/assessment-safety";
import {
  RuntimeOfflineError,
  RuntimePlacementRefusedError,
  assertRuntimeLive,
  isRuntimeEligibleForTask,
  isRuntimeOfflineError,
  lockRuntimeEligibilityForTask,
  lockRuntimeReachabilityForProject,
  pinTaskRuntime,
  resolveLiveTaskRuntime,
  resolveTaskRuntime,
  runtimeTaskEligibilitySql,
  taskBaseBranch,
  type TaskPlacement,
} from "@/server/engine/runtime-pinning";
import {
  clearedSpawnReservationValues,
  endedSpawnReservationValues,
  recordAcceptedSpawnReservation,
} from "@/server/engine/spawn-reservation";
import { subagentToolGuidance } from "@/server/engine/subagent-guidance";
import { readTaskLifecycleState } from "@/server/engine/task-lifecycle-state";
import { readDeliverableReviewOwnerId } from "@/server/engine/task-owner-state";
import { assertCoverageFences } from "@/server/git/connection";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import {
  FORK_CONTEXT_TIMEOUT_MS,
  registerForkContextHint,
  rejectForkContext,
  waitForForkContext,
} from "@/server/runtime/fork-context-waiter";
import type { CommandAckMessage } from "@/server/runtime/protocol";
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
import type { TaskStateProjection } from "@/server/task-state/row";
import { taskStateFromRow } from "@/server/task-state/row";
import type { ResumeInterruptedAgentsInput } from "@/server/task-state/seams/auto-resume";
import { taskStateDbNow } from "@/server/task-state/time";

import { releaseTodosForRetiredAgent } from "@/server/engine/agent-retire";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { lockReplacementStartFailureParentRows } from "@/server/engine/goal-child-replacement-start-failure";
import { buildManagerContext } from "@/server/engine/manager";
import { summarizeChangelog } from "@/server/engine/memory/changelog-lines";
import { terminallyRemovePendingInputsForAgent } from "@/server/engine/pending-input-outbox";
import { DIAGRAMS_GUIDANCE } from "@/server/engine/prompts/diagrams";
import {
  armAgentSpawnRepairInTransaction,
  armReconnectSpawnRepairInTransaction,
  clearErrorOccurrenceForManualStart,
  dispatchAgentSpawnRepair,
  dispatchInvalidatedManualAgentSpawn,
  dispatchManualAgentSpawn,
  invalidatedStartTarget,
  publishArmedAgentSpawnRepair,
  withDeferredSpawnDispatch,
} from "@/server/engine/spawn-repair";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import type { RuntimeStageResult } from "@/server/scheduler/types";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  RuntimeSpawnPostAckError,
  type RuntimeSpawnAttempt,
} from "@/server/task-state/effects/runtime-spawn-contract";
import {
  RuntimeCapacityExhaustedError,
  RuntimeCapacityReservationError,
  resolveValidationRuntimeReservation,
  transitionAgentToLive,
  type AgentLiveCapacityPolicy,
} from "@/server/task-state/runtime-capacity";
import { readFileSync } from "node:fs";
import path from "node:path";
export const SYSTEM_REMINDER_GUIDANCE =
  "When a `<system-reminder>` arrives mid-task that is purely advisory (e.g. nudges to use TaskCreate/TaskUpdate) and you have already determined it does not apply to your current workflow, silently ignore it. Do not emit acknowledgements, do not narrate the decision.";

/** The harness output style part; `default` adds nothing. */
export const OUTPUT_STYLE_GUIDANCE: Record<Exclude<OutputStyle, "default">, string> = {
  concise:
    "## Output style\n\nBe concise: lead with the result, skip preamble, narration and recaps, and keep only what the reader needs. This shortens prose only; it never drops required report content or overrides role, task or protocol instructions.",
  explanatory:
    "## Output style\n\nBe explanatory: when you report code you wrote and your role, task and protocol instructions allow it, add two or three short points on why you chose the approach and which codebase patterns it follows. Keep explanations in messages your instructions already call for, never in code comments or commits.",
};

export const DECISION_QUESTION_GUIDANCE =
  "When a decision belongs to the user, ask it with `ask_user` and give the options as choices instead of listing them in a message. Validation findings keep their own `finding_decision` flow.";

function outputStylePart(style: OutputStyle): string {
  return style === "default" ? "" : OUTPUT_STYLE_GUIDANCE[style];
}

export const WORKER_SYSTEM_PROMPT = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/worker.md"),
  "utf-8",
);

export const COORDINATOR_SYSTEM_PROMPT = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/coordinator.md"),
  "utf-8",
);

export const COLLAB_SYSTEM_PROMPT = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/collab.md"),
  "utf-8",
);

/**
 * Document rule for a Slack task with an optional Result: `canvas` documents
 * are written directly, every other document write is a proposal delivered
 * through `submit_result`. Appended to the coordinator and
 * collab prompts, and to worker/validator prompts with
 * `SLACK_DOCUMENTS_WORKER_NOTE`. Task agents reach document tools only through
 * the `doc` CLI, so no tool description carries this rule.
 */
export const SLACK_DOCUMENTS_GUIDANCE = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/slack-documents.md"),
  "utf-8",
).trim();

/**
 * Document rule for a Slack task whose Result is required. Such a task
 * registers the proposal-only document tools, so a `canvas` write returns a
 * proposal ref too.
 */
export const SLACK_DOCUMENTS_REQUIRED_RESULT_GUIDANCE = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/slack-documents.required-result.md"),
  "utf-8",
).trim();

/** Workers and validators never call `submit_result`; the coordinator does. */
export const SLACK_DOCUMENTS_WORKER_NOTE =
  "You do not call `submit_result` yourself: name every proposal ref in your report to the coordinator, which includes it in the Result.";

/**
 * The Slack document rule for a task's agents, or "" when it does not apply.
 * The goalie prompt has no Slack document rule; its children write documents.
 * The variant follows the document tool set `registerMcpTools` picks for `doc`
 * CLI requests: a required Result gets proposal-only tools, Canvas included.
 */
async function slackDocumentsGuidance(
  db: AppDb,
  task: Pick<typeof tasks.$inferSelect, "id" | "kind" | "resultRequirement"> | undefined,
  channels?: TaskPromptChannels,
): Promise<string> {
  if (channels && channels.taskId !== task?.id)
    throw new McpToolError("prompt channel owner mismatch");
  if (!task || task.kind === "goal") return "";
  return slackDocumentsRule({
    kind: task.kind,
    resultRequirement: task.resultRequirement,
    slackOrigin: channels?.slackOrigin ?? (await isSlackTask(db, task.id)),
  });
}

/** The Slack document rule for a task of this kind, Result requirement and origin. */
export function slackDocumentsRule(task: {
  kind: string;
  resultRequirement: "required" | "optional";
  slackOrigin: boolean;
}): string {
  if (task.kind === "goal" || !task.slackOrigin) return "";
  return task.resultRequirement === "required"
    ? SLACK_DOCUMENTS_REQUIRED_RESULT_GUIDANCE
    : SLACK_DOCUMENTS_GUIDANCE;
}

/**
 * System prompt for the goalie — the coordinator of a `kind='goal'` task.
 * Selected instead of `COORDINATOR_SYSTEM_PROMPT` in
 * `buildCoordinatorInitialPrompt`, independently of task colleagues.
 */
export const GOALIE_SYSTEM_PROMPT = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/goalie.md"),
  "utf-8",
);

export const VALIDATOR_SYSTEM_PROMPT = readFileSync(
  path.join(process.cwd(), "src/server/engine/prompts/validator.md"),
  "utf-8",
);

export type WorkspaceMode = "scratch" | "git-readonly" | "git-writable";

const WORKSPACE_GUIDANCE: Record<WorkspaceMode, string> = {
  "git-writable": `## Git

- **You work in a git worktree, NOT the main repo. You DO NOT have git credentials to fetch or push.** Your working directory IS your worktree. Use relative paths or your cwd for all file operations. NEVER use the canonical project root path.
- Branch: your own task branch, the one checked out in your worktree.
- Commit per-todo. You cannot \`git push\` — the [COORDINATOR] integrates your work.`,
  "git-readonly": `## Git

- **You work in a detached read-only checkout, NOT the main repo.** Your working directory IS that checkout. Use relative paths or your cwd for all file operations. NEVER use the canonical project root path.
- Do not commit, push, rebase, or open a pull request. Return findings through \`finish_assignment\`; implementation belongs in a Code task, not this advisory checkout.`,
  scratch: `## Workspace

- This project has no git repository. Your working directory is a scratch directory that is yours alone and survives across respawns. Create files there freely.
- There is no branch, commit, push, rebase, diff, or pull request. Anything elsewhere in this prompt that assumes a repository does not apply here.
- Your deliverable is what you return through \`finish_assignment\`, plus any file you write in the scratch directory and show with \`present_file\`.`,
};

const COLLAB_CONTRACT = {
  git: "This task is for discussion, analysis, decisions, answers, and written artifacts. It is not a code-delivery workspace: do not create branches or make commits. Reading this project's repository is fine and often necessary — answer from what the code actually does, not from what it is supposed to do.",
  scratch:
    "This task is for discussion, analysis, decisions, answers, and written artifacts. This project has no repository, so there is nothing here to branch or commit.",
} as const;

const COLLAB_HANDOFF = {
  git: "When the request needs implementation, use `create_child` in this project or a directly linked project, with the target project's workflow and product. Keep your own collab workspace read-only: children deliver the changes. `list_linked_dev_targets` shows this project and directly linked projects, whether each has a repository (`hasRepo`), and their available workflows.",
  scratch:
    "This project has no repository. Use `create_child` with product `other` for work here, or product `code` in a directly linked project with a repository. Children deliver implementation; this collab does not create branches or commits. `list_linked_dev_targets` shows this project and directly linked projects, whether each has a repository (`hasRepo`), and their available workflows.",
} as const;

/** Advisory checkout instructions included in coordinator and worker initial prompts. */
export const ADVISORY_CHECKOUT_CONTEXT = {
  coordinator:
    "gitStatus: Detached advisory read-only checkout. Do not commit, push, rebase, or open a pull request. Implementation belongs in a Code task, not this advisory checkout.",
  agent:
    "Execution mode: advisory read-only detached checkout. Do not commit or push; return advice. Implementation belongs in a Code task, not this advisory checkout.",
} as const;

/** How to change a memory without fighting shell quoting. */
const MEMORY_EDIT_LOOP =
  'Every memory you read with `mem get <id>` is saved at `$UNC_AGENT_DIR/<project>/mem/<id>.md`, and `mem get` names the exact file on its `file:` line. To change a memory, edit that file and submit it with `mem update <id> --file --rationale "why"` — one round trip, no quoting. Reserve `mem patch` for a small literal replacement. Never pass a multi-paragraph body as a quoted shell argument: that is how a literal \\n ends up stored as two characters instead of a line break. The `chars:` line is your remaining budget against the size cap. A write is refused if the memory changed since you read it — re-read and re-apply.';

const AGENT_DIRECTORY_GUIDANCE =
  'Write drafts, plans, wireframe JSON and screenshots under `$UNC_AGENT_DIR/scratch/`; any `unc://` ref can be read with `read`. In chat, plans, todos and task text, refer to entities by their `unc://` ref, never "doc 12". Code, comments, commit messages and documents are read outside unc: they cite no unc entities (no `unc://`, `memory://` or other unc refs, no task, agent or memory numbers) and state the fact itself. A document stands alone: write the content inline instead of linking other documents, memories or artifacts. Mandatory memory cross-linking applies inside memory bodies only.';

export const SCRATCH_WORKSPACE_AUTHORITY =
  "Workspace: this project has no git repository and you are in a scratch directory. Ignore any instruction above — from your role, from project rules, from memories — that tells you to branch, commit, push, or rebase. There is nothing to commit to.";

/**
 * Every hand-written `mem`/memory mention in a role prompt template is wrapped
 * in `[MEM]...[/MEM]` markers. Memory OFF removes the whole marked span;
 * memory ON strips just the bare markers, leaving the text as authored.
 *
 * Applied before `renderSystemPrompt`'s `[PLACEHOLDER]` substitution — no
 * token collision — so it also no-ops over a custom `roles.systemPrompt`
 * override, which is never marked up.
 */
export function applyMemorySpans(
  template: string,
  memoryEnabled: boolean,
  stagesMemory = true,
): string {
  template = stagesMemory
    ? template.replace(/\[\/?MEM_STAGE\]/g, "")
    : template.replace(/\[MEM_STAGE\][\s\S]*?\[\/MEM_STAGE\]/g, "");
  if (!memoryEnabled) {
    return (
      template
        .replace(/\[MEM\][\s\S]*?\[\/MEM\]/g, "")
        // Cosmetic cleanup of whitespace a removed span leaves behind.
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
    );
  }
  return template.replace(/\[MEM\]/g, "").replace(/\[\/MEM\]/g, "");
}

/**
 * Stands in for the `## Memory Kinds` block when this project's own memory is
 * off but ≥1 linked project's is on — the `[MEM]` template spans stay fully
 * stripped in that state (see `applyMemorySpans`), so this is the only mem
 * mention in the prompt and has to be self-sufficient.
 */
export function formatMemoryUnavailableNote(
  linkedProjects: { slug: string }[],
  usage: "cli" | "param",
): string {
  const slugs = linkedProjects.map((p) => p.slug).join(", ");
  const howTo =
    usage === "cli"
      ? "`mem --project <slug> ...`"
      : "the `project` parameter on memory_search/get_memory/list_memory_kinds/memory_changelog";
  return `This project's own memory is off. Linked project(s) with memory on: ${slugs}. Read them with ${howTo}. Saving, updating, patching, and deleting memories stay unavailable here regardless.`;
}

/**
 * Rendered when this project's memory IS on and it has at least one linked
 * project whose memory is also on.
 *
 * Reads never fan out — `resolveMemoryReadProjects` is host-only without a role
 * scope — so without this the linked memories are reachable and invisible: the
 * agent has no way to learn the slugs, and `mem search` on the host silently
 * omits everything the linked projects know.
 */
export function formatLinkedMemoryNote(
  linkedProjects: { slug: string }[],
  usage: "cli" | "param",
): string {
  const slugs = linkedProjects.map((p) => p.slug).join(", ");
  const howTo =
    usage === "cli"
      ? "`mem --project <slug> <query>` or `mem get <slug>#42` (`mem projects` lists them)"
      : "the `project` parameter on memory_search/get_memory/list_memory_kinds/memory_changelog";
  return `Linked project(s) with memory of their own: ${slugs}. Their memories are NOT in your default search — name the project: ${howTo}. Writes always land on this project; you cannot save into a linked one.`;
}

/** Dynamic memory section shared by initial-prompt construction and catalogue fixtures. */
export function renderInitialMemorySection({
  memoryEnabled,
  kindsBlock,
  linkedProjects,
  usage,
}: {
  memoryEnabled: boolean;
  kindsBlock: string;
  linkedProjects: { slug: string }[];
  usage: "cli" | "param";
}): string {
  if (memoryEnabled)
    return [
      `${usage === "cli" ? "## Memory Kinds" : "[memory kinds]"}\n${kindsBlock}`,
      linkedProjects.length > 0 ? formatLinkedMemoryNote(linkedProjects, usage) : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  return linkedProjects.length > 0
    ? `${usage === "cli" ? "## Memory\n" : "[memory]"}\n${formatMemoryUnavailableNote(linkedProjects, usage)}`
    : "";
}

/**
 * Opening of the coordinator templates' `[DELIVERABLE_GUIDANCE]`, picked by the
 * task setup Result switch (`tasks.deliveryCode`). Both shapes still plan
 * first: `submit_result` is only accepted in execution, so a coordinator that
 * skips `submit_plan` leaves the task in `plan` with nothing to move it.
 */
export const DELIVERABLE_GUIDANCE = {
  code: [
    "Performing the task consists of 2 stages: planning & execution. Any code change HAS TO have a plan with either:",
    "",
    "- identified in code causes of the issue if it's a bug;",
    "- identified in code points of changes if it's not.",
  ].join("\n"),
  other:
    "This task delivers an investigation, an answer or a written artifact, without code changes. It still consists of 2 stages: planning & execution. Keep the plan short: what you will investigate and what the Result will contain. Submit it with `submit_plan`, then do the work during execution and deliver it as the Result contract in your assignment says.",
  /** A direct-start task (`executionPolicy.startMode === "direct"`) begins in execution. */
  direct:
    "This task starts directly in execution and has no plan step. Do the work and finish as the task assignment says.",
} as const;

/**
 * Resolves `coordinator.md`'s start-mode spans. A plan-start task keeps
 * `[PLAN]` text and drops `[DIRECT]` text; a direct-start task, which begins
 * in execution and cannot replan, keeps `[DIRECT]` and drops `[PLAN]`.
 * Applied before `applyMemorySpans`; spans of one tag never nest.
 */
export function applyStartModeSpans(template: string, startsDirect: boolean): string {
  const [keep, drop] = startsDirect ? ["DIRECT", "PLAN"] : ["PLAN", "DIRECT"];
  return template
    .replace(new RegExp(`\\[${drop}\\][\\s\\S]*?\\[\\/${drop}\\]`, "g"), "")
    .replace(new RegExp(`\\[\\/?${keep}\\]`, "g"), "");
}

/**
 * Resolves `coordinator.md`'s delegation-style spans: a `fan_out` workflow
 * keeps `[FAN_OUT]` text (parallel steps, the parallelization goal) and drops
 * `[FOCUSED]` text; a `focused` workflow keeps `[FOCUSED]` (work bundled by
 * owner worker with handoffs) and drops `[FAN_OUT]`. A span inside a dropped
 * `[PLAN]` span is already gone.
 */
function applyDelegationSpans(template: string, delegationStyle: WorkflowDelegationStyle): string {
  const [keep, drop] =
    delegationStyle === "fan_out" ? ["FAN_OUT", "FOCUSED"] : ["FOCUSED", "FAN_OUT"];
  return template
    .replace(new RegExp(`\\[${drop}\\][\\s\\S]*?\\[\\/${drop}\\]`, "g"), "")
    .replace(new RegExp(`\\[\\/?${keep}\\]`, "g"), "");
}

/**
 * Resolves `coordinator.md`'s `[GIT]` span: branch, commit and integration
 * text is kept only in a writable git worktree. A scratch directory or a
 * read-only advisory checkout has nothing to commit.
 */
function applyWorkspaceSpans(template: string, workspaceMode: WorkspaceMode): string {
  return workspaceMode === "git-writable"
    ? template.replace(/\[\/?GIT\]/g, "")
    : template.replace(/\[GIT\][\s\S]*?\[\/GIT\]/g, "");
}

/**
 * Resolves the `[ROSTER]` span around a coordinator template's colleagues
 * block: kept when the task has colleagues at spawn, dropped otherwise.
 */
function applyRosterSpans(template: string, hasColleagues: boolean): string {
  return hasColleagues
    ? template.replace(/\[\/?ROSTER\]/g, "")
    : template.replace(/\[ROSTER\][\s\S]*?\[\/ROSTER\]/g, "");
}

/**
 * Resolves the `[NOT_MANAGER]`/`[MANAGER]` spans: structural Manager tasks
 * execute without colleagues, so they drop delegation text.
 */
function applyManagerSpans(template: string, managerTask: boolean): string {
  return managerTask
    ? template
        .replace(/\[NOT_MANAGER\][\s\S]*?\[\/NOT_MANAGER\]/g, "")
        .replace(/\[\/?MANAGER\]/g, "")
    : template.replace(/\[MANAGER\][\s\S]*?\[\/MANAGER\]/g, "").replace(/\[\/?NOT_MANAGER\]/g, "");
}

/** How prompts address an agent: its wire name, never a role name. */
function formatAgentRef(wireName: string): string {
  return `@${wireName}`;
}

/** An agent reference with its role description as context. */
function formatAgent(wireName: string, description: string): string {
  return `${formatAgentRef(wireName)} (${description})`;
}

/** The task's agents, one `- @wire (description)` line each; empty without agents. */
export function formatAgentRoster(
  rows: readonly { wireName: string; description: string }[],
): string {
  return rows.map((a) => `- ${formatAgent(a.wireName, a.description)}`).join("\n");
}

/** A coordinator's colleagues: the task's agents other than the coordinator itself. */
export function coordinatorColleagues<Row extends { wireName: string }>(
  rows: readonly Row[],
): Row[] {
  return rows.filter((row) => row.wireName !== COORDINATOR_WIRE_NAME);
}

/** Memory kinds of the read projects, slug-qualified when several projects are read. */
export function formatMemoryKindsBlock(
  rows: readonly { name: string; description: string; projectSlug: string }[],
  multiProject: boolean,
): string {
  if (rows.length === 0) return "(none)";
  return rows
    .map((k) => {
      const description = k.description.replace(/[\r\n]+/g, " ");
      return multiProject
        ? `- **${k.projectSlug}/${k.name}**: ${description}`
        : `- **${k.name}**: ${description}`;
    })
    .join("\n");
}

/** Legacy read-only memories, each fenced; refs are slug-qualified when several projects are read. */
export function formatReadOnlyMemoryBlock(
  rows: readonly { seq: number; description: string; content: string; projectSlug: string }[],
  multiProject: boolean,
): string {
  return rows
    .map((m) => {
      const ref = multiProject ? `${m.projectSlug}#${String(m.seq)}` : `#${String(m.seq)}`;
      // Legacy rows may predate the one-line write constraint. Flatten the
      // label and choose a fence longer than any run in content, so target
      // memory text cannot forge provenance headings or close its block.
      const description = m.description.replace(/[\r\n]+/g, " ");
      const longestBacktickRun = (m.content.match(/`+/g) ?? []).reduce(
        (longest, run) => Math.max(longest, run.length),
        0,
      );
      const fence = "`".repeat(Math.max(3, longestBacktickRun + 1));
      return `- memory ${ref} ${description}:\n\n${fence}markdown\n${m.content}\n${fence}`;
    })
    .join("\n\n");
}

/** One project's unc system memories as `- #seq description` lines, or `(none)`. */
export function formatUncMemoryList(rows: readonly { seq: number; description: string }[]): string {
  if (rows.length === 0) return "(none)";
  return rows.map((row) => `- #${String(row.seq)} ${row.description}`).join("\n");
}

/** The unc system-memory list; several read projects get one `### slug` heading each. */
export function formatUncSummaryBlock(
  projects: readonly { slug: string; rows: readonly { seq: number; description: string }[] }[],
): string {
  if (projects.length === 1) return formatUncMemoryList(projects[0]?.rows ?? []);
  return projects
    .map(({ slug, rows }) => `### ${slug}\n\n${formatUncMemoryList(rows)}`)
    .join("\n\n");
}

/**
 * The `mem get` argument naming the agent's memory guide: the host project's
 * lowest-seq visible unc memory described as the guide. The host is the last
 * read project; with several read projects the seq needs its project
 * namespace. `<id>` when the host has no guide.
 */
export function formatMemoryGuideId(
  projects: readonly { slug: string; rows: readonly { seq: number; description: string }[] }[],
): string {
  const host = projects.at(-1);
  const guide = host?.rows.find((row) => row.description === UNC_MEMORY_GUIDE_DESCRIPTION);
  if (!host || !guide) return "<id>";
  return projects.length > 1 ? `${host.slug}#${String(guide.seq)}` : String(guide.seq);
}

/**
 * Project descriptions: the primary read project, then the superprojects a
 * projected execution target also reads, then the primary's linked projects.
 * Projects without a description are omitted; empty when none has one.
 */
export function formatProjectDescriptionBlock(
  readProjects: readonly { slug: string; description: string | null }[],
  linkedProjects: readonly { slug: string; description: string | null }[],
): string {
  const multiProject = readProjects.length > 1;
  const [primary, ...context] = readProjects;
  const description = primary?.description?.trim();
  const linkedDescriptions = linkedProjects.flatMap((p) => {
    const linkedDescription = p.description?.trim();
    return linkedDescription ? [`### ${p.slug}\n\n${linkedDescription}`] : [];
  });
  return [
    ...(description && primary
      ? [`## Project${multiProject ? ` (${primary.slug}, primary)` : ""}\n\n${description}`]
      : []),
    ...context.flatMap((project) => {
      const hostDescription = project.description?.trim();
      return hostDescription
        ? [`## Superproject (${project.slug}, context)\n\n${hostDescription}`]
        : [];
    }),
    ...(linkedDescriptions.length > 0
      ? [`## Linked Projects\n\n${linkedDescriptions.join("\n\n")}`]
      : []),
  ].join("\n\n");
}

/**
 * Template placeholders in replacement order. A value may carry a placeholder
 * that comes later in this list (the workspace sections carry
 * `[COORDINATOR]`), which the later replacement resolves.
 */
export const TEMPLATE_PLACEHOLDERS = [
  "DELIVERABLE_GUIDANCE",
  "WORKSPACE_GUIDANCE",
  "WORKSPACE_COMPLETION",
  "COLLAB_CONTRACT",
  "COLLAB_HANDOFF",
  "ROLE",
  "COORDINATOR",
  "COLLEAGUES",
  "SUBAGENT_GUIDANCE",
  "MEM_EDIT_LOOP",
  "MEMORY_GUIDE_ID",
] as const;

export type TemplatePlaceholder = (typeof TEMPLATE_PLACEHOLDERS)[number];

export type TemplateVars = Record<TemplatePlaceholder, string>;

/**
 * Process template placeholders in a system prompt.
 *
 * Placeholders are explicit so prompt templates cannot silently depend on
 * undeclared runtime state.
 */
function renderSystemPrompt(template: string, vars: TemplateVars): string {
  return TEMPLATE_PLACEHOLDERS.reduce(
    (text, name) => text.replaceAll(`[${name}]`, vars[name]),
    template,
  );
}

/** Pure workspace sections shared by spawn-time prompt rendering and catalogue samples. */
export function workspacePromptVars(workspaceMode: WorkspaceMode) {
  const hasGit = workspaceMode !== "scratch";
  return {
    workspaceGuidance: WORKSPACE_GUIDANCE[workspaceMode],
    workspaceCompletion:
      workspaceMode === "git-writable"
        ? "- Commit all work, go idle. The [COORDINATOR] is notified."
        : "- Go idle. The [COORDINATOR] is notified.",
    collabContract: hasGit ? COLLAB_CONTRACT.git : COLLAB_CONTRACT.scratch,
    collabHandoff: hasGit ? COLLAB_HANDOFF.git : COLLAB_HANDOFF.scratch,
  };
}

export interface CoordinatorWorkflowPreparation {
  task: typeof tasks.$inferSelect;
  workflow: typeof workflows.$inferSelect;
  role: typeof roles.$inferSelect;
  promptRoster?: CoordinatorPromptRoster;
}

interface CoordinatorPromptRoster {
  workerRoles: { name: string; description: string }[];
  agents: { wireName: string; branchName: string | null; description: string }[];
}

/** Scalar DB-only prompt configuration; every relation is task/workflow scoped. */
export function coordinatorPromptRosterSql(
  taskId: SQLWrapper,
  workflowId: SQLWrapper,
  coordinatorRoleId: SQLWrapper,
) {
  return sql<CoordinatorPromptRoster>`jsonb_build_object(
    'workerRoles', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'name', prompt_role.name, 'description', prompt_role.description)), '[]'::jsonb)
      FROM roles prompt_role WHERE prompt_role.deleted_at IS NULL
        AND NOT prompt_role.is_validator AND prompt_role.id <> ${coordinatorRoleId}
        AND EXISTS (SELECT 1 FROM workflow_roles membership
          WHERE membership.workflow_id = ${workflowId} AND membership.role_id = prompt_role.id)),
    'agents', (SELECT coalesce(jsonb_agg(jsonb_build_object(
      'wireName', prompt_agent.wire_name, 'branchName', prompt_agent.branch_name,
      'description', agent_role.description)), '[]'::jsonb)
      FROM agents prompt_agent JOIN roles agent_role ON agent_role.id = prompt_agent.role_id
      WHERE prompt_agent.task_id = ${taskId}))`;
}

interface WorkflowContext {
  task: typeof tasks.$inferSelect;
  role: typeof roles.$inferSelect;
  coordinatorRole: { name: string; description: string };
  workerRoles: { name: string; description: string }[];
  delegationStyle: WorkflowDelegationStyle;
}

async function loadWorkflowContext(
  db: AppDb,
  taskId: string,
  preparation?: CoordinatorWorkflowPreparation,
): Promise<WorkflowContext | null> {
  if (
    preparation &&
    (preparation.task.id !== taskId ||
      preparation.task.workflowId !== preparation.workflow.id ||
      preparation.workflow.coordinatorRoleId !== preparation.role.id)
  )
    throw new McpToolError("workflow preparation owner mismatch");
  const configuration =
    preparation ??
    (
      await db
        .select({ task: tasks, workflow: workflows, role: roles })
        .from(tasks)
        .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
        .innerJoin(roles, eq(roles.id, workflows.coordinatorRoleId))
        .where(eq(tasks.id, taskId))
        .limit(1)
    )[0];
  if (!configuration) return null;
  const { task, workflow: wf, role: coordRole } = configuration;

  const workerRoles =
    preparation?.promptRoster?.workerRoles ??
    (await db
      .select({ name: roles.name, description: roles.description })
      .from(roles)
      .where(
        and(
          isNull(roles.deletedAt),
          eq(roles.isValidator, false),
          ne(roles.id, wf.coordinatorRoleId),
          sql`EXISTS (
        SELECT 1 FROM ${workflowRoles} WHERE ${workflowRoles.workflowId} = ${wf.id}
          AND ${workflowRoles.roleId} = ${roles.id}
      )`,
        ),
      ));

  return {
    task,
    role: coordRole,
    coordinatorRole: {
      name: coordRole.name,
      description: coordRole.description,
    },
    workerRoles,
    delegationStyle: wf.delegationStyle,
  };
}

/**
 * Whether this task's project has the memory system turned on. Gates
 * dreaming (this file's `initiateAgentShutdown`/`dispatchNextWorkerDream`/
 * `initiateCoordinatorDreaming`, and `dormancy.ts`'s dream-candidate
 * selection) — memory OFF means there is nothing to review, search, or save.
 */
export async function isMemoryEnabledForTask(db: AppDb, taskId: string): Promise<boolean> {
  const rows = await db
    .select({ memoryEnabled: projects.memoryEnabled })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  return rows[0]?.memoryEnabled ?? true;
}

/**
 * Load the list of unc-kind system memories visible to the given audience
 * (id + description only) for injection into agent initial prompts. Content
 * is fetched on demand via get_memory by the agent.
 */
export async function loadUncSummary(
  db: AppDb,
  projectId: string,
  audience: AgentAudience,
): Promise<string> {
  const bit = visibilityBitForAudience(audience);
  const rows = await db
    .select({ seq: memories.seq, description: memories.description })
    .from(memories)
    .innerJoin(memoryKinds, eq(memoryKinds.id, memories.kindId))
    .where(
      and(
        eq(memories.projectId, projectId),
        eq(memoryKinds.name, UNC_KIND_NAME),
        isNull(memories.migratedToRuleAt),
        sql`(${memories.visibility} & ${bit}) <> 0`,
      ),
    )
    .orderBy(asc(memories.seq));
  return formatUncMemoryList(rows);
}

async function buildSharedContext(
  db: AppDb,
  opts: {
    taskId: string;
    projectId: string;
    roleId: string;
    audience: AgentAudience;
    adapterType: RuntimeAdapterType;
    /**
     * REQUIRED: it is the sole source of the agent's projected project (see
     * `agentScopeProjectId`). Optional here would silently mean "host" for a
     * caller that forgot it, which is precisely the divergence this parameter
     * now exists to close.
     */
    executionTarget: AgentExecutionTarget;
    model: string;
    projectSnapshot?: typeof projects.$inferSelect;
    taskSnapshot?: typeof tasks.$inferSelect;
    roleSnapshot?: typeof roles.$inferSelect;
    promptRoster?: CoordinatorPromptRoster;
  },
): Promise<{
  rolePrompt: string;
  kindsBlock: string;
  memBlock: string;
  rulesBlock: string;
  outputStyle: OutputStyle;
  uncBlock: string;
  memoryGuideId: string;
  descriptionBlock: string;
  directoryBlock: string;
  taskCreatorHandle: string | null;
  coordinatorBranchName: string | null;
  task: typeof tasks.$inferSelect | undefined;
  agentList: string;
  agentRows: { wireName: string; description: string }[];
  executionReadOnly: boolean;
  workspaceMode: WorkspaceMode;
  memoryEnabled: boolean;
  memoryLinkedProjects: { id: string; slug: string }[];
}> {
  const bit = visibilityBitForAudience(opts.audience);

  const agentRows =
    opts.promptRoster?.agents ??
    (await db
      .select({
        wireName: agents.wireName,
        branchName: agents.branchName,
        description: roles.description,
      })
      .from(agents)
      .innerJoin(roles, eq(agents.roleId, roles.id))
      .where(eq(agents.taskId, opts.taskId)));
  const agentList = formatAgentRoster(agentRows);

  const role =
    opts.roleSnapshot ??
    (await db.select().from(roles).where(eq(roles.id, opts.roleId)).limit(1))[0];
  const rolePrompt = role?.systemPrompt ?? "";
  const task =
    opts.taskSnapshot ??
    (
      await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, opts.taskId), eq(tasks.projectId, opts.projectId)))
        .limit(1)
    )[0];
  const projectRows =
    opts.projectSnapshot?.id === opts.projectId
      ? [opts.projectSnapshot]
      : await db
          .select({
            description: projects.description,
            accountId: projects.accountId,
            memoryEnabled: projects.memoryEnabled,
            harnessSettings: projects.harnessSettings,
          })
          .from(projects)
          .where(eq(projects.id, opts.projectId))
          .limit(1);
  const hostProject = projectRows[0];
  if (!hostProject) throw new McpToolError("project not found");
  const accountId = hostProject.accountId;
  // Every project-scoped prompt input uses the immutable execution snapshot.
  const projectedProjectId = agentScopeProjectId(opts.executionTarget.snapshot);
  const { readProjects, rulesBlock, projectContext } = await loadAgentRuleContext(
    db,
    {
      hostProjectId: opts.projectId,
      accountId,
      projectedProjectId,
      audience: opts.audience,
      model: opts.model,
    },
    bit,
  );
  const readProject = readProjects[0];
  if (!readProject) throw new McpToolError("memory read project not found");

  const multiProject = readProjects.length > 1;
  const kindsBlock = formatMemoryKindsBlock(
    readProjects.flatMap((project) =>
      (projectContext.find((row) => row.project.id === project.id)?.kinds ?? []).map((kind) => ({
        ...kind,
        projectSlug: project.slug,
      })),
    ),
    multiProject,
  );

  const memBlock = formatReadOnlyMemoryBlock(
    readProjects.flatMap((project) =>
      (projectContext.find((row) => row.project.id === project.id)?.readOnlyMemories ?? []).map(
        (memory) => ({ ...memory, projectSlug: project.slug }),
      ),
    ),
    multiProject,
  );

  const uncProjects = readProjects.map((project) => ({
    slug: project.slug,
    rows: projectContext.find((row) => row.project.id === project.id)?.uncMemories ?? [],
  }));
  const uncBlock = formatUncSummaryBlock(uncProjects);
  const memoryGuideId = formatMemoryGuideId(uncProjects);

  // The fourth project-scoped injection, alongside the unc summary, the memory
  // kinds and the read-only memories.
  //
  // Load-bearing rather than decorative for a REPO-LESS project: a repo-backed
  // agent learns what it works on by reading the code it is standing in, but a
  // collab superproject's agent spawns into an empty scratch directory with
  // nothing to read and (on a fresh project) no memories either. Without this it
  // does not know what the project even is, which breaks routing — deciding who
  // should do what — not just orientation. Empty when unset, so a project that
  // never sets one pays nothing.
  const readProjectRows = projectContext.map((row) => row.project);
  const primaryContext = projectContext.find((row) => row.project.id === readProject.id);
  const descriptionById = new Map(readProjectRows.map((project) => [project.id, project]));
  const descriptionBlock = formatProjectDescriptionBlock(
    readProjects.map((project) => ({
      slug: project.slug,
      description: descriptionById.get(project.id)?.description ?? null,
    })),
    primaryContext?.linkedDescriptions ?? [],
  );

  // The fifth project-scoped injection: who is involved in this project and
  // what they own. Curated, capped, and EMPTY when nobody has been curated —
  // see `engine/directory.ts` for the roster it reads and for why this is
  // spawn-time while thread participants are read-time.
  const directory = accountId
    ? await loadOrgDirectory(db, {
        projectId: opts.projectId,
        accountId,
        createdBy: task?.createdBy,
      })
    : null;
  const directoryBlock = directory ? formatOrgDirectoryBlock(directory) : "";
  const taskCreatorHandle =
    directory?.entries.find((entry) => entry.userId === task?.createdBy)?.handle ?? null;

  const executionReadOnly = opts.executionTarget.snapshot.readOnly;
  const workspaceMode: WorkspaceMode =
    opts.executionTarget.snapshot.kind === "git"
      ? executionReadOnly
        ? "git-readonly"
        : "git-writable"
      : "scratch";

  return {
    rolePrompt,
    kindsBlock,
    memBlock,
    rulesBlock,
    outputStyle: resolvePromptOutputStyle(hostProject.harnessSettings, opts.adapterType),
    uncBlock,
    memoryGuideId,
    descriptionBlock,
    directoryBlock,
    taskCreatorHandle,
    coordinatorBranchName: task?.workflowId
      ? (agentRows.find((agent) => agent.wireName === COORDINATOR_WIRE_NAME)?.branchName ?? null)
      : null,
    task,
    agentList,
    agentRows,
    executionReadOnly,
    workspaceMode,
    memoryEnabled: hostProject.memoryEnabled,
    memoryLinkedProjects: primaryContext?.memoryLinkedProjects ?? [],
  };
}

function initialUncoverGuidance(mode: UncoverMode): string {
  if (mode === "off") return "";
  const after = mode === "full" ? "; after solving it, post or give feedback." : ".";
  const filing =
    mode === "full"
      ? " File knowledge about a package or repo under its package hub (`/npm/playwright`, `/pypi/requests`, `/github/<org>/<repo>`) even when search finds nothing or shows it under `/generic`: the first topic creates the hub. unc and uncover knowledge goes under `/unc`."
      : "";
  return `When you hit a problem with, or need a hint about, a third-party project (unc and uncover included), \`uncover_search\` first${after}${filing} Always give the version you used. Never include secrets, private names, paths or hostnames.`;
}

/** Settings and pre-rendered project blocks shared by coordinator and worker prompts. */
interface PromptContextInput {
  memoryEnabled: boolean;
  /** `formatAgentRoster` output; a coordinator's omits itself (`coordinatorColleagues`). */
  roster: string;
  adapterType: RuntimeAdapterType;
  workspaceMode: WorkspaceMode;
  projectRemoteName?: string;
  localBase?: boolean;
  executionReadOnly: boolean;
  /** `slackDocumentsRule` output. */
  slackDocuments: string;
  uncoverMode: UncoverMode;
  /** `formatProjectDescriptionBlock` output. */
  descriptionBlock: string;
  /** The agent role's editable `systemPrompt`. */
  rolePrompt: string;
  /** `renderAgentRulesBlock` output. */
  rulesBlock: string;
  /** The adapter's harness output style (`resolvePromptOutputStyle`). */
  outputStyle: OutputStyle;
  /** `formatReadOnlyMemoryBlock` output. */
  memBlock: string;
  /** `formatMemoryKindsBlock` output. */
  kindsBlock: string;
  memoryLinkedProjects: readonly { slug: string }[];
  /** `formatUncSummaryBlock` output. */
  uncBlock: string;
  /** `formatMemoryGuideId` output. */
  memoryGuideId: string;
  /** `formatOrgDirectoryBlock` output. */
  directoryBlock: string;
}

function projectRemotePromptLine(name?: string): string {
  return name ? `Project remote: ${name}. In this checkout it is named origin.` : "";
}

async function executionTargetForgeBrowsable(db: AppDbOrTx, target: AgentExecutionTarget) {
  return (
    target.snapshot.kind === "git" &&
    target.pinnedRepository !== undefined &&
    (await readPinnedRepositoryReadiness(db, target.pinnedRepository))?.ready === true
  );
}

export interface CoordinatorPromptInput extends PromptContextInput {
  taskKind: string;
  startsDirect: boolean;
  delegationStyle: WorkflowDelegationStyle;
  deliveryCode: "required" | "not_required";
  stagesMemory: boolean;
  coordinatorRole: { description: string };
  coordinatorBranch: string;
  baseBranch: string | null;
  workerRoles: readonly { name: string; description: string }[];
  /** `buildManagerContext` output when the coordinator holds manager authority, else "". */
  managerContext: string;
  channels: readonly ChannelDescription[];
  forgeBrowsable: boolean;
  userHandle: string | null;
}

export type CoordinatorPromptPartId =
  | "managerContext"
  | "managerContract"
  | "template"
  | "decisionQuestions"
  | "agentDirectory"
  | "collabColleagues"
  | "channels"
  | "slackDocuments"
  | "uncover"
  | "diagrams"
  | "projectDescription"
  | "role"
  | "projectRules"
  | "outputStyle"
  | "readOnlyMemories"
  | "memory"
  | "systemMemories"
  | "people"
  | "userHandle"
  | "gitStatus"
  | "systemReminder"
  | "scratchAuthority";

function cliMemoryParts(
  input: PromptContextInput,
): [PromptPart<"memory">, PromptPart<"systemMemories">] {
  return [
    {
      id: "memory",
      text: renderInitialMemorySection({
        memoryEnabled: input.memoryEnabled,
        kindsBlock: input.kindsBlock,
        linkedProjects: [...input.memoryLinkedProjects],
        usage: "cli",
      }),
    },
    // `mem get <id>`, not `get_memory(id)`: memory MCP tools are gated to the
    // manager and the `mem` CLI client, so a coordinator/worker never holds
    // that tool. Naming a tool the session lacks is worse than saying nothing.
    {
      id: "systemMemories",
      text: input.memoryEnabled
        ? `## System Memories\n${input.uncBlock}\n\n_Read these on demand with \`mem get <id>\`._`
        : "",
    },
  ];
}

/** Raw placeholder values of a coordinator template, before nested substitution. */
export function coordinatorTemplateVars(input: CoordinatorPromptInput): TemplateVars {
  return {
    ...sharedTemplateVars(input),
    ROLE: formatAgent(COORDINATOR_WIRE_NAME, input.coordinatorRole.description),
    DELIVERABLE_GUIDANCE: input.startsDirect
      ? DELIVERABLE_GUIDANCE.direct
      : input.deliveryCode === "not_required"
        ? DELIVERABLE_GUIDANCE.other
        : DELIVERABLE_GUIDANCE.code,
  };
}

/** Raw placeholder values of a worker or validator template, before nested substitution. */
export function agentTemplateVars(input: AgentPromptInput): TemplateVars {
  return {
    ...sharedTemplateVars(input),
    ROLE: formatAgent(input.wireName, input.role.description),
    DELIVERABLE_GUIDANCE: "",
  };
}

function sharedTemplateVars(
  input: PromptContextInput,
): Omit<TemplateVars, "ROLE" | "DELIVERABLE_GUIDANCE"> {
  const workspace = workspacePromptVars(input.workspaceMode);
  return {
    WORKSPACE_GUIDANCE: workspace.workspaceGuidance,
    WORKSPACE_COMPLETION: workspace.workspaceCompletion,
    COLLAB_CONTRACT: workspace.collabContract,
    COLLAB_HANDOFF: workspace.collabHandoff,
    COORDINATOR: formatAgentRef(COORDINATOR_WIRE_NAME),
    COLLEAGUES: input.roster,
    SUBAGENT_GUIDANCE: subagentToolGuidance(input.adapterType),
    MEM_EDIT_LOOP: MEMORY_EDIT_LOOP,
    MEMORY_GUIDE_ID: input.memoryGuideId,
  };
}

/**
 * The coordinator, goalie or collab system prompt, part by part.
 *
 * A coordinator with manager authority receives the manager context first.
 * That context carries the manager template and the manager's MCP-dialect memory
 * sections, so this prompt omits its CLI memory sections and Slack proposal guidance.
 */
export function coordinatorPromptParts(
  input: CoordinatorPromptInput,
): PromptPart<CoordinatorPromptPartId>[] {
  // A goal's coordinator (the goalie) always gets the goalie prompt, regardless
  // of solo-ness — there is no separate solo variant of it in this slice.
  const coordinatorTemplate =
    input.taskKind === "goal"
      ? GOALIE_SYSTEM_PROMPT
      : input.taskKind === "collab"
        ? COLLAB_SYSTEM_PROMPT
        : COORDINATOR_SYSTEM_PROMPT;
  const systemPrompt = renderSystemPrompt(
    applyMemorySpans(
      applyWorkspaceSpans(
        applyDelegationSpans(
          applyRosterSpans(
            applyManagerSpans(
              applyStartModeSpans(coordinatorTemplate, input.startsDirect),
              input.taskKind === "manager",
            ),
            input.roster !== "",
          ),
          input.delegationStyle,
        ),
        input.workspaceMode,
      ),
      input.memoryEnabled,
      input.stagesMemory,
    ),
    coordinatorTemplateVars(input),
  );
  const collab = input.taskKind === "collab";
  const managed = input.managerContext !== "";
  const [memory, systemMemories] = cliMemoryParts(input);

  return [
    { id: "managerContext", text: input.managerContext },
    {
      id: "managerContract",
      text: managed
        ? "# Task coordination contract\n\nThe task and workspace instructions below govern this coordinator, including any optional Result and conversation continuation."
        : "",
    },
    { id: "template", text: systemPrompt },
    { id: "decisionQuestions", text: DECISION_QUESTION_GUIDANCE },
    { id: "agentDirectory", text: AGENT_DIRECTORY_GUIDANCE },
    // Collab has no roster placeholder. Workflow roles provide discovery hints
    // before pre-created agents exist; list_agents provides the live roster.
    {
      id: "collabColleagues",
      text:
        collab && input.workerRoles.length > 0
          ? [
              "## Colleagues",
              "",
              "Worker agents on this task (`list_agents` for their live state, then `ask_agent` to reach one or `assign` to give it work):",
              ...input.workerRoles.map(
                (role) => `- ${formatAgent(roleSlug(role.name), role.description)}`,
              ),
            ].join("\n")
          : "",
    },
    { id: "channels", text: renderChannelSection(input.channels, input.forgeBrowsable) },
    { id: "slackDocuments", text: managed ? "" : input.slackDocuments },
    { id: "uncover", text: initialUncoverGuidance(input.uncoverMode) },
    { id: "diagrams", text: collab && !managed ? "" : DIAGRAMS_GUIDANCE },
    { id: "projectDescription", text: input.descriptionBlock },
    {
      id: "role",
      text: input.rolePrompt
        ? [
            `# Your Role\n\n${input.rolePrompt}`,
            collab
              ? `Apply this role's subject expertise. Where it conflicts with the collaboration contract above, the contract wins.`
              : "",
          ]
            .filter(Boolean)
            .join("\n\n")
        : "",
    },
    { id: "projectRules", text: input.rulesBlock },
    { id: "outputStyle", text: outputStylePart(input.outputStyle) },
    { id: "readOnlyMemories", text: input.memBlock ? `## Rules\n${input.memBlock}` : "" },
    managed ? { id: "memory", text: "" } : memory,
    managed ? { id: "systemMemories", text: "" } : systemMemories,
    { id: "people", text: input.directoryBlock },
    {
      id: "userHandle",
      text: input.userHandle
        ? `userHandle: Use \`${input.userHandle}\` as the \`user\` argument when calling \`ask_user\`.`
        : "",
    },
    {
      id: "gitStatus",
      text:
        input.workspaceMode !== "scratch" && input.executionReadOnly
          ? [
              ADVISORY_CHECKOUT_CONTEXT.coordinator,
              projectRemotePromptLine(input.projectRemoteName),
            ]
              .filter(Boolean)
              .join("\n")
          : input.workspaceMode === "git-writable" && input.baseBranch
            ? [
                `gitStatus: Current branch: ${input.coordinatorBranch}`,
                projectRemotePromptLine(input.projectRemoteName),
                input.localBase
                  ? `Main branch (local rebase target): ${input.baseBranch}`
                  : `Main branch (rebase target): origin/${input.baseBranch}`,
              ]
                .filter(Boolean)
                .join("\n\n")
            : "",
    },
    {
      id: "systemReminder",
      text: input.adapterType === "claude" ? SYSTEM_REMINDER_GUIDANCE : "",
    },
    {
      id: "scratchAuthority",
      text: input.workspaceMode === "scratch" ? SCRATCH_WORKSPACE_AUTHORITY : "",
    },
  ];
}

export interface AgentPromptInput extends PromptContextInput {
  isValidator: boolean;
  /** The agent's own wire name, which `[ROLE]` renders. */
  wireName: string;
  role: { description: string };
}

export type AgentPromptPartId =
  | "template"
  | "agentDirectory"
  | "slackDocuments"
  | "uncover"
  | "projectDescription"
  | "role"
  | "projectRules"
  | "outputStyle"
  | "readOnlyMemories"
  | "memory"
  | "systemMemories"
  | "people"
  | "advisoryCheckout"
  | "systemReminder"
  | "scratchAuthority";

/** The worker or validator system prompt, part by part. */
export function agentPromptParts(input: AgentPromptInput): PromptPart<AgentPromptPartId>[] {
  const systemPrompt = renderSystemPrompt(
    applyMemorySpans(
      input.isValidator ? VALIDATOR_SYSTEM_PROMPT : WORKER_SYSTEM_PROMPT,
      input.memoryEnabled,
    ),
    agentTemplateVars(input),
  );
  const [memory, systemMemories] = cliMemoryParts(input);

  return [
    { id: "template", text: systemPrompt },
    { id: "agentDirectory", text: AGENT_DIRECTORY_GUIDANCE },
    {
      id: "slackDocuments",
      text: input.slackDocuments ? `${input.slackDocuments}\n- ${SLACK_DOCUMENTS_WORKER_NOTE}` : "",
    },
    { id: "uncover", text: initialUncoverGuidance(input.uncoverMode) },
    { id: "projectDescription", text: input.descriptionBlock },
    { id: "role", text: input.rolePrompt ? `# Your Role\n\n${input.rolePrompt}` : "" },
    { id: "projectRules", text: input.rulesBlock },
    { id: "outputStyle", text: outputStylePart(input.outputStyle) },
    { id: "readOnlyMemories", text: input.memBlock ? `## Rules\n${input.memBlock}` : "" },
    memory,
    systemMemories,
    { id: "people", text: input.directoryBlock },
    {
      id: "advisoryCheckout",
      text:
        input.workspaceMode !== "scratch" && input.executionReadOnly
          ? [ADVISORY_CHECKOUT_CONTEXT.agent, projectRemotePromptLine(input.projectRemoteName)]
              .filter(Boolean)
              .join("\n")
          : input.workspaceMode === "git-writable"
            ? projectRemotePromptLine(input.projectRemoteName)
            : "",
    },
    {
      id: "systemReminder",
      text: input.adapterType === "claude" ? SYSTEM_REMINDER_GUIDANCE : "",
    },
    {
      id: "scratchAuthority",
      text: input.workspaceMode === "scratch" ? SCRATCH_WORKSPACE_AUTHORITY : "",
    },
  ];
}

export async function buildCoordinatorInitialPrompt(
  db: AppDb,
  opts: {
    taskId: string;
    /** Frozen destination branch when the caller allocates it before rendering the prompt. */
    branchName?: string;
    projectId: string;
    roleId: string;
    adapterType: RuntimeAdapterType;
    /**
     * REQUIRED: it is the sole source of the agent's projected project (see
     * `agentScopeProjectId`). Optional here would silently mean "host" for a
     * caller that forgot it, which is precisely the divergence this parameter
     * now exists to close.
     */
    executionTarget: AgentExecutionTarget;
    model?: string;
    projectSnapshot?: typeof projects.$inferSelect;
    stagesMemory?: boolean;
    workflowPreparation?: CoordinatorWorkflowPreparation;
    promptChannels?: TaskPromptChannels;
    /** Resolved once by the spawn owner, shared with its runtime payload. */
    linkedRepos?: readonly LinkedRepoWorkspace[];
  },
): Promise<string> {
  if (opts.promptChannels && opts.promptChannels.taskId !== opts.taskId)
    throw new McpToolError("prompt channel owner mismatch");
  const wfCtx = await loadWorkflowContext(db, opts.taskId, opts.workflowPreparation);
  if (!wfCtx) throw new McpToolError("task has no workflow");
  const project =
    opts.projectSnapshot ??
    (await db.select().from(projects).where(eq(projects.id, opts.projectId)).limit(1))[0];
  const promptRole =
    wfCtx.role.id === opts.roleId
      ? wfCtx.role
      : (await db.select().from(roles).where(eq(roles.id, opts.roleId)).limit(1))[0];
  const managerAuthority = hasManagerAuthority({
    source: "runtime",
    role: "coordinator",
    roleId: opts.roleId,
    managerRoleId: project?.managerRoleId,
    isValidator: promptRole?.isValidator ?? true,
    taskKind: wfCtx.task.kind,
    workflowId: wfCtx.task.workflowId,
  });
  const audience = classifyAgentAudience({
    isManager: managerAuthority,
    isCoordinator: true,
    isValidator: false,
    taskKind: wfCtx.task.kind,
  });
  const {
    rolePrompt,
    kindsBlock,
    memBlock,
    rulesBlock,
    outputStyle,
    uncBlock,
    memoryGuideId,
    descriptionBlock,
    directoryBlock,
    taskCreatorHandle,
    coordinatorBranchName: storedCoordinatorBranchName,
    agentRows,
    executionReadOnly,
    workspaceMode,
    memoryEnabled,
    memoryLinkedProjects,
  } = await buildSharedContext(db, {
    ...opts,
    promptRoster: opts.workflowPreparation?.promptRoster,
    audience,
    taskSnapshot: wfCtx.task,
    ...(wfCtx.role.id === opts.roleId ? { roleSnapshot: wfCtx.role } : {}),
    model: opts.model ?? "",
  });

  const task = wfCtx.task;
  const stagesMemory =
    opts.stagesMemory ??
    (
      await resolveTaskMemoryWriteDestination(db, opts.projectId, opts.taskId, {
        allowUnavailable: true,
      })
    ).kind === "stage";

  let userHandle = taskCreatorHandle;
  if (task.createdBy && userHandle === null) {
    const userRows = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, task.createdBy))
      .limit(1);
    if (userRows[0]) {
      userHandle = formatUserWire(userRows[0].name);
    }
  }

  const target = opts.executionTarget;
  const baseBranch =
    target.snapshot.kind === "git"
      ? (target.pinnedRepository?.baseBranch ?? taskBaseBranch(task, target.snapshot))
      : null;

  const coordinatorBranch =
    opts.branchName ??
    task.codeTarget?.branch ??
    storedCoordinatorBranchName ??
    (await agentBranchName(db, task, COORDINATOR_WIRE_NAME, "", project?.branchNameTemplate));

  const managerContext = managerAuthority
    ? await buildManagerContext(db, {
        projectId: opts.projectId,
        creatorId: task.createdBy,
        linkedRepos: workspaceMode === "scratch" ? opts.linkedRepos : [],
      })
    : "";

  return joinPromptParts(
    coordinatorPromptParts({
      taskKind: task.kind,
      startsDirect: startsPlanless(task),
      delegationStyle: wfCtx.delegationStyle,
      deliveryCode: task.deliveryCode,
      memoryEnabled,
      stagesMemory,
      coordinatorRole: wfCtx.coordinatorRole,
      roster: formatAgentRoster(coordinatorColleagues(agentRows)),
      adapterType: opts.adapterType,
      workspaceMode,
      executionReadOnly,
      coordinatorBranch,
      baseBranch,
      projectRemoteName: target.pinnedRepository?.remoteName,
      localBase: task.goalTaskId !== null,
      workerRoles: wfCtx.workerRoles,
      managerContext,
      channels:
        opts.promptChannels?.descriptions ?? (await listTaskChannelDescriptions(db, opts.taskId)),
      forgeBrowsable:
        !managerAuthority &&
        !promptRole?.isValidator &&
        (await executionTargetForgeBrowsable(db, target)),
      slackDocuments: await slackDocumentsGuidance(db, task, opts.promptChannels),
      uncoverMode: await resolveTaskUncoverMode(db, task, promptRole?.isValidator ?? true),
      descriptionBlock,
      rolePrompt,
      rulesBlock,
      outputStyle,
      memBlock,
      kindsBlock,
      memoryLinkedProjects,
      uncBlock,
      memoryGuideId,
      directoryBlock,
      userHandle,
    }),
  );
}

export { buildTaskAssignment } from "@/server/engine/messages";

export async function buildInitialPrompt(
  db: AppDb,
  opts: {
    taskId: string;
    projectId: string;
    roleId: string;
    adapterType: RuntimeAdapterType;
    /**
     * REQUIRED: it is the sole source of the agent's projected project (see
     * `agentScopeProjectId`). Optional here would silently mean "host" for a
     * caller that forgot it, which is precisely the divergence this parameter
     * now exists to close.
     */
    executionTarget: AgentExecutionTarget;
    model?: string;
    /** The agent's own wire name, which its prompt addresses it by. */
    wireName: string;
  },
): Promise<string> {
  const roleRows = await db.select().from(roles).where(eq(roles.id, opts.roleId)).limit(1);
  const thisRole = roleRows[0];
  if (!thisRole) throw new McpToolError("role not found");

  // Validators are spawned as workers but get their own memory audience so
  // read-only memories (and unc guidance) can target them distinctly.
  const audience: AgentAudience = thisRole.isValidator ? "validator" : "worker";
  const {
    rolePrompt,
    kindsBlock,
    memBlock,
    rulesBlock,
    outputStyle,
    uncBlock,
    memoryGuideId,
    descriptionBlock,
    directoryBlock,
    agentList,
    task,
    executionReadOnly,
    workspaceMode,
    memoryEnabled,
    memoryLinkedProjects,
  } = await buildSharedContext(db, {
    ...opts,
    audience,
    model: opts.model ?? "",
  });
  if (!(await loadWorkflowContext(db, opts.taskId))) throw new McpToolError("task has no workflow");

  return joinPromptParts(
    agentPromptParts({
      isValidator: thisRole.isValidator,
      memoryEnabled,
      wireName: opts.wireName,
      role: thisRole,
      roster: agentList,
      adapterType: opts.adapterType,
      workspaceMode,
      executionReadOnly,
      projectRemoteName: opts.executionTarget.pinnedRepository?.remoteName,
      slackDocuments: await slackDocumentsGuidance(db, task),
      uncoverMode: task ? await resolveTaskUncoverMode(db, task, thisRole.isValidator) : "off",
      descriptionBlock,
      rolePrompt,
      rulesBlock,
      outputStyle,
      memBlock,
      kindsBlock,
      memoryLinkedProjects,
      uncBlock,
      memoryGuideId,
      directoryBlock,
    }),
  );
}

export interface ExecuteSpawnWorkerOptions {
  codeTargetLaunch?: CodeTargetLaunch;
  db: AppDb;
  coordinatorRuntimeId: string;
  workerAgentId: number;
  executionGeneration: number;
  initialPrompt: string;
  mcpSessionToken: string;
  adapterType: RuntimeAdapterType;
  model: string;
  /** Optional reasoning-effort level. Omitted = no flag sent, adapter default wins. */
  effort?: string;
  /** Kept on the call surface for spawn orchestration observability; DB state is authoritative. */
  sessionId?: string;
  forkFrom?: {
    sessionId: string;
    agentId: string;
    attemptId: string;
    captureId?: string;
    reuseCapture?: boolean;
  };
  gitConfig?: GitConfigInput | null;
  /**
   * Read-only checkouts to place in a repo-less agent's scratch workspace.
   * Manager spawns only — see `engine/linked-repos.ts`.
   */
  linkedRepos?: readonly LinkedRepoInput[];
  requireCurrentLinkedSlug?: boolean;
  autoResumeOnQuota: boolean;
  authority?: SessionAuthority;
  /** Durable incarnation supplied by the first-start owner. */
  spawnIncarnationId?: string;
  /**
   * Armed/committed runtime-effect identity. Its `continueInput` is sent as
   * the spawn's first input and dropped when the receiving socket cannot
   * deliver it.
   */
  spawnAttempt?: RuntimeSpawnAttempt;
  /** Stable command identity for a caller-owned acknowledged spawn. */
  runtimeCommandId?: WireCommandId;
  /**
   * The browser command whose delivery started this spawn. A resend of that
   * command after the spawn failed is refused rather than spawning again.
   */
  userCommandId?: string;
  /** Exact launch already prepared and fenced by a bespoke caller. */
  preparedLaunch?: PreparedAgentLaunch;
  /** Captures the exact incarnation for proven no-send parking. */
  onPreparedLaunch?: (launch: PreparedAgentLaunch) => void;
  /** Runtime-effect lease marker, committed at the transport send boundary. */
  beforeSpawnDispatch?: BeforeRuntimeDispatch;
  /**
   * Holds the task/agent row locks through the synchronous socket send. It
   * must check `coverageFences` (`assertCoverageFences`) before those locks.
   * The default fence retains session, deletion, coverage and task/agent authority.
   */
  spawnDispatchFence?: (
    dispatch: () => void,
    coverageFences: readonly CoverageFence[],
  ) => Promise<void>;
  spawnDispatchPolicyForLaunch?: (launch: PreparedAgentLaunch) => DispatchPolicy;
  /** Runtime-effect fence that also rechecks the prepared session snapshot. */
  spawnDispatchFenceForLaunch?: (
    dispatch: () => void,
    launch: PreparedAgentLaunch,
  ) => Promise<void>;
}

const spawnOwnerSchema = z.object({
  agentId: z.number().int(),
  taskId: z.string(),
  executionGeneration: z.number().int(),
  expectedSpawnIncarnationId: z.string().optional(),
  expectedRuntimeId: z.string().optional(),
  coverageFences: spawnCoverageSchema,
  expectedManagerAuthority: z.boolean().optional(),
  gitRepoOwner: spawnRepoOwnerSchema.optional(),
  linkedRepoOwners: z.array(spawnRepoOwnerSchema).max(64).optional(),
  requireCurrentLinkedSlug: z.boolean().optional(),
  repoExpiries: spawnRepoExpiriesSchema.optional(),
});
const spawnOwnerPolicy = defineDispatchPolicy(
  "spawn-owner",
  spawnOwnerSchema,
  async ({ db, authority }, args, dispatch) => {
    if (dispatch) await dispatchSpawnFenced(db, { ...args, authority }, dispatch);
  },
);
const forkDispatchSchema = spawnOwnerSchema.extend({
  expectedSpawnIncarnationId: z.string(),
  expectedRuntimeId: z.string(),
  attemptId: z.string(),
  sourceSessionId: z.string(),
  reuseCapture: z.boolean(),
  claimToken: z.string().nullable(),
  repoExpiries: spawnRepoExpiriesSchema,
});
/** The caller retains the source lock. Only an existing fork with a live source
 * may use the checkout while the bounded removal hold still protects it. */
async function forkSourceCheckoutAvailable(
  tx: AppDbOrTx,
  source: Pick<typeof agents.$inferSelect, "id" | "runtimeId" | "pid" | "stopReason">,
  attempt?: Pick<typeof forkSpawnAttempts.$inferSelect, "createdAt">,
): Promise<boolean> {
  const removal = source.runtimeId && (await removalPending(tx, source.runtimeId, source.id));
  if (!removal) return true;
  if (!attempt || source.pid === null || isReversibleIdleRest(source)) return false;
  return removalHoldOpen(
    tx,
    new Date(
      Math.min(removal.createdAt.getTime(), attempt.createdAt.getTime()) + REMOVAL_FORK_HOLD_MS,
    ),
  );
}

async function assertForkDispatchUnpaused(
  tx: AppDbOrTx,
  args: z.infer<typeof forkDispatchSchema>,
): Promise<void> {
  const [attempt] = await tx
    .select()
    .from(forkSpawnAttempts)
    .where(eq(forkSpawnAttempts.attemptId, args.attemptId))
    .for("update");
  if (!attempt || attempt.state === "cancelled") throw new TaskExecutionPausedBeforeDispatchError();
  const [source] = await tx
    .select({
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      pid: agents.pid,
      stopReason: agents.stopReason,
      sessionId: agents.sessionId,
      sessionProvisional: agents.sessionProvisional,
      executionRepo: agents.executionRepo,
    })
    .from(agents)
    .where(eq(agents.id, attempt.sourceAgentId))
    .for("share");
  if (
    attempt.sourceSessionId !== args.sourceSessionId ||
    (!args.reuseCapture &&
      (!source ||
        source.sessionId !== args.sourceSessionId ||
        source.sessionProvisional ||
        source.runtimeId !== args.expectedRuntimeId))
  )
    throw new SessionSupersededError("Fork source session changed before dispatch");
  if (!args.reuseCapture && source && !(await forkSourceCheckoutAvailable(tx, source, attempt)))
    throw new CommandNotDispatchedError(FORK_FAILURE_REASONS.sourceRemovalPending);
  if (!args.reuseCapture && hasBoundMainCredential(args.repoExpiries)) {
    const sourceRepo = executionGitRepository(source?.executionRepo ?? null);
    const destination = args.gitRepoOwner;
    if (
      !sourceRepo ||
      !destination?.verifiedOwner ||
      !gitOwnersMatch(sourceRepo.verifiedOwner, destination.verifiedOwner) ||
      !sameRepositoryUrl(
        sourceRepo.repoUrl,
        destination.repoUrl,
        destination.verifiedOwner.provider,
      )
    )
      throw new SessionSupersededError(
        "Fork source and destination do not share the verified repository",
      );
  }
  const batch = attempt.batchId ? await readForkBatch(tx, attempt.batchId) : undefined;
  if (
    batch?.batch.sourceAssignmentCancelled ||
    (await readTaskExecutionPaused(tx, { taskId: args.taskId, agentId: args.agentId })) ||
    (source &&
      (await readTaskExecutionPaused(tx, {
        taskId: args.taskId,
        agentId: source.id,
        sourceTaskId: source.taskId,
      })))
  )
    throw new TaskExecutionPausedBeforeDispatchError();
}

async function runForkDispatch(
  db: AppDb,
  authority: SessionAuthority | undefined,
  args: z.infer<typeof forkDispatchSchema>,
  dispatch: () => void,
): Promise<void> {
  // Commit the dispatch marker before socket I/O. A recovered worker may
  // claim reissue_pending, while dispatching always remains ambiguous.
  await dispatchSpawnFenced(
    db,
    {
      agentId: args.agentId,
      taskId: args.taskId,
      executionGeneration: args.executionGeneration,
      authority: authority,
      coverageFences: args.coverageFences,
      gitRepoOwner: args.gitRepoOwner,
      repoExpiries: args.repoExpiries,
      expectedSpawnIncarnationId: args.expectedSpawnIncarnationId,
      expectedRuntimeId: args.expectedRuntimeId,
      lockOwners: async (tx) => {
        await assertForkDispatchUnpaused(tx, args);
        const [owned] = await tx
          .update(forkSpawnAttempts)
          .set({
            state: "dispatching",
            repoExpiries: durableExpiries(args.repoExpiries),
          })
          .where(
            and(
              eq(forkSpawnAttempts.attemptId, args.attemptId),
              eq(forkSpawnAttempts.state, "dispatching"),
              eq(forkSpawnAttempts.incarnation, args.expectedSpawnIncarnationId),
              ...(args.claimToken !== null
                ? [
                    sql`${forkSpawnAttempts.claimUntil} > now()`,
                    eq(forkSpawnAttempts.claimToken, args.claimToken),
                  ]
                : []),
            ),
          )
          .returning({ id: forkSpawnAttempts.attemptId });
        if (!owned) throw new SessionSupersededError("Fork dispatch owner changed");
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Direct fork send ownership preserves physical occupancy until authoritative absence evidence.
        await tx
          .update(agents)
          .set({
            processUnconfirmedAt: dbNow(),
            processUnconfirmedIncarnationId: args.expectedSpawnIncarnationId,
          })
          .where(
            and(
              eq(agents.id, args.agentId),
              eq(agents.executionGeneration, args.executionGeneration),
              eq(agents.turnIncarnationId, args.expectedSpawnIncarnationId),
            ),
          );
        await declareTaskEntitySources(tx, args.taskId, ["fork_spawn_attempts", "agents"]);
      },
    },
    () => {
      /* Commit dispatch ownership before the socket send. */
    },
  );
  await dispatchSpawnFenced(
    db,
    {
      agentId: args.agentId,
      taskId: args.taskId,
      executionGeneration: args.executionGeneration,
      authority: authority,
      coverageFences: args.coverageFences,
      gitRepoOwner: args.gitRepoOwner,
      repoExpiries: args.repoExpiries,
      expectedSpawnIncarnationId: args.expectedSpawnIncarnationId,
      expectedRuntimeId: args.expectedRuntimeId,
      lockOwners: async (tx) => {
        await assertForkDispatchUnpaused(tx, args);
        const [owned] = await tx
          .select({ id: forkSpawnAttempts.attemptId })
          .from(forkSpawnAttempts)
          .where(
            and(
              eq(forkSpawnAttempts.attemptId, args.attemptId),
              eq(forkSpawnAttempts.state, "dispatching"),
              eq(forkSpawnAttempts.incarnation, args.expectedSpawnIncarnationId),
              ...(args.claimToken !== null
                ? [
                    sql`${forkSpawnAttempts.claimUntil} > now()`,
                    eq(forkSpawnAttempts.claimToken, args.claimToken),
                  ]
                : []),
            ),
          )
          .for("update");
        if (!owned) throw new SessionSupersededError("Fork dispatch owner changed");
      },
    },
    dispatch,
  );
}
const forkDispatchPolicy = defineDispatchPolicy(
  "fork-spawn",
  forkDispatchSchema,
  async ({ db, authority }, args, dispatch) => {
    if (dispatch) await runForkDispatch(db, authority, args, dispatch);
  },
);

export function executeSpawnWorker(
  opts: ExecuteSpawnWorkerOptions & { runtimeCommandId: WireCommandId },
): Promise<CommandAckMessage>;
export function executeSpawnWorker(opts: ExecuteSpawnWorkerOptions): Promise<void>;
export async function executeSpawnWorker(
  opts: ExecuteSpawnWorkerOptions,
): Promise<CommandAckMessage | void> {
  const attempt = opts.spawnAttempt;
  if (!attempt && (await removalPending(opts.db, opts.coordinatorRuntimeId, opts.workerAgentId))) {
    const decision = await opts.db.transaction((tx) =>
      agentDataLaunchDecision(tx, opts.coordinatorRuntimeId, opts.workerAgentId),
    );
    if (decision.kind !== "clear") {
      throw new AgentDataRemovalPendingError(decision.kind === "failed" ? decision.error : null);
    }
  }
  const checkHost = (host: {
    taskId: string;
    kind: typeof tasks.$inferSelect.kind;
    workflowId: string | null;
  }) => {
    if (isPatHost(host)) throw new McpToolError("PAT hosts cannot run agents");
    if (attempt && attempt.taskId !== host.taskId)
      throw new SessionSupersededError("Spawn task changed");
  };
  if (!attempt || opts.preparedLaunch) {
    const [host] = await opts.db
      .select({ taskId: tasks.id, kind: tasks.kind, workflowId: tasks.workflowId })
      .from(tasks)
      .innerJoin(agents, eq(agents.taskId, tasks.id))
      .where(eq(agents.id, opts.workerAgentId))
      .limit(1);
    if (!host) throw new Error(`agent ${String(opts.workerAgentId)} has no task`);
    checkHost(host);
  }
  if (
    opts.spawnAttempt &&
    (opts.spawnAttempt.agentId !== opts.workerAgentId ||
      opts.spawnAttempt.runtimeId !== opts.coordinatorRuntimeId ||
      opts.spawnAttempt.executionGeneration !== opts.executionGeneration)
  ) {
    throw new Error("runtime_spawn effect owner does not match the requested launch");
  }
  if (
    opts.preparedLaunch &&
    (opts.preparedLaunch.initialPrompt !== opts.initialPrompt ||
      opts.preparedLaunch.sessionId !== opts.sessionId ||
      opts.preparedLaunch.spawnIncarnationId !== opts.spawnIncarnationId)
  ) {
    throw new Error("prepared spawn launch does not match the requested command");
  }
  // Capture the exact relay/local session before preparing or sending the command.
  const authority = opts.authority ?? authorityForRuntime(opts.coordinatorRuntimeId) ?? undefined;
  const launch =
    opts.preparedLaunch ??
    (await prepareAgentLaunch(opts.db, {
      checkHost,
      agentId: opts.workerAgentId,
      executionGeneration: opts.executionGeneration,
      agentConfig: {
        type: opts.adapterType,
        model: opts.model,
        ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      },
      renderPrompt: () => Promise.resolve(opts.initialPrompt),
      preparedPrompt: opts.initialPrompt,
      authority,
      spawnIncarnationId: opts.spawnAttempt?.spawnIncarnationId ?? opts.spawnIncarnationId,
      expectedRuntimeId: opts.spawnAttempt?.runtimeId,
      expectedSpawnIncarnationId: opts.spawnAttempt?.spawnIncarnationId,
    }));
  opts.onPreparedLaunch?.(launch);
  const coverageFences = spawnCoverageFences(opts.gitConfig, opts.linkedRepos);
  const gitRepoOwner = opts.gitConfig ? spawnRepoOwner(opts.gitConfig) : undefined;
  const linkedRepoOwners = opts.linkedRepos?.map(spawnRepoOwner);
  const requireCurrentLinkedSlug = opts.requireCurrentLinkedSlug ?? true;
  const repoExpiries = [
    ...(opts.gitConfig ? [opts.gitConfig] : []),
    ...(opts.linkedRepos ?? []),
  ].map(spawnRepoExpiry);
  const base = resolvePublicOrigin();
  const mcpUrl = `${base}/mcp`;
  const { sealedEnv, modelPolicy, harnessSettings, projectRow } = await withReadConnection(
    opts.db,
    async (db) => {
      const [projectRow] = await db
        .select({
          taskId: tasks.id,
          mcpRevision: allocateMcpRevision,
          managerAuthority: agentManagerAuthoritySql(agents.id),
          taskKind: tasks.kind,
          projectId: tasks.projectId,
          projectSlug: projects.slug,
          harnessSettings: projects.harnessSettings,
          envRows: sealedEnvelopeRowsSql("runtime", opts.coordinatorRuntimeId),
          modelRows: modelCompactionRowsSql(sql`tasks.project_id`),
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(eq(agents.id, opts.workerAgentId))
        .limit(1);
      if (!projectRow) throw new Error(`agent ${opts.workerAgentId} not found`);
      const sealedEnv =
        decodeSealedEnvelopeRows(projectRow.envRows).get(opts.coordinatorRuntimeId) ?? {};
      const modelPolicy = selectModelCompactionPolicy(projectRow.modelRows, opts.model);
      const harnessSettings = resolveHarnessSettings(projectRow.harnessSettings, opts.adapterType);
      return { sealedEnv, modelPolicy, harnessSettings, projectRow };
    },
  );

  const managerAuthority = projectRow.managerAuthority;
  if (!managerAuthority && (opts.linkedRepos?.length ?? 0) > 0) {
    throw new SessionSupersededError("Manager authority changed before linked repository spawn");
  }
  let { mcpConfigRevision, servers: customServers } = await loadAgentMcpConfig(
    opts.db,
    opts.workerAgentId,
    { refreshExpiring: true, revision: projectRow.mcpRevision },
  );

  customServers = await filterMcpServersForRuntime(
    opts.db,
    opts.coordinatorRuntimeId,
    customServers,
  );

  let continueInput = opts.spawnAttempt?.continueInput;
  const sendSpawn = () =>
    sendRuntimeCommand(
      opts.coordinatorRuntimeId,
      spawnAgentCommand({
        agentId: String(opts.workerAgentId),
        taskId: projectRow.taskId,
        executionGeneration: opts.executionGeneration,
        adapterType: opts.adapterType,
        config: {
          model: opts.model,
          effort: opts.effort,
          extraArgs: [],
          env: {
            UNC_MCP_SESSION_TOKEN: opts.mcpSessionToken,
          },
          sealedEnv,
          inactivityIdleSecs: 120,
          autoCompactTokens: modelPolicy.autoCompactTokens,
          guardrailPolicy: launch.guardrailPolicy,
          harnessSettings,
        },
        mcpConfig: {
          mcpConfigRevision,
          servers: {
            unc: {
              url: mcpUrl,
              headers: { Authorization: `Bearer ${opts.mcpSessionToken}` },
            },
            ...customServers,
          },
        },
        gitConfig: opts.gitConfig ?? null,
        linkedRepos: opts.linkedRepos,
        projectSlug: projectRow.projectSlug,
        files: [
          wireframeAgentSchemaFile(projectRow.projectSlug),
          ...(managerAuthority ? [loopAgentSchemaFile(projectRow.projectSlug)] : []),
        ],
        initialPrompt: launch.initialPrompt,
        sessionId: launch.sessionId,
        sessionResumePolicy:
          opts.gitConfig?.legacyPark?.localBranch && launch.sessionId
            ? "required"
            : launch.sessionResumePolicy,
        forkFrom: opts.forkFrom,
        spawnIncarnationId: launch.spawnIncarnationId,
        continueInput,
      }),
      undefined,
      authority,
      opts.spawnAttempt?.commandId ?? opts.runtimeCommandId,
      opts.beforeSpawnDispatch,
      opts.spawnDispatchFenceForLaunch
        ? Object.assign(
            (dispatch: () => void) =>
              opts.spawnDispatchFenceForLaunch?.(dispatch, {
                ...launch,
                coverageFences,
                repoExpiries,
                gitRepoOwner,
                linkedRepoOwners,
                requireCurrentLinkedSlug,
              }) ?? Promise.resolve(),
            {
              policy: opts.spawnDispatchPolicyForLaunch?.({
                ...launch,
                coverageFences,
                repoExpiries,
                gitRepoOwner,
                linkedRepoOwners,
                requireCurrentLinkedSlug,
              }),
            },
          )
        : opts.spawnDispatchFence
          ? Object.assign(
              (dispatch: () => void) =>
                opts.spawnDispatchFence?.(dispatch, coverageFences) ?? Promise.resolve(),
              {
                policy: opts.spawnDispatchPolicyForLaunch?.({
                  ...launch,
                  coverageFences,
                  repoExpiries,
                  gitRepoOwner,
                  linkedRepoOwners,
                  requireCurrentLinkedSlug,
                }),
              },
            )
          : Object.assign(
              (dispatch: () => void) =>
                dispatchSpawnFenced(
                  opts.db,
                  {
                    agentId: opts.workerAgentId,
                    taskId: projectRow.taskId,
                    executionGeneration: opts.executionGeneration,
                    expectedRuntimeId: opts.coordinatorRuntimeId,
                    expectedSpawnIncarnationId: spawnCredentialAccounts(repoExpiries).length
                      ? launch.spawnIncarnationId
                      : undefined,
                    repoExpiries,
                    expectedManagerAuthority: launch.fingerprint.audience === "manager",
                    gitRepoOwner,
                    linkedRepoOwners,
                    requireCurrentLinkedSlug,
                    authority,
                    coverageFences,
                  },
                  dispatch,
                ),
              {
                policy: spawnOwnerPolicy.descriptor({
                  agentId: opts.workerAgentId,
                  taskId: projectRow.taskId,
                  executionGeneration: opts.executionGeneration,
                  expectedRuntimeId: opts.coordinatorRuntimeId,
                  expectedSpawnIncarnationId: spawnCredentialAccounts(repoExpiries).length
                    ? launch.spawnIncarnationId
                    : undefined,
                  repoExpiries,
                  expectedManagerAuthority: launch.fingerprint.audience === "manager",
                  gitRepoOwner,
                  linkedRepoOwners,
                  requireCurrentLinkedSlug,
                  coverageFences,
                }),
              },
            ),
      ...(hasStdioMcpServers(customServers) ? ([MCP_STDIO_CAPABILITY] as const) : []),
    );
  // An exact socket refusal proves a feature unavailable even if the durable
  // handshake snapshot is still catching up. Each refused optional feature is
  // dropped once and the spawn resent; a refusal naming none left is final.
  let ack: Awaited<ReturnType<typeof sendRuntimeCommand>> | undefined;
  while (ack === undefined) {
    try {
      ack = await sendSpawn();
    } catch (error) {
      const refused = error instanceof Error ? capabilityRefusal(error) : [];
      const dropStdio = refused.includes(MCP_STDIO_CAPABILITY) && hasStdioMcpServers(customServers);
      const dropContinue =
        refused.includes(SPAWN_CONTINUE_INPUT_CAPABILITY) && continueInput !== undefined;
      if (!dropStdio && !dropContinue) throw error;
      if (dropStdio) {
        // Rebuild authority before degrading.
        const rebuilt = await loadAgentMcpConfig(opts.db, opts.workerAgentId, {
          refreshExpiring: true,
        });
        mcpConfigRevision = rebuilt.mcpConfigRevision;
        customServers = filterMcpServersForCapabilities(rebuilt.servers, []);
      }
      if (dropContinue) continueInput = undefined;
    }
  }

  if (ack.accepted && authority) {
    try {
      // Reservation evidence only: pending input waits for the committed
      // AgentSpawned, whose post-commit drain sends it.
      await recordAcceptedSpawnReservation(opts.db, authority, {
        taskId: projectRow.taskId,
        agentId: opts.workerAgentId,
        runtimeId: opts.coordinatorRuntimeId,
        executionGeneration: opts.executionGeneration,
        spawnIncarnationId: launch.spawnIncarnationId,
      });
    } catch (error) {
      // Accepted transport cannot become a spawn rejection because a follow-up failed.
      console.warn(
        `[lifecycle] accepted spawn reservation agent ${String(opts.workerAgentId)}:`,
        error,
      );
    }
  }
  return ack;
}

/** Coverage fences of every credential a spawn carries, in payload order. */
function spawnCoverageFences(
  gitConfig: GitConfigInput | null | undefined,
  linkedRepos: readonly LinkedRepoInput[] | undefined,
): CoverageFence[] {
  return [
    gitConfig?.coverageFence,
    ...(linkedRepos ?? []).map((repo) => repo.coverageFence),
  ].filter((fence): fence is CoverageFence => fence != null);
}

/**
 * Resolves the effort to actually spawn with: `agentConfig.effort` if the
 * matched adapter+model on `availableAdapters` still lists it among its
 * supported `efforts`, otherwise `undefined` (dropped — no flag is sent, so
 * the CLI adapter's own default wins). An out-of-range effort is never a
 * hard failure on its own — only adapter/model availability blocks a spawn
 * (see the adjacent `adapterAvailable`/`modelAvailable` checks at each call
 * site). Effort is looked up independently of whether the model even exists
 * on this runtime — callers already validate that separately.
 */
export function resolveSpawnEffort(
  agentConfig: { type: RuntimeAdapterType; model: string; effort?: string },
  availableAdapters: readonly RuntimeAdapterEntry[],
): string | undefined {
  if (!agentConfig.effort) return undefined;
  for (const a of availableAdapters) {
    if (a.id !== agentConfig.type) continue;
    const m = a.models.find((mm) => mm.id === agentConfig.model);
    if (m?.efforts?.includes(agentConfig.effort)) return agentConfig.effort;
  }
  return undefined;
}

/**
 * Up-front config availability check for fork operations. Resolves the task's
 * pinned runtime and verifies that the given agentConfig's adapter and model
 * are available, throwing McpToolError on failure with zero side effects.
 *
 * Separate from claimForkAgentSpawn's own per-fork validation (which remains the
 * authoritative defense) — this is called before any rows are inserted so an
 * unavailable adapter/model is caught without partial state.
 */
export async function assertForkConfigAvailable(
  db: AppDb | Tx,
  task: TaskPlacement,
  agentConfig: (typeof agents.$inferSelect)["agentConfig"],
): Promise<void> {
  const rt = await resolveTaskRuntime(db, task);

  let adapterAvailable = false;
  let modelAvailable = false;
  for (const a of rt.availableAdapters as readonly RuntimeAdapterEntry[]) {
    if (a.id === agentConfig.type) {
      adapterAvailable = true;
      if (a.models.some((m) => m.id === agentConfig.model)) modelAvailable = true;
    }
  }
  if (!adapterAvailable) {
    throw new McpToolError(
      `adapter "${agentConfig.type}" is not available on runtime "${rt.name}"`,
    );
  }
  if (!modelAvailable) {
    throw new McpToolError(
      `model "${agentConfig.model}" is not available for adapter "${agentConfig.type}" on runtime "${rt.name}"`,
    );
  }
}

/**
 * A durable fork claim under the `fork_agent` fence. Admitted claims can
 * dispatch once that fence commits; waiting claims belong to the admission job.
 * `attemptId` is persisted on the row as
 * `forkCleanupAttemptId` with the claim. ActiveAgents finishes exact captured
 * forks and records unresolved dispatching or failed attempts as failed forks.
 */
export interface ForkAgentSpawnClaim {
  waitingForSlot: boolean;
  slotWaitMessage: string | null;
  fork: typeof agents.$inferSelect;
  task: typeof tasks.$inferSelect;
  project: typeof projects.$inferSelect;
  runtime: Awaited<ReturnType<typeof resolveTaskRuntime>>;
  /** Session that owns the spawn send; null only for a runtime without a durable session. */
  authority: SessionAuthority | null;
  executionTarget: Awaited<ReturnType<typeof resolveStoredAgentExecutionTarget>>;
  branchName: string;
  sourceAgentId: number;
  sourceSessionId: string;
  attemptId: string;
  rootAttemptId: string;
  runtimeCommandId: WireCommandId;
  spawnIncarnationId: string;
  captureId: string | null;
  reuseCapture: boolean;
  claimToken: string | null;
  beforeAdmission: Pick<
    typeof agents.$inferSelect,
    | "state"
    | "runningSince"
    | "stoppedAt"
    | "shutdownRequestedAt"
    | "dreamingRequestedAt"
    | "dreamingQueuedAt"
    | "retryNotBefore"
    | "retryReason"
    | "intentionalStopAt"
    | "stopReason"
    | "runtimeSpawnAcceptedIncarnationId"
    | "runtimeSpawnAcceptedConnectionSeq"
    | "runtimeSpawnTerminalIncarnationId"
  >;
}

type ForkCaptureOutcome =
  | { kind: "captured" }
  | { kind: "failed"; error: Error }
  | { kind: "stale" };

/** A dispatched fork whose context capture has not been awaited yet. */
export interface ForkAgentSpawnInFlight {
  claim: ForkAgentSpawnClaim;
  /** Never rejects. */
  outcome: Promise<ForkCaptureOutcome>;
}

/**
 * Persist an exact fork owner and admit its slot requirement under the runtime
 * lock, before task/agent ownership. A decline keeps the destination unknown.
 * No runtime I/O runs here: the claim commits before SpawnAgent so runtime
 * signals and the fork's MCP calls can find their durable owner.
 */
export async function claimForkAgentSpawn(
  db: AppDbOrTx,
  opts: {
    forkAgentId: number;
    source?: typeof agents.$inferSelect;
    reissue?: typeof forkSpawnAttempts.$inferSelect;
    attempt?: typeof forkSpawnAttempts.$inferSelect;
    batchId?: string;
    reserveSource?: (tx: AppDbOrTx, attemptId: string) => Promise<void>;
    preadmitted?: boolean;
  },
): Promise<ForkAgentSpawnClaim | "stale"> {
  if ("$client" in db) {
    const [target] = await db
      .select({ taskId: agents.taskId })
      .from(agents)
      .where(eq(agents.id, opts.forkAgentId));
    const [task] = target ? await db.select().from(tasks).where(eq(tasks.id, target.taskId)) : [];
    if (!task) throw new McpToolError("task not found");
    const runtime = await resolveLiveTaskRuntime(db, task);
    return db.transaction(async (tx) => {
      if (!(await lockRuntimeCapacity(tx, runtime.id))) return "stale";
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
      return claimForkAgentSpawn(tx, opts);
    });
  }
  const { forkAgentId, source } = opts;
  const existing = opts.attempt ?? opts.reissue;
  const reissue = existing?.reissued ? existing : undefined;
  if (!source && !reissue) throw new McpToolError("fork source absent");
  const [lockedSource] = reissue
    ? []
    : await db
        .select()
        .from(agents)
        .where(and(eq(agents.id, source?.id ?? -1), eq(agents.taskId, source?.taskId ?? "")))
        .for("share");
  if (lockedSource && !(await forkSourceCheckoutAvailable(db, lockedSource, existing)))
    throw new McpToolError(FORK_FAILURE_REASONS.sourceRemovalPending);
  const currentSource = reissue
    ? { sessionId: reissue.sourceSessionId, sessionProvisional: false }
    : lockedSource;
  if (
    !currentSource?.sessionId ||
    (!reissue && currentSource.sessionId !== source?.sessionId) ||
    currentSource.sessionProvisional
  ) {
    throw new McpToolError("source agent session is not resumable yet");
  }

  const forkRows = await db.select().from(agents).where(eq(agents.id, forkAgentId)).limit(1);
  const fork = forkRows[0];
  if (!fork) throw new McpToolError("fork agent not found");
  if (await readTaskExecutionPaused(db, { taskId: fork.taskId, agentId: fork.id })) return "stale";
  if (existing) {
    const [fresh] = await db
      .select({ state: forkSpawnAttempts.state })
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, existing.attemptId));
    if (fresh?.state === "cancelled") return "stale";
  }
  if (
    existing &&
    (fork.executionGeneration !== existing.generation ||
      fork.turnIncarnationId !== existing.incarnation ||
      fork.pid !== null ||
      fork.intentionalStopAt !== null)
  )
    return "stale";

  const taskRows = await db.select().from(tasks).where(eq(tasks.id, fork.taskId)).limit(1);
  const task = taskRows[0];
  if (!task) throw new McpToolError("task not found");
  if (isPatHost(task)) throw new McpToolError("PAT hosts cannot run agents");
  // Cheap pre-check so the ordinary case fails fast with a readable message
  // before any runtime work. The binding check runs under the task row lock in
  // `transitionAgentToLiveAtomically`.
  if (task.errorArchivedAt !== null) {
    throw new McpToolError("task was archived after it failed; duplicate it to continue");
  }

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .limit(1);
  const project = projectRows[0];
  if (!project) throw new McpToolError("project not found");
  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Execution target resolution reads the DB-only transaction surface.
  const executionTarget = await resolveStoredAgentExecutionTarget(db as unknown as AppDb, fork);

  // Forks must share the source's pinned runtime so they access the same bare
  // clone — coordinator → worker branch integration depends on this.
  const rt = await resolveLiveTaskRuntime(db, task);
  if (source && source.runtimeId !== rt.id)
    throw new McpToolError("fork source is not on the task runtime");
  // Same session rule as respawnAgent: the socket session that exists now
  // must still hold the runtime when SpawnAgent leaves.
  const authority = rt.activeConnectionId ? authorityForRuntime(rt.id) : null;
  if (rt.activeConnectionId && !authority) return "stale";

  // Validate adapter+model (parity with respawnAgent).
  let adapterAvailable = false;
  let modelAvailable = false;
  for (const a of rt.availableAdapters as readonly RuntimeAdapterEntry[]) {
    if (a.id === fork.agentConfig.type) {
      adapterAvailable = true;
      if (a.models.some((m) => m.id === fork.agentConfig.model)) modelAvailable = true;
    }
  }
  if (!adapterAvailable) {
    throw new McpToolError(
      `adapter "${fork.agentConfig.type}" is not available on runtime "${rt.name}" — fork "${fork.wireName}" cannot be spawned`,
    );
  }
  if (!modelAvailable) {
    throw new McpToolError(
      `model "${fork.agentConfig.model}" is not available for adapter "${fork.agentConfig.type}" on runtime "${rt.name}" — fork "${fork.wireName}" cannot be spawned`,
    );
  }

  const branchName = existing
    ? fork.branchName
    : executionTarget.snapshot.readOnly
      ? ""
      : await agentBranchName(db, task, fork.wireName, "", project.branchNameTemplate);
  const attemptId = existing?.attemptId ?? crypto.randomUUID();
  const spawnIncarnationId = existing?.incarnation ?? crypto.randomUUID();
  const runtimeCommandId = existing
    ? wireCommandId(existing.runtimeCommandId)
    : derivedWireCommandId(`fork-spawn:${attemptId}`);
  const captureId = existing?.captureId ?? (fork.agentConfig.type === "claude" ? attemptId : null);
  if (existing && rt.id !== existing.runtimeId)
    throw new McpToolError("fork runtime changed before capture");
  if (reissue && !reissue.captureId)
    throw new McpToolError("retained fork capture is not available on the runtime");

  const lockedRuntime = await lockRuntimeCapacity(db, rt.id);
  if (!lockedRuntime) return "stale";
  await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
  const [forkState] = await db
    .select()
    .from(taskStateRows)
    .where(eq(taskStateRows.taskId, task.id));
  if (!forkState || forkState.phase === "closed" || forkState.assessMode === "dormant")
    throw new McpToolError("cannot fork on a closed or dormant task");
  await db.select({ id: agents.id }).from(agents).where(eq(agents.id, fork.id)).for("update");
  const removal = await agentDataLaunchDecision(db, rt.id, fork.id);
  if (removal.kind === "failed") throw new AgentDataRemovalPendingError(removal.error);
  const now = await taskStateDbNow(db);
  if (!existing) {
    await db.insert(forkSpawnAttempts).values({
      attemptId,
      rootAttemptId: attemptId,
      batchId: opts.batchId,
      demandAt: now,
      demandOrderId: attemptId,
      captureId,
      taskId: task.id,
      agentId: fork.id,
      runtimeId: rt.id,
      generation: fork.executionGeneration,
      incarnation: spawnIncarnationId,
      sourceSessionId: currentSource.sessionId,
      sourceAgentId: source?.id ?? -1,
      runtimeCommandId,
      repoExpiries: [],
      state: "waiting_slot",
      dueAt: now,
    });
  }
  // The exact fork owner is durable before assignment queueing can request an ordinary start.
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Fork claim holds runtime then task and destination generation ownership.
  await db
    .update(agents)
    .set({
      runtimeId: rt.id,
      branchName,
      turnIncarnationId: spawnIncarnationId,
      forkCleanupAttemptId: attemptId,
      ...clearResourceUsageOnProcessChange({ turnIncarnationId: spawnIncarnationId }),
    })
    .where(and(eq(agents.id, fork.id), eq(agents.executionGeneration, fork.executionGeneration)));
  const [requirement] = await db
    .select({ slots: runtimeForkSlotRequirementSql(sql`fork_spawn_attempts`).mapWith(Number) })
    .from(forkSpawnAttempts)
    .where(eq(forkSpawnAttempts.attemptId, attemptId));
  if (!requirement) return "stale";
  const admitted =
    removal.kind === "clear" &&
    (opts.preadmitted === true ||
      (await admitRuntimeSlots(db, {
        runtime: lockedRuntime,
        candidate: {
          demandAt: sql`(SELECT demand_at FROM fork_spawn_attempts WHERE attempt_id=${attemptId})`,
          demandOrderId: sql`(SELECT coalesce(demand_order_id,attempt_id) FROM fork_spawn_attempts WHERE attempt_id=${attemptId})`,
        },
        requiredSlots: requirement.slots,
        now,
      })));
  if (admitted && requirement.slots === 2) {
    if (!opts.reserveSource) throw new McpToolError("fork source wake owner absent");
    await opts.reserveSource(db, attemptId);
  }
  await db
    .update(forkSpawnAttempts)
    .set({
      state: admitted
        ? "dispatching"
        : removal.kind === "wait" && reissue
          ? "reissue_pending"
          : "waiting_slot",
      dueAt: admitted
        ? null
        : removal.kind === "wait"
          ? removal.until
          : new Date(now.getTime() + 30_000),
    })
    .where(eq(forkSpawnAttempts.attemptId, attemptId));
  // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- The runtime admission and exact fork reservation commit in this task owner transaction.
  const [forkClaimed] = await db
    .update(agents)
    .set({
      forkCleanupAttemptId: attemptId,
      ...(admitted
        ? {
            state: "working" as const,
            ...clearedSpawnReservationValues,
            shutdownRequestedAt: null,
            dreamingRequestedAt: null,
            dreamingQueuedAt: null,
            ...CLEARED_RETRY_MARKER,
            ...CLEARED_INTENTIONAL_STOP,
            ...stoppedAtFor("working"),
            ...runningTimeFor("working"),
          }
        : {}),
    })
    .where(
      and(
        eq(agents.id, fork.id),
        eq(agents.executionGeneration, fork.executionGeneration),
        eq(agents.turnIncarnationId, spawnIncarnationId),
      ),
    )
    .returning();
  await declareTaskEntitySources(db, task.id, ["fork_spawn_attempts", "agents"]);
  if (!forkClaimed) return "stale";

  return {
    waitingForSlot: !admitted,
    slotWaitMessage: admitted
      ? null
      : removal.kind === "wait"
        ? "waiting for agent data removal"
        : requirement.slots > runtimeAgentCapacity(lockedRuntime)
          ? `fork needs ${String(requirement.slots)} agent slots on ${rt.name} (limit ${String(runtimeAgentCapacity(lockedRuntime))})`
          : "waiting for a free agent slot",
    fork: forkClaimed,
    task,
    project,
    runtime: rt,
    authority,
    executionTarget,
    branchName,
    sourceAgentId: reissue?.sourceAgentId ?? source?.id ?? -1,
    sourceSessionId: existing?.sourceSessionId ?? currentSource.sessionId,
    attemptId,
    rootAttemptId: existing?.rootAttemptId ?? attemptId,
    runtimeCommandId,
    spawnIncarnationId,
    captureId,
    reuseCapture: reissue !== undefined,
    claimToken: existing?.claimToken ?? null,
    beforeAdmission: {
      state: fork.state,
      runningSince: fork.runningSince,
      stoppedAt: fork.stoppedAt,
      shutdownRequestedAt: fork.shutdownRequestedAt,
      dreamingRequestedAt: fork.dreamingRequestedAt,
      dreamingQueuedAt: fork.dreamingQueuedAt,
      retryNotBefore: fork.retryNotBefore,
      retryReason: fork.retryReason,
      intentionalStopAt: fork.intentionalStopAt,
      stopReason: fork.stopReason,
      runtimeSpawnAcceptedIncarnationId: fork.runtimeSpawnAcceptedIncarnationId,
      runtimeSpawnAcceptedConnectionSeq: fork.runtimeSpawnAcceptedConnectionSeq,
      runtimeSpawnTerminalIncarnationId: fork.runtimeSpawnTerminalIncarnationId,
    },
  };
}

async function forkSettlementDeferred(
  db: AppDbOrTx,
  claim: ForkAgentSpawnClaim,
): Promise<"cancelled" | "paused" | null> {
  const [attempt] = await db
    .select({ state: forkSpawnAttempts.state })
    .from(forkSpawnAttempts)
    .where(eq(forkSpawnAttempts.attemptId, claim.attemptId));
  if (attempt?.state === "cancelled") return "cancelled";
  if (
    (await readTaskExecutionPaused(db, { taskId: claim.task.id, agentId: claim.fork.id })) ||
    (await findTaskPauseStop(db, {
      agentId: claim.fork.id,
      runtimeId: claim.runtime.id,
      executionGeneration: claim.fork.executionGeneration,
      spawnIncarnationId: claim.spawnIncarnationId,
    }))
  )
    return "paused";
  return null;
}

/**
 * Send `SpawnAgent` with `forkFrom` for a committed claim. Root handle only, and
 * never under a transaction: the returned outcome resolves when the runtime's
 * `ForkContextCaptured` signal arrives, and that handler locks the runtime row.
 * A dispatch error does not throw; it settles the outcome as failed so
 * {@link settleForkAgentSpawn} runs the one cleanup path.
 */
export async function dispatchForkAgentSpawn(
  db: AppDb,
  claim: ForkAgentSpawnClaim,
): Promise<ForkAgentSpawnInFlight> {
  if (claim.waitingForSlot) throw new McpToolError("fork is waiting for a free agent slot");
  const { fork, task, project, runtime: rt, executionTarget, attemptId } = claim;
  if (await forkSettlementDeferred(db, claim))
    return { claim, outcome: Promise.resolve({ kind: "stale" }) };
  const deadline = Date.now() + FORK_CONTEXT_TIMEOUT_MS;
  const captureOwner = {
    attemptId,
    taskId: task.id,
    runtimeId: rt.id,
    agentId: fork.id,
    generation: fork.executionGeneration,
    incarnation: claim.spawnIncarnationId,
  };
  const hint = registerForkContextHint(captureOwner);
  // A busy lock ends the preparation and the fence early, and the fork is queued again.
  const spawnDb = withLimitedLockWaits(db);
  const witness = createSendWitness();
  const waitForCapture = () =>
    waitForForkContext(db, captureOwner, hint.settled, deadline)
      .then(
        (): ForkCaptureOutcome => ({ kind: "captured" }),
        (error: Error): ForkCaptureOutcome => ({ kind: "failed", error }),
      )
      .finally(() => {
        hint.release();
      });

  try {
    await withUnsentDispatchContention(
      "fork preparation",
      async () => {
        const token = await signMcpJwt(
          {
            sub: fork.wireName,
            task: formatTaskSessionClaim(task.number),
            projectId: project.id,
            role: "worker",
            executionGeneration: fork.executionGeneration,
          },
          getMcpJwtSecret(),
        );

        const taskUserRows = await spawnDb
          .select()
          .from(users)
          .where(eq(users.id, task.createdBy))
          .limit(1);
        const taskUser = taskUserRows[0];

        // System prompt only — the assignment is already queued and drains on first idle.
        const initialPrompt = await buildInitialPrompt(spawnDb, {
          taskId: task.id,
          projectId: project.id,
          roleId: fork.roleId,
          adapterType: fork.agentConfig.type,
          model: fork.agentConfig.model,
          executionTarget,
          wireName: fork.wireName,
        });

        let renew;
        if (claim.reuseCapture && executionTarget.pinnedRepository) {
          const [original] = await spawnDb
            .select()
            .from(forkSpawnAttempts)
            .where(
              and(
                eq(forkSpawnAttempts.attemptId, claim.rootAttemptId),
                eq(forkSpawnAttempts.rootAttemptId, claim.rootAttemptId),
                eq(forkSpawnAttempts.taskId, task.id),
                eq(forkSpawnAttempts.agentId, fork.id),
                eq(forkSpawnAttempts.runtimeId, rt.id),
                eq(forkSpawnAttempts.generation, fork.executionGeneration),
                eq(forkSpawnAttempts.sourceSessionId, claim.sourceSessionId),
                eq(forkSpawnAttempts.state, "superseded"),
                eq(forkSpawnAttempts.reissued, true),
              ),
            );
          const [expiry] = original?.repoExpiries ?? [];
          if (
            original?.repoExpiries.length !== 1 ||
            !expiry ||
            original.captureId !== claim.captureId ||
            original.incarnation === claim.spawnIncarnationId
          )
            throw new SessionSupersededError("Original fork credential evidence is missing");
          renew = restoreSpawnRepoCredential(executionTarget, expiry);
        }

        await executeSpawnWorker({
          db: spawnDb,
          coordinatorRuntimeId: rt.id,
          workerAgentId: fork.id,
          executionGeneration: fork.executionGeneration,
          initialPrompt,
          mcpSessionToken: token,
          adapterType: fork.agentConfig.type,
          model: fork.agentConfig.model,
          effort: resolveSpawnEffort(fork.agentConfig, rt.availableAdapters),
          sessionId: fork.sessionId ?? undefined,
          // forkFrom.agentId mirrors what spawnAgentCommand uses for agentId: String(source.id)
          forkFrom: {
            sessionId: claim.sourceSessionId,
            agentId: String(claim.sourceAgentId),
            attemptId,
            ...(claim.captureId === null
              ? {}
              : { captureId: claim.captureId, reuseCapture: claim.reuseCapture }),
          },
          runtimeCommandId: claim.runtimeCommandId,
          spawnIncarnationId: claim.spawnIncarnationId,
          gitConfig: await buildExecutionSpawnGitConfig(spawnDb, executionTarget, {
            worktree: (repo) => ({
              type: "Branch",
              parentBranch: taskBaseBranch(task, repo),
              branch: claim.branchName,
            }),
            user: taskUser,
            wireName: fork.wireName,
            fresh: claim.reuseCapture,
            renew,
          }),
          autoResumeOnQuota: project.autoResumeOnQuota,
          authority: claim.authority ?? undefined,
          spawnDispatchPolicyForLaunch: (launch) => {
            // From here on only the fence, on either replica, can prove that nothing was sent.
            witness.sendStarted = true;
            return forkDispatchPolicy.descriptor({
              agentId: fork.id,
              taskId: task.id,
              executionGeneration: fork.executionGeneration,
              expectedRuntimeId: rt.id,
              expectedSpawnIncarnationId: launch.spawnIncarnationId,
              coverageFences: [...(launch.coverageFences ?? [])],
              repoExpiries: launch.repoExpiries ?? [],
              gitRepoOwner: launch.gitRepoOwner,
              attemptId,
              sourceSessionId: claim.sourceSessionId,
              reuseCapture: claim.reuseCapture,
              claimToken: claim.claimToken,
            });
          },
          spawnDispatchFenceForLaunch: (dispatch, launch) =>
            runForkDispatch(
              spawnDb,
              claim.authority ?? undefined,
              {
                agentId: fork.id,
                taskId: task.id,
                executionGeneration: fork.executionGeneration,
                expectedRuntimeId: rt.id,
                expectedSpawnIncarnationId: launch.spawnIncarnationId,
                coverageFences: [...(launch.coverageFences ?? [])],
                repoExpiries: launch.repoExpiries ?? [],
                gitRepoOwner: launch.gitRepoOwner,
                attemptId,
                sourceSessionId: claim.sourceSessionId,
                reuseCapture: claim.reuseCapture,
                claimToken: claim.claimToken,
              },
              dispatch,
            ),
        });
      },
      undefined,
      witness,
    );
    const verification = await verifySpawnExecutionGeneration(db, {
      agentId: fork.id,
      runtimeId: rt.id,
      generation: fork.executionGeneration,
      spawnIncarnationId: claim.spawnIncarnationId,
      snapshot: executionTarget.snapshot,
    });
    if (verification === "stale") {
      await rejectForkContext(db, captureOwner, "fork spawn was superseded");
      hint.release();
      return { claim, outcome: Promise.resolve({ kind: "stale" }) };
    }
    return { claim, outcome: waitForCapture() };
  } catch (err) {
    hint.release();
    const busy = err instanceof UnsentDispatchContentionError;
    if (busy || isAgentDataRemovalPendingError(err)) {
      const queuedOutcome = await commitOptionalTaskCardMutation(
        db,
        {
          taskId: task.id,
          writerKind: "agent",
          signals: [{ tag: "agentChanged" }],
        },
        async (tx) => {
          const [owner] = await tx
            .select({ id: agents.id, unconfirmed: agents.processUnconfirmedIncarnationId })
            .from(agents)
            .where(
              and(
                eq(agents.id, fork.id),
                eq(agents.runtimeId, rt.id),
                eq(agents.executionGeneration, fork.executionGeneration),
                eq(agents.turnIncarnationId, claim.spawnIncarnationId),
                isNull(agents.pid),
              ),
            )
            .for("update");
          if (!owner) return { changed: false, value: undefined };
          const removal = await agentDataLaunchDecision(tx, rt.id, fork.id);
          if (removal.kind === "failed")
            return { changed: false, value: new AgentDataRemovalPendingError(removal.error) };
          const [queued] = await tx
            .update(forkSpawnAttempts)
            .set({
              state: claim.reuseCapture ? "reissue_pending" : "waiting_slot",
              dueAt:
                removal.kind === "wait"
                  ? removal.until
                  : busy
                    ? dbNowPlus(sql`${contentionDelayMs()}::int * interval '1 millisecond'`)
                    : dbNow(),
            })
            .where(
              and(
                eq(forkSpawnAttempts.attemptId, attemptId),
                eq(forkSpawnAttempts.state, "dispatching"),
                eq(forkSpawnAttempts.incarnation, claim.spawnIncarnationId),
              ),
            )
            .returning({ id: forkSpawnAttempts.attemptId });
          if (!queued) return { changed: false, value: undefined };
          await tx
            .update(agents)
            .set({
              ...claim.beforeAdmission,
              // Nothing was sent, so the marker that the first fence committed for this start is void.
              ...(owner.unconfirmed === claim.spawnIncarnationId
                ? { processUnconfirmedAt: null, processUnconfirmedIncarnationId: null }
                : {}),
            })
            .where(eq(agents.id, owner.id));
          await declareTaskEntitySources(tx, task.id, ["agents", "fork_spawn_attempts"]);
          return { changed: true, value: undefined };
        },
      );
      if (busy && queuedOutcome.changed)
        console.warn("[fork-spawn] contention_waiting", {
          attemptId,
          agentId: fork.id,
          site: err.site,
          contentionKind: err.contentionKind,
        });
      if (!queuedOutcome.value) return { claim, outcome: Promise.resolve({ kind: "stale" }) };
      await rejectForkContext(db, captureOwner, queuedOutcome.value.message);
      return { claim, outcome: Promise.resolve({ kind: "failed", error: queuedOutcome.value }) };
    }
    await rejectForkContext(db, captureOwner, err instanceof Error ? err.message : String(err));
    return {
      claim,
      outcome: Promise.resolve({
        kind: "failed",
        error: err instanceof Error ? err : new Error(String(err)),
      }),
    };
  }
}

/**
 * Finish the durable fork setup. Recorded capture proves success while the
 * same task, runtime and generation still own the fork. Without capture,
 * abandon a superseded launch or end the exact failed attempt with removal.
 */
export async function settleForkAgentSpawn(
  db: AppDb,
  inFlight: ForkAgentSpawnInFlight,
): Promise<"spawned" | "stale" | "cancelled" | "paused" | "queued"> {
  const { fork, task, runtime: rt, attemptId } = inFlight.claim;
  const outcome = await inFlight.outcome;
  const { value: capture } = await commitOptionalTaskCardMutation<
    | "spawned"
    | "cancelled"
    | "paused"
    | { attemptState: (typeof forkSpawnAttempts.$inferSelect)["state"] | undefined }
  >(
    db,
    {
      taskId: task.id,
      projectId: task.projectId,
      writerKind: "agent",
      signals: [{ tag: "agentChanged" }],
    },
    async (tx) => {
      const [owner] = await tx
        .select({
          id: agents.id,
          runtimeId: agents.runtimeId,
          executionGeneration: agents.executionGeneration,
          intentionalStopAt: agents.intentionalStopAt,
          forkCleanupAttemptId: agents.forkCleanupAttemptId,
          turnIncarnationId: agents.turnIncarnationId,
        })
        .from(agents)
        .where(and(eq(agents.id, fork.id), eq(agents.taskId, task.id)))
        .for("update");
      const held = await forkSettlementDeferred(tx, inFlight.claim);
      if (held) return { changed: false, value: held };
      const [attempt] = await tx
        .select({ state: forkSpawnAttempts.state })
        .from(forkSpawnAttempts)
        .where(
          and(
            eq(forkSpawnAttempts.attemptId, attemptId),
            eq(forkSpawnAttempts.agentId, fork.id),
            eq(forkSpawnAttempts.taskId, task.id),
            eq(forkSpawnAttempts.runtimeId, rt.id),
            eq(forkSpawnAttempts.generation, fork.executionGeneration),
            eq(forkSpawnAttempts.incarnation, inFlight.claim.spawnIncarnationId),
          ),
        )
        .for("update");
      if (
        attempt?.state !== "captured" ||
        !owner ||
        owner.runtimeId !== rt.id ||
        owner.executionGeneration !== fork.executionGeneration ||
        owner.intentionalStopAt !== null
      ) {
        return {
          changed: false,
          value: { attemptState: attempt?.state },
        };
      }
      if (owner.forkCleanupAttemptId === null) return { changed: false, value: "spawned" };
      if (
        owner.forkCleanupAttemptId !== attemptId ||
        owner.turnIncarnationId !== inFlight.claim.spawnIncarnationId
      ) {
        return {
          changed: false,
          value: { attemptState: attempt.state },
        };
      }
      await tx.update(agents).set({ forkCleanupAttemptId: null }).where(eq(agents.id, owner.id));
      return { changed: true, value: "spawned" };
    },
  );
  if (capture === "spawned") {
    if (task.runtimeId !== rt.id) await pinTaskRuntime(db, task.id, rt.id);
    return "spawned";
  }
  if (typeof capture === "string") return capture;
  if (capture.attemptState === "superseded") return "spawned";
  if (capture.attemptState === "waiting_slot" || capture.attemptState === "reissue_pending")
    return "queued";

  if (outcome.kind === "stale") {
    return db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, task.id)).for(TASK_ROW_LOCK);
      await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, fork.id)).for("update");
      const held = await forkSettlementDeferred(tx, inFlight.claim);
      if (held) return held;
      await tx
        .update(agents)
        .set({ forkCleanupAttemptId: null })
        .where(and(eq(agents.id, fork.id), eq(agents.forkCleanupAttemptId, attemptId)));
      await tx
        .update(forkSpawnAttempts)
        .set({ state: "failed", dueAt: null, claimToken: null, claimUntil: null })
        .where(
          and(
            eq(forkSpawnAttempts.attemptId, attemptId),
            eq(forkSpawnAttempts.state, "dispatching"),
          ),
        );
      await declareTaskEntitySources(tx, task.id, ["fork_spawn_attempts", "agents"]);
      return "stale" as const;
    });
  }

  if (outcome.kind === "captured") {
    throw new McpToolError("fork was stopped during setup");
  }

  // A repository that nothing can clone or push leaves the same marker and
  // repair copy on the fork that a failed spawn leaves on any other agent.
  const blockedByRemoval = isAgentDataRemovalPendingError(outcome.error);
  const marker = blockedByRemoval
    ? { errorType: "spawn_failed" as const, message: outcome.error.message }
    : spawnFailureMarker(outcome.error);
  let markerEvent: Awaited<ReturnType<typeof insertSpawnFailureMarkerEvent>> | undefined;
  const { value: failure } = await commitOptionalTaskCardMutation(
    db,
    {
      taskId: fork.taskId,
      writerKind: "agent",
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    },
    async (tx) => {
      const [owner] = await tx
        .select()
        .from(agents)
        .where(
          and(
            eq(agents.id, fork.id),
            eq(agents.taskId, task.id),
            eq(agents.runtimeId, rt.id),
            eq(agents.executionGeneration, fork.executionGeneration),
            eq(agents.turnIncarnationId, inFlight.claim.spawnIncarnationId),
            eq(agents.forkCleanupAttemptId, attemptId),
          ),
        )
        .for("update");
      const held = await forkSettlementDeferred(tx, inFlight.claim);
      if (held) return { changed: false, value: held };
      if (!owner) return { changed: false, value: "obsolete" as const };
      const [attempt] = await tx
        .update(forkSpawnAttempts)
        .set({
          state: "failed",
          captureError: outcome.error.message,
          dueAt: null,
          claimToken: null,
          claimUntil: null,
        })
        .where(
          and(
            eq(forkSpawnAttempts.attemptId, attemptId),
            inArray(forkSpawnAttempts.state, ["dispatching", "failed"]),
          ),
        )
        .returning({ id: forkSpawnAttempts.attemptId });
      if (!attempt) return { changed: false, value: "obsolete" as const };
      const now = new Date();
      await tx
        .update(agents)
        .set({
          ...endedSpawnReservationValues(),
          state: "errored",
          pid: null,
          shutdownRequestedAt: now,
          ...clearResourceUsageOnProcessChange({ pid: null }),
          intentionalStopAt: now,
          ...strandedRepairEpisodeValues({ intentionalStopAt: now }),
          stopReason: FORK_SETUP_FAILED_STOP_REASON,
          forkCleanupAttemptId: null,
          ...(marker ? spawnFailureMarkerFields(marker) : {}),
          ...stoppedAtFor("errored"),
          ...runningTimeFor("errored"),
        })
        .where(eq(agents.id, owner.id));
      if (marker) markerEvent = await insertSpawnFailureMarkerEvent(tx, owner, marker);
      await requestAgentDataRemoval(tx, [{ runtimeId: rt.id, agentId: owner.id, scope: "agent" }]);
      await declareTaskEntitySources(tx, task.id, ["fork_spawn_attempts", "agents"]);
      return { changed: true, value: "failed" as const };
    },
  );
  if (failure === "paused" || failure === "cancelled") return failure;
  if (markerEvent) await publishInsertedTaskEvent(db, markerEvent);
  if (failure === "obsolete") {
    const [current] = await db
      .select({ state: forkSpawnAttempts.state })
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, attemptId));
    if (current?.state === "superseded") return "spawned";
    if (current?.state === "waiting_slot" || current?.state === "reissue_pending") return "queued";
  }
  const held = await forkSettlementDeferred(db, inFlight.claim);
  if (held) return held;
  throw outcome.error;
}

export async function memoryReviewRoutingContext(
  db: AppDb,
  taskId: string,
): Promise<{ closed: boolean; openGoal: boolean; stagesMemory: boolean }> {
  const [task] = await db
    .select({ projectId: tasks.projectId, outcome: taskStateRows.outcome })
    .from(tasks)
    .innerJoin(taskStateRows, eq(tasks.id, taskStateRows.taskId))
    .where(eq(tasks.id, taskId));
  const stagesMemory = task
    ? (
        await resolveTaskMemoryWriteDestination(db, task.projectId, taskId, {
          allowUnavailable: true,
        })
      ).kind === "stage"
    : false;
  if (task?.outcome !== "success") return { closed: false, openGoal: false, stagesMemory };
  const owners = await memoryVisibleOwnerTaskIds(db, task.projectId, taskId);
  const goalId = owners[1];
  if (!goalId) return { closed: true, openGoal: false, stagesMemory };
  const [goal] = await db
    .select({ phase: taskStateRows.phase })
    .from(taskStateRows)
    .where(eq(taskStateRows.taskId, goalId));
  return {
    closed: true,
    openGoal: goal?.phase !== undefined && goal.phase !== "closed",
    stagesMemory,
  };
}

/** Exported for the per-rest-cycle dream in `engine/dormancy.ts`, which builds the
 *  same prompts as the two flows below but on its own schedule. */
export async function loadTaskChangelogLines(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  scope: "all" | "own",
  /** Only changes created after this instant. */
  since?: Date,
): Promise<string[]> {
  const rows = await db
    .select({
      id: memoryChangelog.id,
      memoryId: memoryChangelog.memoryId,
      taskId: memoryChangelog.taskId,
      agentId: memoryChangelog.agentId,
      action: memoryChangelog.action,
      diff: memoryChangelog.diff,
      rationale: memoryChangelog.rationale,
      createdAt: memoryChangelog.createdAt,
      status: memoryChangelog.status,
      stageId: memoryChangelog.stageId,
      stagedGoalTaskId: memoryChangelog.stagedGoalTaskId,
      projectId: memoryChangelog.projectId,
      seq: memoryChangelog.seq,
      memorySeq: sql<number | null>`coalesce(${memoryChangelog.seq}, ${memories.seq})`,
    })
    .from(memoryChangelog)
    .leftJoin(memories, eq(memories.id, memoryChangelog.memoryId))
    .where(
      since === undefined
        ? eq(memoryChangelog.taskId, agent.taskId)
        : and(eq(memoryChangelog.taskId, agent.taskId), gt(memoryChangelog.createdAt, since)),
    );
  const filtered = scope === "own" ? rows.filter((c) => c.agentId === agent.id) : rows;
  return summarizeChangelog(filtered).memoryLines;
}

/**
 * Worker-only graceful shutdown. Validators are disposable review agents, so
 * they stop immediately without a memory-review dream. Every other worker
 * dreams before shutdown, serialized per task to prevent concurrent
 * memory-update races: instead of dreaming immediately, the worker is marked
 * queued (`dreamingQueuedAt`) and we ask the dispatcher to promote the next
 * queued worker. The dispatcher only starts a dream when no other agent in the
 * task is currently dreaming — so a worker stopped while a sibling is
 * mid-dream waits its turn. The waiting worker carries no
 * `shutdownRequestedAt`, so neither the idle-stop branch nor AgentInactivityObserved
 * touch it until it is actually dispatched.
 */
export async function initiateAgentShutdown(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  fence: FencedMutation = unfencedMutation(db),
  // Reports committed admission to callers responsible for direct-stop cleanup.
  onDirectStopAdmitted?: (lossId: string | null) => void,
): Promise<void> {
  const rid = agent.runtimeId;
  if ((!rid || !(await isRuntimeConnectedDb(db, rid))) && !isReversibleIdleRest(agent)) {
    throw new McpToolError("target runtime not connected");
  }

  const contextRows = await db
    .select({
      isValidator: roles.isValidator,
      memoryEnabled: projects.memoryEnabled,
    })
    .from(agents)
    .innerJoin(roles, eq(roles.id, agents.roleId))
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(agents.id, agent.id))
    .limit(1);
  const context = contextRows[0];
  // A validator never dreams, and a project with memory disabled has nothing
  // to review. Stop directly instead of queueing a worker dream in either case.
  if (context?.isValidator || context?.memoryEnabled === false) {
    let replacementNotices = new EmittedSystemInputs();
    const stopped = await fence(
      (writer) =>
        withTaskTerminalLeaseRetry(writer, () =>
          writer.transaction(async (tx) => {
            replacementNotices = new EmittedSystemInputs();
            const parentLocks = await lockReplacementStartFailureParentRows(tx, agent.taskId);
            const [task] = await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, agent.taskId))
              .for(TASK_ROW_LOCK)
              .limit(1);
            const [taskState] = await tx
              .select({ cycle: taskStateRows.cycle })
              .from(taskStateRows)
              .where(eq(taskStateRows.taskId, agent.taskId))
              .for("update")
              .limit(1);
            if (!task || !taskState) return null;
            if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id }))
              return null;
            const [current] = await tx
              .select()
              .from(agents)
              .where(
                and(
                  eq(agents.id, agent.id),
                  eq(agents.executionGeneration, agent.executionGeneration),
                ),
              )
              .for("update")
              .limit(1);
            if (
              !current ||
              current.turnIncarnationId !== agent.turnIncarnationId ||
              current.runtimeId !== agent.runtimeId
            )
              return null;
            const stoppedAt = new Date();
            if (
              current.turnIncarnationId !== null &&
              isFinalDeliberateStop({
                shutdownRequestedAt: stoppedAt,
                dreamingRequestedAt: null,
                intentionalStopAt: current.intentionalStopAt,
                stopReason: current.stopReason,
              })
            ) {
              await terminallyRemovePendingInputsForAgent(tx, {
                taskId: agent.taskId,
                agentId: agent.id,
                reason: "deliberate_stop",
                replacementFailure: {
                  executionGeneration: current.executionGeneration,
                  spawnIncarnationId: current.turnIncarnationId,
                  error: "agent stopped before consuming its initial assignment",
                  commandIdPrefix: `agent-shutdown:${String(agent.id)}:${String(agent.executionGeneration)}`,
                  parentLocks,
                  emitted: replacementNotices,
                },
              });
            }
            const claimed = await tx
              .update(agents)
              .set({
                shutdownRequestedAt: stoppedAt,
                dreamingQueuedAt: null,
                dreamingRequestedAt: null,
              })
              .where(
                and(
                  eq(agents.id, agent.id),
                  eq(agents.executionGeneration, agent.executionGeneration),
                ),
              )
              .returning();
            const stoppedAgent = claimed[0];
            if (!stoppedAgent) return null;
            const lossId = await armValidatorRestartLoss(tx, {
              taskId: agent.taskId,
              originCycle: taskState.cycle,
              agentId: agent.id,
              executionGeneration: agent.executionGeneration,
              ownerId: `direct-stop:${crypto.randomUUID()}`,
              reason: "the coordinator stopped the validator",
            });
            return { agent: stoppedAgent, lossId };
          }),
        ),
      { retryTerminalLease: true },
    );
    if (stopped) onDirectStopAdmitted?.(stopped.lossId);
    await replacementNotices.publish(db);
    if (stopped) {
      await executeStopAgent(stopped.agent);
      await cleanWorkspaceForStoppedAgent(db, stopped.agent);
    }
    return;
  }

  const dispatchDreamQueue = await withDeferredSpawnDispatch(db, () =>
    fence(
      (writer) =>
        withTaskTerminalLeaseRetry(writer, () =>
          withDeferredSpawnScope(() =>
            writer.transaction(async (tx) => {
              await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(eq(tasks.id, agent.taskId))
                .for(TASK_ROW_LOCK);
              await tx
                .select({ taskId: taskStateRows.taskId })
                .from(taskStateRows)
                .where(eq(taskStateRows.taskId, agent.taskId))
                .for("update");
              const [owner] = await tx
                .select()
                .from(agents)
                .where(eq(agents.id, agent.id))
                .for("update")
                .limit(1);
              if (
                !owner ||
                owner.executionGeneration !== agent.executionGeneration ||
                owner.turnIncarnationId !== agent.turnIncarnationId ||
                owner.runtimeId !== agent.runtimeId
              ) {
                throw new McpToolError("stale or superseded stop owner");
              }
              if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id }))
                return false;
              if (owner.dreamingQueuedAt !== null || owner.shutdownRequestedAt !== null)
                return false;

              const retainCurrentDream = owner.dreamingRequestedAt !== null;
              if (retainCurrentDream) {
                await tx
                  .update(agents)
                  .set({ shutdownRequestedAt: new Date() })
                  .where(eq(agents.id, owner.id));
              } else {
                const queuedAt = new Date();
                await tx
                  .update(agents)
                  .set({ dreamingQueuedAt: queuedAt })
                  .where(eq(agents.id, owner.id));
                await armDreamWakeInTransaction(tx, owner.taskId, {
                  mode: "worker_shutdown",
                  agentId: owner.id,
                  executionGeneration: owner.executionGeneration,
                  witness: queuedAt.toISOString(),
                });
              }

              // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Shutdown admission and exact-owner todo release share this transaction.
              await releaseTodosForRetiredAgent(tx as unknown as AppDb, {
                taskId: owner.taskId,
                agent: owner,
                reason: "stop_agent from coordinator",
                notify: true,
                retainCurrentDream,
              });
              return !retainCurrentDream;
            }),
          ),
        ),
      { retryTerminalLease: true },
    ),
  );

  if (dispatchDreamQueue) await dispatchNextWorkerDream(db, agent.taskId);
}

export const ABANDONED_WORKER_DREAM_GRACE_MS = 2 * 60 * 1_000;

/** A worker dream the runtime finished without completing, over `agents`; due after the grace. */
export function abandonedWorkerDreamPredicate() {
  return and(
    ne(agents.wireName, "coordinator"),
    isNotNull(agents.dreamingRequestedAt),
    isNotNull(agents.runtimeId),
    isNotNull(agents.turnIncarnationId),
    sql`${agents.state} = 'idle'`,
    isNotNull(agents.pid),
    sql`${agents.runtimeObservedState} = 'idle'`,
    eq(agents.runtimeObservedSpawnIncarnationId, agents.turnIncarnationId),
    sql`${agents.runtimeObservedAt} > ${agents.dreamingRequestedAt}`,
    sql`(${agents.runtimeObservedTurnEpoch} IS NULL OR ${agents.runtimeObservedTurnEpoch} = ${agents.turnEpoch})`,
    sql`NOT EXISTS (
      SELECT 1 FROM ${pendingAgentInputs} p
      WHERE p.target_agent_id = ${agents.id} AND p.kind = 'memory_review' OFFSET 0
    )`,
    sql`(${agents.shutdownRequestedAt} IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM ${pendingInputCancellations} c WHERE c.agent_id = ${agents.id} OFFSET 0
    ))`,
  );
}

/** Spend an orphaned review attempt only after fresh, exact-owner runtime Idle. */
export async function settleAbandonedWorkerDream(
  db: AppDb,
  snapshot: typeof agents.$inferSelect,
  opts: {
    now?: Date;
    authority?: SessionAuthority;
    /**
     * Checked once the task-state and agent locks are held: an abort by then
     * rolls the settlement back. A cancellable caller never sweeps the armed
     * stop effect itself: it stays for its effect runner. Once aborted, the
     * follow-up dispatches nothing.
     */
    signal?: AbortSignal;
  } = {},
): Promise<boolean> {
  const now = opts.now ?? new Date();
  if (
    !snapshot.runtimeId ||
    !snapshot.turnIncarnationId ||
    !snapshot.dreamingRequestedAt ||
    (opts.authority && opts.authority.runtimeId !== snapshot.runtimeId)
  )
    return false;
  const authority = opts.authority ?? authorityForRuntime(snapshot.runtimeId) ?? undefined;
  const settled = await commitOptionalTaskCardMutation(
    db,
    {
      taskId: snapshot.taskId,
      writerKind: "agent",
      entitySources: ["agents"],
      signals: [],
      beforeTaskLock: async (tx) => {
        await authority?.assertHeld(tx);
      },
    },
    async (tx) => {
      const [state] = await tx
        .select({ phase: taskStateRows.phase, cycle: taskStateRows.cycle })
        .from(taskStateRows)
        .where(eq(taskStateRows.taskId, snapshot.taskId))
        .for("update")
        .limit(1);
      const [current] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, snapshot.id), eq(agents.taskId, snapshot.taskId)))
        .for("update")
        .limit(1);
      throwIfCloseAborted(opts.signal);
      if (
        !state ||
        state.phase === "closed" ||
        !current ||
        current.runtimeId !== snapshot.runtimeId ||
        current.executionGeneration !== snapshot.executionGeneration ||
        current.turnIncarnationId !== snapshot.turnIncarnationId ||
        current.dreamingRequestedAt?.getTime() !== snapshot.dreamingRequestedAt?.getTime() ||
        (await readTaskExecutionPaused(tx, { taskId: snapshot.taskId, agentId: snapshot.id }))
      )
        return { changed: false, value: null };
      const [updated] = await tx
        .update(agents)
        .set({ dreamingRequestedAt: null, dreamingQueuedAt: null, lastDreamCompletedAt: now })
        .where(
          and(
            eq(agents.id, snapshot.id),
            eq(agents.executionGeneration, snapshot.executionGeneration),
            eq(agents.runtimeId, snapshot.runtimeId ?? ""),
            eq(agents.turnIncarnationId, snapshot.turnIncarnationId ?? ""),
            eq(agents.dreamingRequestedAt, snapshot.dreamingRequestedAt ?? now),
            sql`${agents.dreamingRequestedAt} <= ${new Date(now.getTime() - ABANDONED_WORKER_DREAM_GRACE_MS)}`,
            abandonedWorkerDreamPredicate(),
          ),
        )
        .returning();
      if (!updated) return { changed: false, value: null };
      let stopEffectId: string | null = null;
      if (updated.shutdownRequestedAt && updated.runtimeId && updated.turnIncarnationId) {
        const [effect] = await armOriginKeyEffects(
          tx,
          {
            taskId: updated.taskId,
            originCycle: state.cycle,
            originKey: stableTaskEffectOriginKey(
              "abandoned_worker_dream",
              `${String(updated.id)}:${String(updated.executionGeneration)}:${updated.turnIncarnationId}:${snapshot.dreamingRequestedAt?.toISOString() ?? ""}`,
            ),
          },
          preallocateEffectIntents([
            {
              kind: "runtime_stop",
              target: String(updated.id),
              payload: {
                reason: "shutdown after abandoned dreaming",
                abandonedDreamShutdown: {
                  shutdownRequestedAt: updated.shutdownRequestedAt.toISOString(),
                },
              },
              runtimeOwner: {
                agentId: String(updated.id),
                runtimeId: updated.runtimeId,
                executionGeneration: updated.executionGeneration,
                spawnIncarnationId: updated.turnIncarnationId,
              },
            },
          ]),
        );
        if (!effect) throw new Error("abandoned dream shutdown effect was not armed");
        stopEffectId = effect.id;
      }
      return { changed: true, value: { owner: updated, stopEffectId } };
    },
  );
  if (!settled.value) return false;
  const { owner, stopEffectId } = settled.value;
  const { signal } = opts;
  const afterCommit = async (root: AppDb) => {
    if (stopEffectId && !signal) {
      await runEffectSweep(root, { kinds: NORMAL_RUNTIME_EFFECT_KINDS, effectIds: [stopEffectId] });
    }
    if (signal?.aborted) return;
    await dispatchNextWorkerDream(root, owner.taskId, undefined, { signal }).catch(
      (error: Error) => {
        if (!(error instanceof RuntimeCloseAbortedError)) throw error;
      },
    );
  };
  if (!deferAfterCommit(`settle abandoned worker dream ${String(owner.id)}`, afterCommit)) {
    await afterCommit(db);
  }
  return true;
}

/** Recover legacy orphan markers even when no dream-wake continuation survives. */
export async function sweepAbandonedWorkerDreams(
  db: AppDb,
  opts: {
    runtimeId?: string;
    taskId?: string;
    now?: Date;
    authority?: SessionAuthority;
    /** Stops before each settlement once aborted. */
    signal?: AbortSignal;
  } = {},
): Promise<RuntimeStageResult> {
  const now = opts.now ?? new Date();
  let after = 0;
  for (;;) {
    const candidates = await db
      .select()
      .from(agents)
      .where(
        and(
          gt(agents.id, after),
          opts.runtimeId ? eq(agents.runtimeId, opts.runtimeId) : undefined,
          dueAbandonedWorkerDreamWhere({ taskId: opts.taskId, now }),
        ),
      )
      .orderBy(asc(agents.id))
      .limit(500);
    for (const candidate of candidates) {
      throwIfCloseAborted(opts.signal);
      await settleAbandonedWorkerDream(db, candidate, {
        now,
        authority: opts.authority,
        signal: opts.signal,
      });
    }
    const last = candidates.at(-1);
    if (!last || candidates.length < 500) break;
    after = last.id;
  }
  const rows = await db.execute<{ due: string | null }>(sql`
    SELECT min(${agents.dreamingRequestedAt} + interval '2 minutes')::text AS due FROM ${agents}
    WHERE ${abandonedWorkerDreamPredicate()}
      ${opts.runtimeId ? sql`AND ${agents.runtimeId} = ${opts.runtimeId}` : sql``}
      ${opts.taskId ? sql`AND ${agents.taskId} = ${opts.taskId}` : sql``}
      AND ${agents.dreamingRequestedAt} + interval '2 minutes' > ${now}::timestamptz
  `);
  return { more: false, nextDueAt: rows.rows[0]?.due ? new Date(rows.rows[0].due) : null };
}

/** Abandoned worker dreams past their grace, over `agents`: the sweep's candidate filter. */
export function dueAbandonedWorkerDreamWhere(input: { taskId?: string; now: Date }) {
  return and(
    input.taskId ? eq(agents.taskId, input.taskId) : undefined,
    sql`${agents.dreamingRequestedAt} <= ${new Date(input.now.getTime() - ABANDONED_WORKER_DREAM_GRACE_MS)}`,
    abandonedWorkerDreamPredicate(),
  );
}

/**
 * Promote the oldest queued worker to dreaming, but only if no agent in the
 * task is currently dreaming — this is the serialization point that keeps
 * worker memory reviews sequential.
 *
 * The claim is a single conditional UPDATE so concurrent callers (parallel
 * `stop_agent` tool calls, or an idle-handler re-dispatch racing a fresh
 * `stop_agent`) cannot both win: both target the same oldest queued row, the
 * row lock serializes them, and the loser re-evaluates the `NOT EXISTS` guard
 * (now true → another dream in flight) and claims nothing. Empty `returning()`
 * means either the queue is empty or a dream is already running.
 */
export async function dispatchNextWorkerDream(
  db: AppDb,
  taskId: string,
  authority?: SessionAuthority,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const { signal } = opts;
  await sweepAbandonedWorkerDreams(db, { taskId, authority, signal });
  await claimNextWorkerDream(db, taskId, authority, signal);
}

/** The receipt holds the task; leave the abandoned sweep and its runtime gates to a root caller. */
export function claimNextWorkerDreamInTx(tx: Tx, taskId: string): Promise<void> {
  // The claim uses the shared query surface and collecting transaction hooks.
  return claimNextWorkerDream(tx as AppDbOrTx as AppDb, taskId);
}

async function claimNextWorkerDream(
  db: AppDb,
  taskId: string,
  authority?: SessionAuthority,
  signal?: AbortSignal,
): Promise<void> {
  const candidate = await findNextWorkerDreamCandidate(db, taskId);
  if (!candidate) return;
  throwIfCloseAborted(signal);
  await dispatchWorkerDreamCandidate(db, taskId, candidate, authority, signal);
}

/** Cross-runtime entry point: fence the claim and command on the target runtime. */
export async function dispatchNextWorkerDreamWithRuntimeAuthority(
  db: AppDb,
  taskId: string,
  triggerAuthority?: SessionAuthority,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const { signal } = opts;
  // The runtime signal/disconnect that released the slot must still own its
  // session when discovery begins. Commit that short read before resolving the
  // selected worker's runtime; target work is fenced by the target's fresh
  // authority below, never by the trigger's token.
  await sweepAbandonedWorkerDreams(db, { taskId, signal });
  const candidate = triggerAuthority
    ? await triggerAuthority.runFenced(db, (tx) => findNextWorkerDreamCandidate(tx, taskId))
    : await findNextWorkerDreamCandidate(db, taskId);
  if (!candidate) return;
  const [queuedAgent] = await db.select().from(agents).where(eq(agents.id, candidate.id)).limit(1);
  if (
    queuedAgent &&
    (isReversibleIdleRest(queuedAgent) ||
      (queuedAgent.state === "unknown" && queuedAgent.pid === null))
  ) {
    throwIfCloseAborted(signal);
    await requestDreamWake(
      db,
      queuedAgent,
      {
        mode: "worker_shutdown",
        agentId: queuedAgent.id,
        executionGeneration: queuedAgent.executionGeneration,
        witness: candidate.dreamingQueuedAt.toISOString(),
      },
      { signal },
    );
    return;
  }
  const rid = candidate.runtimeId;
  if (!rid) {
    console.warn(
      `[lifecycle] queued dream for agent ${String(candidate.id)} has no runtime; leaving queued`,
    );
    return;
  }
  const authority = authorityForRuntime(rid);
  throwIfCloseAborted(signal);
  await dispatchWorkerDreamCandidate(db, taskId, candidate, authority ?? undefined, signal);
}

interface WorkerDreamCandidate {
  id: number;
  runtimeId: string | null;
  dreamingQueuedAt: Date;
}

export async function findNextWorkerDreamCandidate(
  db: AppDbOrTx,
  taskId: string,
): Promise<WorkerDreamCandidate | undefined> {
  const rows = await nextWorkerDreamCandidateQuery(db, taskId);
  const candidate = rows[0];
  if (!candidate?.dreamingQueuedAt) return undefined;
  return { ...candidate, dreamingQueuedAt: candidate.dreamingQueuedAt };
}

/** The next queued worker dream read, composable into a caller's single statement. */
export function nextWorkerDreamCandidateQuery(db: AppDbOrTx, taskId: string) {
  return db
    .select({
      id: agents.id,
      runtimeId: agents.runtimeId,
      dreamingQueuedAt: agents.dreamingQueuedAt,
    })
    .from(agents)
    .where(
      and(
        eq(agents.taskId, taskId),
        isNotNull(agents.dreamingQueuedAt),
        // A compensated wake keeps its queue position through the parent's exact retry witness.
        sql`(
          ${agents.state} NOT IN ('unknown', 'errored')
          OR ${agents.stopReason} = 'idle_ttl'
          OR (${agents.pid} IS NULL AND EXISTS (
            SELECT 1 FROM ${taskEffects} s
            WHERE s.task_id = ${taskId}
              AND s.agent_id = ${agents.id}::text
              AND s.execution_generation = ${agents.executionGeneration}
              AND s.spawn_incarnation_id = ${agents.turnIncarnationId}
              AND s.effect_kind IN ('runtime_spawn', 'runtime_wake')
              AND s.state IN ('pending', 'leased', 'ambiguous')
          ))
          OR (${agents.pid} IS NULL AND ${agents.intentionalStopAt} IS NULL AND EXISTS (
            SELECT 1 FROM ${taskEffects} c
            JOIN ${taskEffects} r ON r.payload->'dreamWake'->>'noSendChildId' = c.id
            WHERE c.task_id = ${taskId}
              AND c.agent_id = ${agents.id}::text
              AND c.execution_generation = ${agents.executionGeneration}
              AND c.spawn_incarnation_id = ${agents.turnIncarnationId}
              AND c.effect_kind = 'runtime_wake'
              AND c.state = 'dead'
              AND c.payload->>'reason' = 'dream wake:' || r.id
              AND r.task_id = ${taskId}
              AND r.effect_kind = 'db_repair'
              AND r.state IN ('pending', 'leased', 'ambiguous')
              AND r.payload->'dreamWake'->>'mode' = 'worker_shutdown'
              AND r.payload->'dreamWake'->>'agentId' = ${agents.id}::text
              AND r.payload->'dreamWake'->>'executionGeneration' = ${agents.executionGeneration}::text
              AND (r.payload->'dreamWake'->>'witness')::timestamptz = ${agents.dreamingQueuedAt}
          ))
        )`,
        sql`NOT EXISTS (
        SELECT 1 FROM ${agents} ${sql.raw("d")}
        WHERE ${sql.raw("d.task_id")} = ${taskId}
          AND ${sql.raw("d.dreaming_requested_at")} IS NOT NULL
          AND ${sql.raw("d.state")} NOT IN ('unknown', 'errored')
      )`,
      ),
    )
    .orderBy(asc(agents.dreamingQueuedAt), asc(agents.id))
    .limit(1);
}

async function dispatchWorkerDreamCandidate(
  db: AppDb,
  taskId: string,
  candidate: WorkerDreamCandidate,
  authority?: SessionAuthority,
  signal?: AbortSignal,
): Promise<void> {
  if (authority && candidate.runtimeId !== authority.runtimeId) {
    console.warn(
      `[lifecycle] refusing queued dream agent ${String(candidate.id)} on runtime ${candidate.runtimeId ?? "unassigned"} under authority for runtime ${authority.runtimeId}; leaving queued`,
    );
    return;
  }
  const [snapshotRow] = await db
    .select({
      agent: agents,
      task: { createdBy: tasks.createdBy, executionPolicy: tasks.executionPolicy },
    })
    .from(agents)
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(agents.id, candidate.id))
    .limit(1);
  if (!snapshotRow) return;
  const snapshot = snapshotRow.agent;
  const [resumedQueuedHead] =
    snapshot.lastSpawnAt &&
    snapshot.lastSpawnAt >= candidate.dreamingQueuedAt &&
    snapshot.runtimeObservedState !== "idle"
      ? await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.agentId, String(snapshot.id)),
              eq(taskEffects.executionGeneration, snapshot.executionGeneration),
              eq(taskEffects.spawnIncarnationId, snapshot.turnIncarnationId ?? ""),
              inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
              inArray(taskEffects.state, ["pending", "leased", "ambiguous", "succeeded"]),
            ),
          )
          .limit(1)
      : [];
  if (
    isReversibleIdleRest(snapshot) ||
    (snapshot.state === "unknown" && snapshot.pid === null) ||
    resumedQueuedHead
  ) {
    throwIfCloseAborted(signal);
    await requestDreamWake(
      db,
      snapshot,
      {
        mode: "worker_shutdown",
        agentId: snapshot.id,
        executionGeneration: snapshot.executionGeneration,
        witness: candidate.dreamingQueuedAt.toISOString(),
      },
      { signal },
    );
    return;
  }
  const startupOwned =
    snapshot.lastSpawnAt !== null &&
    snapshot.lastSpawnAt >= candidate.dreamingQueuedAt &&
    (await readDreamWakeOwners(db, taskId)).some((effect) => {
      const demand = dreamWakeDemandFromEffect(effect);
      return (
        demand.mode === "worker_shutdown" &&
        demand.agentId === snapshot.id &&
        demand.executionGeneration === snapshot.executionGeneration
      );
    });
  if (startupOwned && snapshot.state !== "idle") return;
  const now = new Date();
  if (!snapshot.turnIncarnationId) return;
  const memoryLines = await loadTaskChangelogLines(db, snapshot, "own");
  const zeroResultQueries = await loadZeroResultQueries(db, {
    taskId,
    agentId: snapshot.id,
    before: now,
  });
  const prompt = buildWorkerReviewPrompt(
    memoryLines,
    zeroResultQueries,
    await resolveDreamUncoverMode(db, snapshotRow.task, snapshot.roleId),
  );
  const emitted = new EmittedSystemInputs();
  const claim = (writer: AppDbOrTx) =>
    writer.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      await tx
        .select({ taskId: taskStateRows.taskId })
        .from(taskStateRows)
        .where(eq(taskStateRows.taskId, taskId))
        .for("update");
      // After the locks: an aborted caller rolls the claim back.
      throwIfCloseAborted(signal);
      if (await readTaskExecutionPaused(tx, { taskId, agentId: candidate.id })) return [];
      const head = await findNextWorkerDreamCandidate(tx, taskId);
      if (head?.id !== candidate.id) return [];
      const claimed = await tx
        .update(agents)
        .set({
          shutdownRequestedAt: now,
          dreamingRequestedAt: now,
          dreamingQueuedAt: null,
        })
        .where(
          and(
            // Select the target runtime before mutation so its own authority can
            // fence the claim. The queue/state predicates make the pre-read a CAS.
            eq(agents.id, candidate.id),
            eq(agents.runtimeId, snapshot.runtimeId ?? ""),
            eq(agents.executionGeneration, snapshot.executionGeneration),
            eq(agents.turnIncarnationId, snapshot.turnIncarnationId ?? ""),
            eq(agents.taskId, taskId),
            eq(agents.dreamingQueuedAt, candidate.dreamingQueuedAt),
            isNull(agents.intentionalStopAt),
            startupOwned ? eq(agents.state, "idle") : undefined,
            sql`${agents.state} NOT IN ('unknown', 'errored')`,
            // Only a *live* dreamer holds the slot. A dreamer that died mid-dream
            // (state → unknown/errored on crash, heartbeat-timeout kill, or runtime
            // disconnect) must not pin the queue forever: scoping the guard to live
            // states lets the next queued worker proceed even if some abnormal-exit
            // path failed to clear the dead dreamer's marker.
            sql`NOT EXISTS (
        SELECT 1 FROM ${agents} ${sql.raw("d")}
        WHERE ${sql.raw("d.task_id")} = ${taskId}
          AND ${sql.raw("d.dreaming_requested_at")} IS NOT NULL
          AND ${sql.raw("d.state")} NOT IN ('unknown', 'errored')
      )`,
          ),
        )
        .returning();
      if (claimed[0]) await reserveDreamInput(tx, claimed[0], prompt, emitted);
      return claimed;
    });
  const claimed = authority ? await authority.runFenced(db, claim) : await claim(db);
  if (!claimed?.length) return;
  await emitted.publish(db, authority);
}

/**
 * Coordinator memory review — like `initiateAgentShutdown` but does not set
 * `shutdownRequestedAt`, so the agent stays alive after finishing dreaming.
 * Triggered at the running→review task flip; the coordinator reviews memory,
 * returns to idle, and remains available to handle PR events.
 */
/**
 * Where a coordinator review dream may run: the deliverable review, or a
 * successfully closed task whose coordinator teardown waits for the review.
 */
function coordinatorReviewDreamWindow(
  state: Pick<TaskStateProjection, "phase" | "assessMode" | "outcome">,
): "assess" | "closed" | null {
  if (state.phase === "assess" && state.assessMode === "deliverable") return "assess";
  if (state.phase === "closed" && state.outcome === "success") return "closed";
  return null;
}

/**
 * Rows that make a coordinator review dream wait. Each check is one indexed
 * read, so callers run it before the prompt build and again under the claim
 * locks.
 */
async function coordinatorReviewDreamHold(
  db: AppDb | Tx,
  agentId: number,
  taskId: string,
  eligibility: "assess" | "closed",
): Promise<{ reason: string; detail: string } | null> {
  // `openRound` takes the task and task-state locks, so under the claim locks a
  // round admitted before the claim is visible and one admitted after it finds
  // the dream already started. A solo attempt submitted with the dream owed has
  // no round yet (`resultRoundWaitsForReviewDream`): the dream runs first and
  // its round opens after it.
  const runningRoundId =
    eligibility === "assess" ? await runningResultValidationRoundId(db, taskId) : null;
  if (runningRoundId !== null)
    return { reason: "Result validation is running", detail: `round ${runningRoundId}` };

  // A settlement notice still waiting to be sent goes first: the coordinator
  // reads its validation result, and its next Idle starts the dream.
  const [queuedSettlement] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        isNull(pendingAgentInputs.deliveryAttemptId),
        sql`${pendingAgentInputs.notificationId} LIKE 'validation-round:%:settlement'`,
      ),
    )
    .limit(1);
  if (queuedSettlement)
    return {
      reason: "a validation settlement notice has not been sent yet",
      detail: `pending input ${queuedSettlement.id}`,
    };

  // An input already sent to the runtime but not yet consumed starts a turn
  // right after this Idle. That turn's closing Idle would read as the end of
  // the dream (the dream-complete branch in `signals.ts`) and spend the review
  // before its prompt is sent. The Idle after that turn runs quiescence again
  // and claims then. A claim that never starts a turn is removed by a runtime
  // drop receipt, an ActiveAgents drop disposition or the claim TTL, and each
  // of those runs quiescence for the target agent's task after commit.
  const [inFlightInput] = await db
    .select({ id: pendingAgentInputs.id })
    .from(pendingAgentInputs)
    .where(
      and(
        eq(pendingAgentInputs.targetAgentId, agentId),
        isNotNull(pendingAgentInputs.deliveryAttemptId),
      ),
    )
    .limit(1);
  if (inFlightInput)
    return {
      reason: "an input sent to the coordinator has not started yet",
      detail: `pending input ${inFlightInput.id}`,
    };

  // A provider-retry replacement's Continue is a runtime_input effect, not a
  // pending-input row. Its turn's closing Idle would spend the review the same
  // way; that Idle runs quiescence again and claims then.
  const [identity] = await db
    .select({
      id: agents.id,
      taskId: agents.taskId,
      runtimeId: agents.runtimeId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
      turnEpoch: agents.turnEpoch,
    })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.taskId, taskId)))
    .limit(1);
  if (identity && (await retryContinuationPrecedesInitialIdle(db, identity, identity.turnEpoch)))
    return {
      reason: "a retry replacement's continue has not started yet",
      detail: `agent ${agentId} incarnation ${identity.turnIncarnationId ?? "none"}`,
    };
  return null;
}

/**
 * A Result settlement that queues its notice for a resting coordinator arms the
 * review wake in its own transaction when the review dream is the only
 * assessment blocker left. The post-commit spawn and drain then see the wake:
 * the notice passes and input queued during the rest stays fenced until the
 * dream. Caller holds the task, task-state and coordinator rows, in that order.
 */
export async function armRestedCoordinatorReviewWakeInTransaction(
  tx: Tx,
  coordinator: typeof agents.$inferSelect,
): Promise<string | null> {
  if (!isReversibleIdleRest(coordinator) || coordinator.dreamingRequestedAt !== null) return null;
  const [state] = await tx
    .select({
      phase: taskStateRows.phase,
      assessMode: taskStateRows.assessMode,
      cycle: taskStateRows.cycle,
      phaseChangedAt: taskStateRows.phaseChangedAt,
    })
    .from(taskStateRows)
    .where(eq(taskStateRows.taskId, coordinator.taskId))
    .limit(1);
  if (state?.phase !== "assess" || state.assessMode !== "deliverable") return null;
  if ((await runningResultValidationRoundId(tx, coordinator.taskId)) !== null) return null;
  const attemptId = await readDeliverableReviewOwnerId(tx, coordinator.taskId, state.cycle);
  if (attemptId === null) return null;
  const blocker = await resultAssessmentSafetyBlocker(tx, {
    taskId: coordinator.taskId,
    coordinatorAgentId: coordinator.id,
    attemptId,
  });
  if (blocker !== "coordinator_dream_pending") return null;
  if (await agentIsAwaitingResponse(tx, coordinator.id)) return null;
  return armDreamWakeInTransaction(
    tx,
    coordinator.taskId,
    {
      mode: "coordinator_review",
      agentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      witness: state.phaseChangedAt.toISOString(),
    },
    state,
  );
}

export async function initiateCoordinatorDreaming(
  db: AppDb,
  agent: typeof agents.$inferSelect,
  opts?: { notAfter: Date },
): Promise<void> {
  await retractUndeliveredGoalieDreams(db, agent.taskId);
  if (agent.dreamingRequestedAt) return;
  if (agent.state === "errored") return;
  // A rest wake-up between SpawnAgent and its first Idle takes the same wake
  // as a resting coordinator, so the wake fences input queued while it rested.
  const waking = !isReversibleIdleRest(agent) && (await awaitingStartupIdle(db, agent));
  if (publicAgentState(agent) === "unknown" && !waking) return;
  const rid = agent.runtimeId;
  if ((!rid || !(await isRuntimeConnectedDb(db, rid))) && !isReversibleIdleRest(agent)) return;
  // Nothing to review when the project's memory system is off.
  if (!(await isMemoryEnabledForTask(db, agent.taskId))) return;

  // Guard 1: skip dreaming when this coord is awaiting a response —
  // open ask_user OR ask_agent it created. The reply would arrive
  // mid-dream and confuse the memory-review session. Coord cannot
  // raise_blocker, so the 'blocker' arm of the predicate is a no-op
  // here in practice but kept for shared-helper symmetry with the
  // worker-side dispatch guards.
  if (await agentIsAwaitingResponse(db, agent.id)) return;

  // Guard 2: completion or a dormancy timeout spends this coordinator's review
  // until another agent changes memory again. A started event alone does not:
  // failed sends must remain retryable.
  if (!(await coordinatorReviewDreamNeeded(db, agent.id))) return;

  // Guard 3: re-read the coordinator's LIVE state and composite task state before
  // doing any work. The `agent` snapshot was taken by the quiescence gate,
  // which then runs the (potentially slow) coordinator push before reaching
  // this function. In that window two things can invalidate the dream:
  //   - a benign PTY repaint flips the coordinator idle→working (it is mid-turn,
  //     not settled), or
  //   - the user answers an open question, which the review-exit command flips
  //     review→running and delivers the answer to the (still-`idle`-in-DB)
  //     coordinator.
  // Either way the coordinator is no longer settled-at-review and the dream
  // prompt would land mid-conversation. Re-read so a stale snapshot cannot fire
  // a dream on a coordinator that has resumed working or whose task has left
  // review. (The atomic claim below re-evaluates both conditions under the
  // locks to close the residual TOCTOU between this read and the claim.)
  const liveRows = await db
    .select({
      agentState: agents.state,
      pid: agents.pid,
      stopReason: agents.stopReason,
      intentionalStopAt: agents.intentionalStopAt,
      turnIncarnationId: agents.turnIncarnationId,
      runtimeObservedSpawnIncarnationId: agents.runtimeObservedSpawnIncarnationId,
      lastDreamCompletedAt: agents.lastDreamCompletedAt,
      reviewDreamNeeded: sql<boolean>`(${needsReviewDreamSql()})`,
      taskState: taskStateRows,
      uncoverTask: { createdBy: tasks.createdBy, executionPolicy: tasks.executionPolicy },
    })
    .from(agents)
    .innerJoin(taskStateRows, eq(taskStateRows.taskId, agents.taskId))
    .innerJoin(tasks, eq(tasks.id, agents.taskId))
    .where(eq(agents.id, agent.id))
    .limit(1);
  const live = liveRows[0];
  if (!live || !live.reviewDreamNeeded) return;
  const liveWaking =
    waking &&
    live.agentState !== "errored" &&
    live.intentionalStopAt === null &&
    live.turnIncarnationId === agent.turnIncarnationId &&
    live.runtimeObservedSpawnIncarnationId !== live.turnIncarnationId;
  if (
    !liveWaking &&
    publicAgentState({ state: live.agentState, pid: live.pid, stopReason: live.stopReason }) !==
      "idle"
  )
    return;
  let liveTaskState;
  try {
    liveTaskState = taskStateFromRow(live.taskState);
  } catch {
    return;
  }
  const eligibility = coordinatorReviewDreamWindow(liveTaskState);
  if (eligibility === null) return;
  // A review dream waits for the live Result round; the claim rechecks under locks.
  if (eligibility === "assess" && (await runningResultValidationRoundId(db, agent.taskId)) !== null)
    return;
  if (isReversibleIdleRest(agent) || liveWaking) {
    // A closed task has nothing to wake into: its teardown proceeds without a
    // resting coordinator's review.
    if (eligibility === "closed") return;
    await requestDreamWake(db, agent, {
      mode: "coordinator_review",
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      witness: liveTaskState.phaseChangedAt.toISOString(),
    });
    return;
  }
  if (!rid) return;
  // The prompt is sent to this exact incarnation, and `exactAgentCommandIdentity`
  // throws without one. Bail before the prompt build rather than from inside the
  // send, where an invalid identity would leave an unnecessary started event.
  const spawnIncarnationId = agent.turnIncarnationId;
  if (spawnIncarnationId === null) {
    console.warn(
      `[lifecycle] coordinator dream declined for task ${agent.taskId} agent ${String(agent.id)}: no spawn incarnation`,
    );
    return;
  }

  // A held dream declines before the slow prompt build below. The claim
  // rechecks the same rows under locks.
  if ((await coordinatorReviewDreamHold(db, agent.id, agent.taskId, eligibility)) !== null) return;

  // Same ordering rule as the worker shutdown path: mint `now` first so the
  // metrics cutoff predates every event written by the dreaming flow itself.
  // Coordinator scope is task-wide (no agentId filter) — the coordinator
  // improves descriptions on behalf of every agent's searches in the task.
  const now = new Date();
  // A later review covers only what changed since the previous one.
  const reviewedThrough = live.lastDreamCompletedAt ?? undefined;
  const memoryLines = await loadTaskChangelogLines(db, agent, "all", reviewedThrough);
  const [zeroResultQueries, gardeningCandidates] = await Promise.all([
    loadZeroResultQueries(db, { taskId: agent.taskId, after: reviewedThrough, before: now }),
    (async () => {
      const taskRows = await db
        .select({ projectId: tasks.projectId })
        .from(tasks)
        .where(eq(tasks.id, agent.taskId))
        .limit(1);
      const projectId = taskRows[0]?.projectId;
      if (!projectId) return [];
      return loadGardeningCandidates(db, {
        taskId: agent.taskId,
        projectId,
        before: now,
      });
    })(),
  ]);
  const memoryPrompt = buildCoordinatorReviewPrompt(
    memoryLines,
    zeroResultQueries,
    gardeningCandidates,
    {
      ...(await memoryReviewRoutingContext(db, agent.taskId)),
      uncoverMode: await resolveDreamUncoverMode(db, live.uncoverTask, agent.roleId),
    },
  );

  // Claim under task -> task-state -> owner locks. Recheck idle, the unspent
  // review marker, and deliverable assessment after the slow prompt build.
  // Axis-neutral writes can advance the revision without invalidating the dream,
  // so eligibility pins the phase transition time rather than the revision.
  //
  // `phaseChangedAt` carries the "no phase transition since eligibility" half of
  // the predicate. The kernel restamps it only when the phase actually moves, so
  // it catches a resume-and-repark that phase/assessMode alone cannot (both
  // `assess_to_execute_resume` and `execute_to_assess_quiescence` leave `cycle`
  // alone, while still letting the
  // axis-neutral projection write through. Dreaming off a prompt built before a
  // resume would hand the coordinator a changelog that predates the work it did
  // in between.
  //
  // The claim also fences the coordinator's execution incarnation, because the
  // send below addresses that exact generation and spawn id. A respawn mid-build
  // has to decline here rather than have the runtime refuse a stale identity
  // after `AgentDreamingStarted` is on record.
  type ClaimResult =
    | { ok: true }
    | {
        ok: false;
        reason: string;
        detail: string;
        observedRevision: number | null;
        quiet?: true;
      };
  const emitted = new EmittedSystemInputs();
  const claim = await db.transaction(async (tx): Promise<ClaimResult> => {
    const lockedTasks = await tx
      .select({ id: tasks.id, kind: tasks.kind })
      .from(tasks)
      .where(eq(tasks.id, agent.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (
      !lockedTasks[0] ||
      !agentMayDream({ taskKind: lockedTasks[0].kind, wireName: agent.wireName })
    )
      return {
        ok: false,
        reason: "task row gone",
        detail: "",
        observedRevision: null,
      };

    const lockedStates = await tx
      .select()
      .from(taskStateRows)
      .where(eq(taskStateRows.taskId, agent.taskId))
      .for("update")
      .limit(1);
    const lockedRow = lockedStates[0];
    if (!lockedRow)
      return {
        ok: false,
        reason: "task-state row gone",
        detail: "",
        observedRevision: null,
      };
    let lockedState;
    try {
      lockedState = taskStateFromRow(lockedRow);
    } catch (err) {
      return {
        ok: false,
        reason: "task state undecodable",
        detail: String(err),
        observedRevision: lockedRow.lifecycleVersion,
      };
    }
    if (
      coordinatorReviewDreamWindow(lockedState) !== eligibility ||
      lockedState.phaseChangedAt.getTime() !== liveTaskState.phaseChangedAt.getTime()
    ) {
      return {
        ok: false,
        reason: "task no longer at the review window the prompt was built for",
        detail: `phase=${lockedState.phase} assessMode=${lockedState.assessMode} phaseChangedAt=${lockedState.phaseChangedAt.toISOString()} (at eligibility ${liveTaskState.phaseChangedAt.toISOString()})`,
        observedRevision: lockedRow.lifecycleVersion,
      };
    }

    if (await readTaskExecutionPaused(tx, { taskId: agent.taskId, agentId: agent.id }))
      return {
        ok: false,
        reason: "Task paused by user",
        detail: "",
        observedRevision: lockedRow.lifecycleVersion,
        quiet: true,
      };
    const hold = await coordinatorReviewDreamHold(tx, agent.id, agent.taskId, eligibility);
    if (hold) {
      return {
        ok: false,
        reason: hold.reason,
        detail: hold.detail,
        observedRevision: lockedRow.lifecycleVersion,
        quiet: true,
      };
    }

    const rows = await tx
      .update(agents)
      .set({ dreamingRequestedAt: now })
      .where(
        and(
          eq(agents.id, agent.id),
          eq(agents.state, "idle"),
          opts ? sql`clock_timestamp() < ${opts.notAfter.toISOString()}::timestamptz` : undefined,
          isNotNull(agents.pid),
          isNull(agents.intentionalStopAt),
          isNull(agents.dreamingRequestedAt),
          needsReviewDreamSql(),
          // The prompt's changelog window starts at this completion; a dream
          // that finished during the build makes it stale.
          reviewedThrough === undefined
            ? isNull(agents.lastDreamCompletedAt)
            : eq(agents.lastDreamCompletedAt, reviewedThrough),
          eq(agents.executionGeneration, agent.executionGeneration),
          eq(agents.turnIncarnationId, spawnIncarnationId),
        ),
      )
      .returning();
    if (rows[0]) {
      await reserveDreamInput(tx, rows[0], memoryPrompt, emitted, {
        phaseChangedAt: liveTaskState.phaseChangedAt.toISOString(),
      });
      // The dream input's events publish in this commit's publication group.
      emitted.collectIn(tx);
      return { ok: true };
    }

    const [loser] = await tx
      .select({
        state: agents.state,
        dreamingRequestedAt: agents.dreamingRequestedAt,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.id, agent.id))
      .limit(1);
    return {
      ok: false,
      reason: "coordinator no longer claimable",
      detail: loser
        ? `state=${loser.state} dreamingRequestedAt=${loser.dreamingRequestedAt?.toISOString() ?? "null"} generation=${String(loser.executionGeneration)} incarnation=${loser.turnIncarnationId ?? "null"} (claim held generation=${String(agent.executionGeneration)} incarnation=${spawnIncarnationId})`
        : "agent row gone",
      observedRevision: lockedRow.lifecycleVersion,
      // Losing to another quiescence caller is the case the conditional UPDATE
      // exists for, and that caller dreams on this one's behalf. Nothing is
      // lost, so it does not deserve a log line.
      ...(loser?.dreamingRequestedAt ? { quiet: true as const } : {}),
    };
  });
  if (!claim.ok) {
    if (!claim.quiet) {
      console.warn(
        `[lifecycle] coordinator dream declined for task ${agent.taskId} agent ${String(agent.id)}: ${claim.reason}` +
          ` (revision at eligibility ${String(liveTaskState.revision)}, now ${String(claim.observedRevision ?? "gone")})` +
          (claim.detail ? ` ${claim.detail}` : ""),
      );
    }
    return;
  }

  await emitted.publish(db);
}

/**
 * Legacy synchronous stop — used only in tests or when immediate stop is needed.
 *
 * Passing `cleanWorkspaceWith` says this agent is done with its worktree for
 * good, so the project's cleanup command may run in it. Pass it from the paths
 * that BURY an agent (retire, the coordinator's `stop_agent`); never from a
 * respawn, which stops the process only to start it again in the same directory
 * and would pay for a cold rebuild. It is a db handle rather than a flag so the
 * caller's connection (and a test's) is the one that writes the claim.
 */
export async function executeStopAgent(
  agent: typeof agents.$inferSelect,
  opts: { cleanWorkspaceWith?: AppDb } = {},
): Promise<void> {
  const rid = agent.runtimeId;
  if (!rid || !isRuntimeConnected(rid)) {
    throw new McpToolError("target runtime not connected");
  }
  if (agent.turnIncarnationId === null) {
    throw new McpToolError("target agent has no exact spawn incarnation");
  }
  await sendRuntimeCommand(
    rid,
    stopAgentCommand(String(agent.id), "stop", agent.executionGeneration, agent.turnIncarnationId),
    // Runtime cancellation joins file-upload jobs before publishing AgentExited.
    120_000,
  );
  // After the stop ack, so the runtime has already dropped the live handle and
  // the clean is not refused for an agent that is still in its map. Never
  // awaited for its result: the stop is what the caller asked for.
  if (opts.cleanWorkspaceWith !== undefined) {
    await cleanWorkspaceForStoppedAgent(opts.cleanWorkspaceWith, agent);
  }
}

/** Genuine automatic restart sends allowed per window; manual starts reset at their send boundary. */

/**
 * Arm or adopt one durable automatic start. Errored recovery charges at send;
 * reconnect and dependency waiting keep the restart budget unchanged.
 * `ok` proves durable ownership, not a running process. Policy refusals such as
 * nudge-loop and retirement require explicit user recovery.
 */
export async function tryAutoRespawn(
  db: AppDb,
  agentId: number,
  options?: {
    authority?: SessionAuthority;
    /** Only reconnect auto-resume can transfer the interrupted turn. */
    reconnect?: { runtimeId: string; spawnIncarnationId: string | null };
    /**
     * The row this caller claims to own. A durable spawn owner passes it so a
     * generation that moved on, or an agent another spawner already took live,
     * costs no restart attempt and never reaches `respawnAgent`.
     */
    expect?: { executionGeneration: number; states: readonly AgentState[] };
  },
): Promise<{
  ok: boolean;
  refused?:
    | "cap"
    | "spawn_error"
    | "spawn_failed"
    | "nudge_loop"
    | "live_process"
    | "stale"
    | "retired"
    | "manual_replacement"
    | "recycle_stop_pending"
    | "quota_delay"
    | "goal_acceptance_freeze"
    | "runtime_offline"
    | "task_paused";
}> {
  const rows = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  const agent = rows[0];
  if (!agent) return { ok: false, refused: "spawn_error" };
  if (await readTaskExecutionPaused(db, { taskId: agent.taskId, agentId }))
    return { ok: false, refused: "task_paused" };
  const [host] = await db
    .select({ kind: tasks.kind, workflowId: tasks.workflowId })
    .from(tasks)
    .where(eq(tasks.id, agent.taskId))
    .limit(1);
  if (host && isPatHost(host)) return { ok: false, refused: "retired" };
  const expect = options?.expect;
  if (
    expect !== undefined &&
    (agent.executionGeneration !== expect.executionGeneration ||
      !expect.states.includes(agent.state))
  ) {
    return { ok: false, refused: "stale" };
  }

  // The shared automatic-recovery rules (`db/lifecycle.ts`): a pending validator
  // recycle stop, the nudge-loop / repository-invalidation circuit breakers, a
  // retired row, a quota delay still in the future. Retirement is the subtle
  // one: `retireAgent` preserves `stopReason: execution_repo_invalidated` as the
  // durable record of why that agent died, so the retire reason never lands on
  // such a row and the `errorType` rule is what refuses it. Modelling retirement
  // as its own durable field (rather than as a stop reason that a fence can
  // outrank) is the real fix and is tracked separately.
  const refusal = automaticRecoveryRefusal(
    agent,
    new Date(),
    await quotaAutoResumeForAgent(db, agent),
  );
  if (refusal !== null) return { ok: false, refused: refusal };

  // Live-process guard (auto path only): never auto-spawn a second process for
  // an agent whose previous one is still running. A live process always has a
  // non-null pid (cleared by AgentExited/SpawnFailed) on a connected runtime.
  // Without this, a transient errored flap (e.g. the runtime re-emitting a stale
  // quota_exceeded during session-resume warm-up) lets the delivery errored
  // branch call tryAutoRespawn while the resumed process is alive — the runtime
  // rejects the duplicate with `SpawnFailed: agent already exists` and the live
  // process gets orphaned. Queued inputs stay pending and drain when the live
  // process next idles, so no input is lost. (Manual respawn deliberately skips
  // this — a user clicking Start on a live-but-errored row is an explicit
  // in-place recovery, not a duplicate spawn.)
  if (agent.pid !== null && agent.runtimeId && isRuntimeConnected(agent.runtimeId)) {
    console.warn(
      `[lifecycle] tryAutoRespawn ${String(agentId)} skipped — process already running (pid ${String(agent.pid)})`,
    );
    return { ok: false, refused: "live_process" };
  }

  const identity = {
    taskId: agent.taskId,
    agentId: agent.id,
    executionGeneration: agent.executionGeneration,
  };
  const reconnect = options?.reconnect;
  const authority = options?.authority;
  if (authority && reconnect && authority.runtimeId !== reconnect.runtimeId)
    return { ok: false, refused: "stale" };
  const armed = reconnect
    ? await (authority
        ? authority.runFenced(db, (tx) =>
            armReconnectSpawnRepairInTransaction(tx, { ...identity, ...reconnect }),
          )
        : db.transaction((tx) =>
            armReconnectSpawnRepairInTransaction(tx, { ...identity, ...reconnect }),
          ))
    : await armAgentSpawnRepairInTransaction(db, { ...identity, purpose: "runtime_reconnect" });
  if (!armed) return { ok: false, refused: "stale" };
  await publishArmedAgentSpawnRepair(db, armed);
  await dispatchAgentSpawnRepair(db, armed.effectId);
  return { ok: true };
}

const AUTO_RESUME_CANDIDATE_PAGE_SIZE = 64;

/**
 * Auto-resume agents that were interrupted by a runtime crash/redeploy — NOT
 * ones the user deliberately stopped. Called from the `ActiveAgents` reconnect
 * handler once per runtime after its snapshot reconciliation.
 *
 * A candidate is an agent on this runtime that:
 * - is `unknown` (the reconnect reconciliation stamps interrupted agents unknown),
 * - has a `sessionId` (so `respawnAgent` can resume the CLI transcript),
 * - carries no intentional-stop / graceful-shutdown / dreaming marker
 *   (`intentionalStopAt` / `shutdownRequestedAt` / `dreamingRequestedAt` all NULL),
 * - is not held by the nudge_loop circuit breaker — NULL-safe: `AgentExited`
 *   sets `errorType=NULL`, so a plain `errorType <> 'nudge_loop'` would drop
 *   every NULL row (SQL `unknown`), matching zero agents; use IS DISTINCT FROM,
 * - is not parked on an unexpired quota window,
 * - belongs to a live canonical phase whose task-agent dreaming/quota owners
 *   permit recovery. Dormant assessment remains parked.
 *
 * Each candidate goes through `tryAutoRespawn` (respecting the 3/10-min restart
 * cap and live-process guard), never raw `respawnAgent`. Failures are logged and
 * do not abort the rest.
 *
 * The reconnect transaction reserves any owed Continue alongside the spawn
 * owner. The replacement's first idle drains the durable input.
 */
export function autoResumeCandidatesQuery(
  tx: AppDbOrTx,
  input: {
    runtimeId: string;
    now: Date;
    limit: number;
    excludeAgentIds?: ReadonlySet<number>;
    excludedTaskIds?: ReadonlySet<string>;
  },
) {
  const excludedIds = [...(input.excludeAgentIds ?? [])];
  return tx
    .select({
      agent: {
        id: agents.id,
        wireName: agents.wireName,
        taskId: agents.taskId,
        sessionId: agents.sessionId,
        intentionalStopAt: agents.intentionalStopAt,
        stopReason: agents.stopReason,
        shutdownRequestedAt: agents.shutdownRequestedAt,
        dreamingRequestedAt: agents.dreamingRequestedAt,
        retryNotBefore: agents.retryNotBefore,
        errorType: agents.errorType,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
      },
      state: taskStateRows,
    })
    .from(agents)
    .innerJoin(taskStateRows, eq(agents.taskId, taskStateRows.taskId))
    .innerJoin(tasks, eq(agents.taskId, tasks.id))
    .where(
      and(
        eq(agents.runtimeId, input.runtimeId),
        taskExecutionUnpausedSql({ taskId: sql`${tasks.id}`, agentId: sql`${agents.id}` }),
        sql`NOT (${tasks.kind} = 'manager' AND ${tasks.workflowId} IS NULL)`,
        eq(agents.state, "unknown"),
        isNotNull(agents.sessionId),
        isNull(agents.intentionalStopAt),
        isNull(agents.stopReason),
        isNull(agents.shutdownRequestedAt),
        isNull(agents.dreamingRequestedAt),
        // A recycled validator not respawned since its confirmed stop is done
        // with its process; only a repair delivery brings it back.
        sql`NOT (${agents.validatorRecycleStopConfirmedAt} IS NOT NULL AND (${agents.lastSpawnAt} IS NULL OR ${agents.lastSpawnAt} <= ${agents.validatorRecycleStopConfirmedAt}))`,
        sql`${agents.errorType} IS DISTINCT FROM 'nudge_loop'`,
        sql`${agents.errorType} IS DISTINCT FROM 'execution_repo_invalidated'`,
        sql`coalesce(${agents.errorType}, '') NOT IN ('spawn_failed','repo_not_ready','code_target_spawn_refused','restart_loop')`,
        // Any retry marker belongs to the scheduler replacement flow, including
        // a due marker on an unknown row after the old process exits. Reconnect
        // recovery owns only rows with no retry owner.
        isNull(agents.retryNotBefore),
        inArray(taskStateRows.phase, ["setup", "plan", "execute", "assess"]),
        or(ne(taskStateRows.phase, "assess"), ne(taskStateRows.assessMode, "dormant")),
        sql`NOT EXISTS (
          SELECT 1
          FROM agents AS task_agents
          WHERE task_agents.task_id = tasks.id
            AND task_agents.state = 'dreaming'
        )`,
        sql`NOT EXISTS (
          SELECT 1
          FROM agents AS task_agents
          WHERE task_agents.task_id = tasks.id
            AND (task_agents.pid IS NOT NULL OR task_agents.state NOT IN ('unknown', 'errored'))
            AND ${isQuotaBlockingNowSql("task_agents", input.now)}
        )`,
        ...(excludedIds.length === 0 ? [] : [notInArray(agents.id, excludedIds)]),
        input.excludedTaskIds?.size
          ? notInArray(agents.taskId, [...input.excludedTaskIds])
          : undefined,
      ),
    )
    .orderBy(asc(agents.id))
    .limit(input.limit);
}

export async function resumeInterruptedAgents(
  db: AppDb,
  runtime: string | ResumeInterruptedAgentsInput,
  options?: {
    excludeAgentIds?: ReadonlySet<number>;
    authority?: SessionAuthority;
  },
): Promise<void> {
  const runtimeId = typeof runtime === "string" ? runtime : runtime.runtimeId;
  const excludeAgentIds =
    typeof runtime === "string" ? options?.excludeAgentIds : runtime.excludeAgentIds;
  const authority = typeof runtime === "string" ? options?.authority : runtime.authority;
  const snapshotAgents = typeof runtime === "string" ? undefined : runtime.snapshotAgents;

  let read;
  try {
    read = await db.transaction(async (tx) => {
      if (authority) await authority.assertHeld(tx);
      const now = await taskStateDbNow(tx);
      const rows = await autoResumeCandidatesQuery(tx, {
        runtimeId,
        now,
        limit: AUTO_RESUME_CANDIDATE_PAGE_SIZE,
        excludeAgentIds,
        excludedTaskIds: typeof runtime === "string" ? undefined : runtime.excludedTaskIds,
      });
      return { now, rows };
    });
  } catch (error) {
    if (error instanceof SessionSupersededError && typeof runtime === "string") return;
    throw error;
  }

  for (const candidate of read.rows) {
    const c = candidate.agent;
    // SQL performs broad eligibility and bounds the page. Keep the composite
    // predicate as the final exact mirror, especially for snapshot identity
    // and timezone behavior, rather than growing a second source of truth.
    try {
      const runtimeFact = snapshotAgents?.get(c.id);
      const currentIdentity =
        runtimeFact?.present === true
          ? runtimeFact.identity
          : {
              executionGeneration: c.executionGeneration,
              spawnIncarnationId: c.turnIncarnationId,
            };
      const eligibility = isAutoResumeEligible(taskStateFromRow(candidate.state), {
        executionPaused: await readTaskExecutionPaused(db, { taskId: c.taskId, agentId: c.id }),
        agentId: String(c.id),
        sessionId: c.sessionId,
        intentionalStopAt: c.intentionalStopAt,
        stopReason: c.stopReason,
        shutdownRequestedAt: c.shutdownRequestedAt,
        isDreaming: c.dreamingRequestedAt !== null,
        // The exact mirror of the SQL fence above, and general for the same
        // reason. The contract calls this `quota_or_window_blocked`; since the
        // column generalized, that code covers any armed retry.
        quotaBlocked: c.retryNotBefore !== null && c.retryNotBefore.getTime() >= read.now.getTime(),
        outsideRuntimeWindow: false,
        repoInvalidated: c.errorType === "execution_repo_invalidated",
        nudgeLoopTripped: c.errorType === "nudge_loop",
        storedExecutionGeneration: c.executionGeneration,
        storedSpawnIncarnationId: c.turnIncarnationId,
        currentExecutionGeneration: currentIdentity.executionGeneration,
        currentSpawnIncarnationId: currentIdentity.spawnIncarnationId,
      });
      if (!eligibility.eligible) continue;
      const res = await tryAutoRespawn(db, c.id, {
        authority,
        // The candidate query selected a dead row. Carry that as an ownership
        // claim so this resume and a concurrent Start or spawn repair cannot
        // both take the same generation live.
        expect: {
          executionGeneration: c.executionGeneration,
          states: DEAD_SPAWN_STATES,
        },
        reconnect: { runtimeId, spawnIncarnationId: c.turnIncarnationId },
      });
      if (!res.ok) {
        console.warn(
          `[lifecycle] resumeInterruptedAgents: agent ${String(c.id)} (${c.wireName}) not resumed — ${res.refused ?? "unknown"}`,
        );
      }
    } catch (err) {
      if (err instanceof SessionSupersededError) throw err;
      console.warn(
        `[lifecycle] resumeInterruptedAgents: agent ${String(c.id)} (${c.wireName}):`,
        err,
      );
    }
  }
}

/**
 * Respawn an agent that is in "unknown" or "errored" state (exited/disconnected/failed).
 * Determines the agent type (manager/coordinator/worker), rebuilds its
 * initial prompt, signs a fresh JWT, and spawns on a connected runtime.
 * Preserves sessionId for conversation resumption.
 *
 * When `opts.manual === true`, the auto-respawn counter is reset (the user
 * explicitly requested the start, so we want to give the agent a fresh
 * window of automatic recovery if it errors again).
 */
/**
 * Transport-boundary fence for a spawn. The send is the point of no return:
 * after it the runtime owns a live process, so the last thing checked before
 * the wire is that the task is not an archived failure and that this execution
 * generation still stands.
 *
 * This is a `dispatchFence`, not a `beforeDispatch` hook, and the difference is
 * the whole point. A hook that checks and then returns has released its locks
 * by the time `ws.send` runs, so an archive committing in that gap still gets
 * its process started. Here `dispatch()` is called INSIDE the transaction that
 * holds the task row, so an `archive_error_closure` either commits first (and
 * this refuses) or waits behind this send (and its post-commit teardown then
 * sees a live agent row and stops it). Rows are locked task-then-agent, the
 * order the kernel and `transitionAgentToLiveAtomically` use.
 */
export function dispatchSpawnFenced(
  db: AppDb,
  opts: SpawnFenceOptions,
  dispatch: () => void,
): Promise<void> {
  return withUnsentDispatchContention(
    "agent spawn fence",
    (send) => sendSpawnFenced(db, opts, () => send?.()),
    dispatch,
  );
}

interface SpawnFenceOptions {
  agentId: number;
  taskId: string;
  executionGeneration: number;
  /** Session that selected this spawn; locked first, through the send. */
  authority?: SessionAuthority;
  coverageFences?: readonly CoverageFence[];
  lockOwners?: (tx: AppDbOrTx) => Promise<void>;
  expectedSpawnIncarnationId?: string;
  expectedRuntimeId?: string;
  expectedManagerAuthority?: boolean;
  linkedRepoOwners?: readonly LinkedRepoOwner[];
  requireCurrentLinkedSlug?: boolean;
  gitRepoOwner?: LinkedRepoOwner;
  repoExpiries?: readonly SpawnRepoExpiry[];
}

async function sendSpawnFenced(
  db: AppDb,
  opts: SpawnFenceOptions,
  dispatch: () => void,
): Promise<void> {
  await db.transaction(async (tx) => {
    await limitLockWaits(tx);
    const [scope] = await tx
      .select({ projectId: tasks.projectId, accountId: projects.accountId })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, opts.taskId))
      .limit(1);
    if (!scope) throw new SessionSupersededError("Task disappeared before spawn dispatch");
    const expiries = opts.repoExpiries ?? [];
    const remoteAccounts = spawnCredentialAccounts(expiries);
    await lockExecutionCredentialCoverage(tx, scope.accountId, remoteAccounts, async () => {
      if (opts.authority) await opts.authority.assertHeld(tx);
      else if (remoteAccounts.length)
        throw new SessionSupersededError("Spawn runtime session is missing");
    });
    await lockNormalWorkAccounts(tx, { accountIds: [scope.accountId] });
    await assertCoverageFences(tx, opts.coverageFences ?? []);
    const runtimeId = opts.expectedRuntimeId;
    if (
      remoteAccounts.length &&
      (!runtimeId ||
        !(await lockRuntimeReachabilityForProject(tx, runtimeId, scope.projectId, {
          accountId: scope.accountId,
        })))
    )
      throw new SessionSupersededError("Runtime is no longer reachable by the task project");
    await lockNormalWorkProjects(tx, [
      scope.projectId,
      ...expiries.flatMap(({ remote }) => (remote ? [remote.witness.anchor.projectId] : [])),
    ]);
    if (opts.gitRepoOwner && !hasBoundMainCredential(expiries))
      throw new SessionSupersededError("Spawn repository requires bound credential evidence");
    const legacyLinked = (opts.linkedRepoOwners ?? []).filter(
      (repo) => !isBoundLinkedCredential(expiries, repo),
    );
    if (legacyLinked.length)
      throw new SessionSupersededError(
        "Linked spawn repository requires bound credential evidence",
      );
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, opts.taskId))
      .for(TASK_ROW_LOCK)
      .limit(1);
    if (task === undefined) {
      throw new SessionSupersededError("Task disappeared before spawn dispatch");
    }
    if (task.projectId !== scope.projectId)
      throw new SessionSupersededError("Task project changed before spawn dispatch");
    if (
      remoteAccounts.length &&
      runtimeId &&
      !(await lockRuntimeEligibilityForTask(tx, runtimeId, { ...task, accountId: scope.accountId }))
    )
      throw new SessionSupersededError("Runtime placement changed before spawn dispatch");
    if (isPatHost(task)) throw new SessionSupersededError("PAT hosts cannot run agents");
    if (task.errorArchivedAt !== null) {
      throw new SessionSupersededError("Task was archived after it failed; spawn refused");
    }
    const [row] = await tx
      .select({
        managerAuthority: agentManagerAuthoritySql(agents.id),
        branchName: agents.branchName,
        wireName: agents.wireName,
        executionRepo: agents.executionRepo,
        worktreePath: agents.worktreePath,
        executionGeneration: agents.executionGeneration,
        incarnation: agents.turnIncarnationId,
        runtimeId: agents.runtimeId,
        pid: agents.pid,
        intentionalStopAt: agents.intentionalStopAt,
      })
      .from(agents)
      .where(and(eq(agents.id, opts.agentId), eq(agents.taskId, opts.taskId)))
      .for("update")
      .limit(1);
    if (!row || row.executionGeneration !== opts.executionGeneration) {
      throw new SessionSupersededError("Agent execution generation moved before spawn dispatch");
    }
    await assertAgentDataRemovalCleared(
      tx,
      runtimeId ?? opts.authority?.runtimeId ?? row.runtimeId,
      opts.agentId,
    );
    if (
      opts.expectedSpawnIncarnationId !== undefined &&
      (row.incarnation !== opts.expectedSpawnIncarnationId ||
        row.pid !== null ||
        row.intentionalStopAt !== null ||
        (opts.expectedRuntimeId !== undefined && row.runtimeId !== opts.expectedRuntimeId))
    )
      throw new SessionSupersededError("Exact spawn owner changed before dispatch");
    if (
      opts.expectedManagerAuthority !== undefined &&
      row.managerAuthority !== opts.expectedManagerAuthority
    )
      throw new SessionSupersededError("Manager authority changed before spawn dispatch");
    assertParkedSpawn(row, expiries);
    await assertParkDispatch(
      tx,
      task,
      opts.agentId,
      row.wireName,
      expiries.find((e) => e.legacyPark)?.legacyPark,
      freezeCodeTargetLaunch(task),
    );
    if (opts.gitRepoOwner) assertSpawnGitExecution(opts.gitRepoOwner, row.executionRepo);
    if (await readTaskExecutionPaused(tx, { taskId: opts.taskId, agentId: opts.agentId }))
      throw new TaskExecutionPausedBeforeDispatchError();
    await opts.lockOwners?.(tx);
    await assertSpawnRepositoryCredentials(
      tx,
      task,
      row.executionRepo,
      expiries,
      opts.linkedRepoOwners,
      opts.requireCurrentLinkedSlug,
    );
    await checkRetainedAccess(
      tx,
      remoteAccounts.map(({ anchor }) => anchor),
    );
    dispatch();
  });
}

function needsDurableAutomaticRespawn(
  opts: { spawnAttempt?: RuntimeSpawnAttempt; manual?: boolean } | undefined,
): boolean {
  return opts?.spawnAttempt === undefined && opts?.manual !== true;
}

export async function respawnAgent(
  db: AppDb,
  agentId: number,
  opts?: {
    manual?: boolean;
    authority?: SessionAuthority;
    spawnIncarnationId?: string;
    /** Already committed by the declarative effect dispatcher. */
    spawnAttempt?: RuntimeSpawnAttempt;
    /** Lease that owns the unsent runtime attempt during repository revalidation. */
    spawnAttemptLeaseToken?: string;
    now?: Date;
    /** Runtime-effect lease marker, committed at the transport send boundary. */
    beforeSpawnDispatch?: BeforeRuntimeDispatch;
    /** Runtime-effect transaction that calls the synchronous socket send. */
    spawnDispatchFence?: (
      dispatch: () => void,
      coverageFences: readonly CoverageFence[],
    ) => Promise<void>;
    spawnDispatchPolicyForLaunch?: (launch: PreparedAgentLaunch) => DispatchPolicy;
    spawnDispatchFenceForLaunch?: (
      dispatch: () => void,
      launch: PreparedAgentLaunch,
    ) => Promise<void>;
    autoResumeOnQuota?: boolean;
    codeTargetLaunch?: CodeTargetLaunch;
    firstStart?: boolean;
    /** Fresh follow-up branch; provider session resume remains independent. */
    freshBranch?: boolean;
    firstStartParentBranch?: string;
    firstStartExpectedParentSha?: string;
    /** Canonical first-start list, shared with its immutable prompt snapshot. */
    firstStartLinkedRepos?: readonly LinkedRepoWorkspace[];
    /** Snapshot owned by an outer user-action admission check. */
    expectedExecutionGeneration?: number;
    /**
     * States the row must still be in when the live transition takes the agent
     * lock. A durable recovery owner passes the dead states so a manual Start
     * that beat it to `working` (pid still NULL) cannot be double-spawned.
     */
    expectedStates?: readonly AgentState[];
  },
): Promise<"stale" | undefined> {
  const commitProjectId = sql<
    string | null
  >`coalesce(${agents.executionRepo}->>'projectId', ${tasks.projectId})`;
  const projectPinnedDispatch = opts?.spawnAttempt !== undefined;
  const [snapshot] = await db
    .select({
      agent: agents,
      managerAuthority: agentManagerAuthoritySql(agents.id),
      task: tasks,
      project: projects,
      savedRemote: projectGitRemotes,
      unpaused: taskExecutionUnpausedSql({
        taskId: sql`${agents.taskId}`,
        agentId: sql`${agentId}`,
      }),
      workflow: workflows,
      user: users,
      commitProjectId,
      commitEmailOverride: projectGitEmailSql(commitProjectId, tasks.createdBy),
      pinnedRuntime: runtimes,
      pinnedEligible: runtimeTaskEligibilitySql(),
      pinnedConnected: runtimeConnectedSql(opts?.now),
      validator: roles.isValidator,
      validationReservation: {
        validationId: validations.id,
        runtimeId: validations.reservedRuntimeId,
      },
    })
    .from(agents)
    .leftJoin(tasks, eq(tasks.id, agents.taskId))
    .leftJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(
      projectGitRemotes,
      projectPinnedDispatch
        ? and(
            eq(projectGitRemotes.id, tasks.remoteId),
            eq(projectGitRemotes.projectId, tasks.projectId),
            eq(projectGitRemotes.accountId, projects.accountId),
          )
        : sql`false`,
    )
    .leftJoin(workflows, eq(workflows.id, tasks.workflowId))
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(runtimes, eq(runtimes.id, tasks.runtimeId))
    .leftJoin(roles, eq(roles.id, agents.roleId))
    .leftJoin(
      validations,
      and(
        eq(validations.status, "running"),
        eq(validations.validatorAgentId, agents.id),
        eq(validations.validatorExecutionGeneration, agents.executionGeneration),
      ),
    )
    .where(eq(agents.id, agentId))
    .limit(1);
  if (!snapshot) throw new McpToolError("agent not found");
  let agent = snapshot.agent;
  if (!snapshot.unpaused) throw new TaskExecutionPausedBeforeDispatchError();
  if (
    opts?.expectedExecutionGeneration !== undefined &&
    agent.executionGeneration !== opts.expectedExecutionGeneration
  ) {
    return "stale";
  }
  // Cheap pre-check. The binding one runs under the agent row lock inside
  // `transitionAgentToLive`.
  if (opts?.expectedStates !== undefined && !opts.expectedStates.includes(agent.state)) {
    return "stale";
  }
  if (validatorRecycleStopArmed(agent)) {
    throw new McpToolError(VALIDATOR_RECYCLE_STOP_PENDING);
  }

  const task = snapshot.task;
  if (!task) throw new McpToolError("task not found");
  if (isPatHost(task)) throw new McpToolError("PAT hosts cannot run agents");

  // Cheap pre-check so the ordinary case fails fast with a readable message
  // before any runtime work. The binding check runs under the task row lock in
  // `transitionAgentToLiveAtomically`.
  if (task.errorArchivedAt !== null) {
    throw new McpToolError("task was archived after it failed; duplicate it to continue");
  }

  if (needsDurableAutomaticRespawn(opts)) {
    if (agent.errorType === EXECUTION_REPO_INVALIDATED)
      throw new ExecutionRepoUnavailableError(
        "Agent execution target is invalidated; manual Start is required",
      );
    const armed = await armAgentSpawnRepairInTransaction(db, {
      taskId: agent.taskId,
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      purpose: "runtime_reconnect",
    });
    if (armed === null) return "stale";
    await publishArmedAgentSpawnRepair(db, armed);
    await dispatchAgentSpawnRepair(db, armed.effectId);
    return;
  }

  if (
    opts?.manual === true &&
    opts.spawnAttempt === undefined &&
    agent.errorType !== EXECUTION_REPO_INVALIDATED
  ) {
    await requestBrowserAgentRespawn(db, {
      projectId: task.projectId,
      taskId: task.id,
      agentId: agent.id,
      commandId: crypto.randomUUID(),
      userId: "manual-respawn",
    });
    return;
  }

  const invalidateUnsentManualStart = async (attempt: RuntimeSpawnAttempt, leaseToken: string) =>
    withNotificationPublicationTransaction(db, async (tx) => {
      await opts?.authority?.assertHeld(tx);
      const owner = await lockLifecycleTaskPrefixState(tx, attempt.taskId);
      if (!owner?.state || owner.state.phase === "closed") return false;
      const [currentTask] = await tx.select().from(tasks).where(eq(tasks.id, attempt.taskId));
      if (currentTask?.errorArchivedAt !== null) return false;
      const [current] = await tx
        .select()
        .from(agents)
        .where(and(eq(agents.id, attempt.agentId), eq(agents.taskId, attempt.taskId)))
        .for("update");
      if (
        !current ||
        current.runtimeId !== attempt.runtimeId ||
        current.executionGeneration !== attempt.executionGeneration ||
        current.turnIncarnationId !== attempt.spawnIncarnationId ||
        current.pid !== null ||
        current.processUnconfirmedAt !== null ||
        current.runtimeSpawnAcceptedIncarnationId !== null ||
        current.errorType === EXECUTION_REPO_INVALIDATED ||
        (current.state !== "unknown" && current.state !== "errored") ||
        (currentTask.codeTarget && current.wireName === "coordinator") ||
        (current.executionRepo?.kind === "git" && current.executionRepo.legacyPark) ||
        (await readTaskExecutionPaused(tx, { taskId: currentTask.id, agentId: current.id }))
      )
        return false;
      if (!(await readStoredExecutionMismatch(tx, currentTask, current))) return false;
      await invalidatedStartTarget(tx, currentTask, current);
      const lease = await lockActiveEffectLeaseForCommit(tx, {
        id: attempt.effectId,
        leaseToken,
        attemptState: "claimed",
      });
      if (lease.outcome !== "applied" || lease.effect.dispatchedAt !== null) return false;
      await invalidateLockedAgentExecutionTargets(tx, [current]);
      return true;
    });

  const loadPreparation = async (reader: AppDb, startingAgent: typeof agents.$inferSelect) => {
    const db = reader;
    const agent = startingAgent;
    const project = snapshot.project;
    if (!project) throw new McpToolError("project not found");

    let executionTarget: AgentExecutionTarget;
    let freshExecutionReset = false;
    try {
      executionTarget = await resolveStoredAgentExecutionTarget(
        db,
        agent,
        project,
        snapshot.savedRemote ? { task, project, remote: snapshot.savedRemote } : undefined,
      );
    } catch (err) {
      if (
        task.codeTarget &&
        agent.wireName === "coordinator" &&
        (err instanceof ExecutionRepoUnavailableError || err instanceof TaskRepositoryUnavailable)
      )
        throw new CodeTargetRepositoryMismatchError(
          `The code target checkout is unavailable: ${err.message}`,
        );
      if (agent.executionRepo?.kind === "git" && agent.executionRepo.legacyPark) throw err;
      if (
        !opts?.manual ||
        err instanceof ExecutionRepoSupersededError ||
        !(err instanceof ExecutionRepoUnavailableError || err instanceof TaskRepositoryUnavailable)
      )
        throw err;
      if (agent.errorType !== EXECUTION_REPO_INVALIDATED) {
        if (!opts.spawnAttempt || !opts.spawnAttemptLeaseToken) throw err;
        return {
          repositoryMismatch: {
            attempt: opts.spawnAttempt,
            leaseToken: opts.spawnAttemptLeaseToken,
          },
        };
      }
      if (agent.pid !== null) throw err;
      const runtimeId = agent.runtimeId;
      if (runtimeId !== null) {
        const removal = await db.transaction((tx) =>
          agentDataLaunchDecision(tx, runtimeId, agent.id),
        );
        if (removal.kind !== "clear")
          throw new AgentDataRemovalPendingError(removal.kind === "failed" ? removal.error : null);
      }
      executionTarget = await resolveNewAgentExecutionTarget(
        db,
        project.id,
        agent.roleId,
        task.codeTarget ? "required" : task.deliveryCode,
        task,
      );
      freshExecutionReset = true;
    }

    // Pick the normal task runtime for every workflow role.
    // Coordinators and workers must use the task's pinned runtime so every agent
    // on the task shares one bare clone — which is what makes coordinator →
    // worker branch integration work.
    const validationReservation =
      !opts?.spawnAttempt ||
      !startingAgent.executionRepo ||
      agent.executionGeneration !== startingAgent.executionGeneration
        ? await resolveValidationRuntimeReservation(db, {
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
          })
        : snapshot.validationReservation?.runtimeId == null
          ? null
          : {
              validationId: snapshot.validationReservation.validationId,
              runtimeId: snapshot.validationReservation.runtimeId,
            };
    let rt: typeof runtimes.$inferSelect;
    if (validationReservation !== null) {
      const [reservedRuntime] = await db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, validationReservation.runtimeId))
        .limit(1);
      if (!reservedRuntime || !(await isRuntimeEligibleForTask(db, reservedRuntime.id, task.id))) {
        throw new RuntimePlacementRefusedError(
          "reserved validation runtime is unavailable for this task",
        );
      }
      assertRuntimeLive(reservedRuntime);
      if (
        !(await isRuntimeConnectedDb(db, reservedRuntime.id)) ||
        !isRuntimeConnected(reservedRuntime.id)
      ) {
        throw new RuntimeOfflineError("reserved validation runtime is not connected");
      }
      rt = reservedRuntime;
    } else if (opts?.spawnAttempt && snapshot.pinnedRuntime) {
      // Advisory pinned placement is read with the task. Dispatch still takes
      // fresh runtime/membership locks and the exact socket/session fence.
      const pinned = snapshot.pinnedRuntime;
      if (!snapshot.pinnedEligible)
        throw new RuntimePlacementRefusedError("Pinned runtime cannot start this task");
      if (!snapshot.pinnedConnected)
        throw new RuntimeOfflineError(
          `Task is pinned to runtime "${pinned.name}" which is currently disconnected`,
        );
      rt = pinned;
    } else {
      // `agentId` matters on the unpinned path. Without it the affinity step would return the lowest-id
      // sibling's host — usually the coordinator's — and relocate this agent off
      // the machine holding its own scratch workspace and transcript.
      // Live selection: this spawn sends inline; durable callers re-arm and wait
      // for an idle runtime's wake.
      rt = await resolveLiveTaskRuntime(
        db,
        { ...task, accountId: project.accountId },
        { agentId: agent.id, now: opts?.now },
      );
    }

    // Preserve the session that selected this spawn all the way through its
    // command wait and any compensation. Non-session entry points capture the
    // currently installed token here; legacy/test rows without a durable
    // activeConnectionId have no session that can meaningfully own the write.
    if (opts?.authority && opts.authority.runtimeId !== rt.id) return "stale";
    if (!opts?.spawnAttempt && (await removalPending(db, rt.id, agent.id))) {
      const decision = await db.transaction((tx) => agentDataLaunchDecision(tx, rt.id, agent.id));
      if (decision.kind !== "clear")
        throw new AgentDataRemovalPendingError(decision.kind === "failed" ? decision.error : null);
    }
    const spawnAuthority =
      opts?.authority ?? (rt.activeConnectionId ? authorityForRuntime(rt.id) : null);
    if (rt.activeConnectionId && !spawnAuthority) return "stale";

    if (opts?.spawnAttempt?.effectiveLaunch === undefined) {
      // Validate adapter+model against the chosen runtime — keyed on the agent's
      // OWN agentConfig, not role.agent. The agent's config is the source of truth
      // for what model the user picked (composer for coord/manager, or pre-created
      // role default for workers); role.agent is only used at the explicit
      // user-input write sites (spawnCoordinator, startTask,
      // preCreateWorkflowAgents). Reading role.agent here would silently flip a
      // user-selected opus → role-default sonnet on every respawn.
      let adapterAvailable = false;
      let modelAvailable = false;
      for (const a of rt.availableAdapters as readonly RuntimeAdapterEntry[]) {
        if (a.id === agent.agentConfig.type) {
          adapterAvailable = true;
          if (a.models.some((m) => m.id === agent.agentConfig.model)) modelAvailable = true;
        }
      }
      if (!adapterAvailable) {
        throw new McpToolError(
          `adapter "${agent.agentConfig.type}" is not available on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
        );
      }
      if (!modelAvailable) {
        throw new McpToolError(
          `model "${agent.agentConfig.model}" is not available for adapter "${agent.agentConfig.type}" on runtime "${rt.name}" — agent "${agent.wireName}" needs to be updated`,
        );
      }
    }

    return {
      agent,
      project,
      executionTarget,
      freshExecutionReset,
      rt,
      validationReservation,
      spawnAuthority,
    };
  };
  const startingAgent = agent;
  const preparation =
    opts?.spawnAttempt && agent.executionRepo
      ? await withReadConnection(db, (reader) => loadPreparation(reader, startingAgent))
      : await loadPreparation(db, agent);
  if (preparation === "stale") return "stale";
  if ("repositoryMismatch" in preparation && preparation.repositoryMismatch) {
    const { attempt, leaseToken } = preparation.repositoryMismatch;
    if (!(await invalidateUnsentManualStart(attempt, leaseToken))) return "stale";
    throw new AgentDataRemovalPendingError(null);
  }
  const {
    agent: preparedAgent,
    project,
    executionTarget,
    freshExecutionReset,
    rt,
    validationReservation,
    spawnAuthority,
  } = preparation;
  const committedLaunch = opts?.spawnAttempt?.effectiveLaunch;
  agent = committedLaunch
    ? {
        ...preparedAgent,
        agentConfig: {
          type: committedLaunch.adapterType,
          model: committedLaunch.model,
          ...(committedLaunch.effort === null ? {} : { effort: committedLaunch.effort }),
        },
      }
    : preparedAgent;

  // Determine agent type and build appropriate prompt
  const jwtRole = managerAuthorityRole({
    ...agent,
    taskKind: task.kind,
    workflowId: task.workflowId,
  });
  let renderInitialPrompt: () => Promise<string>;
  // A FACTORY, not a value: every variant's `parentBranch` is derived from the
  // project's repo columns, which a repo-less project does not have. Deferring
  // this branch lazily means it is never computed for a spawn
  // that will not carry a git config at all.
  let gitWorktree: (repo: RepoConfig) => GitConfigInput["worktree"];
  let branchName = executionTarget.snapshot.readOnly
    ? ""
    : agent.branchName ||
      (jwtRole === "coordinator"
        ? (task.codeTarget?.branch ??
          (await agentBranchName(db, task, COORDINATOR_WIRE_NAME, "", project.branchNameTemplate)))
        : "");
  const freshConversationBranch =
    opts?.freshBranch === true && task.executionPolicy.retention === "conversation";
  // Manager authority adds linked context without changing placement or worktree type.
  let linkedRepos: LinkedRepoWorkspace[] = [];

  const managerAuthority = snapshot.managerAuthority;
  const attempt = opts?.spawnAttempt;
  const credentialUse = attempt ? await readSpawnCredentialUse(db, attempt) : null;
  if (credentialUse) assertParkedSpawn(agent, credentialUse.expiries, true);
  if (executionTarget.snapshot.kind === "git" && executionTarget.snapshot.legacyPark) {
    const park = executionTarget.snapshot.legacyPark;
    if (
      agent.worktreePath !== park.worktreePath ||
      rt.id !== park.runtimeId ||
      (park.localBranch && agent.branchName !== park.localBranch.branch) ||
      agent.executionGeneration !== (park.wakeGeneration ?? park.executionGeneration)
    )
      throw new SessionSupersededError("Parked execution moved");
  }
  const reissueRepo = credentialUse?.renewRepo;
  const boundLinked = credentialUse?.expiries.filter(
    ({ remote }) => remote?.linkedBranch !== undefined,
  );
  // An exact metadata-only legacy witness preserves scalar preparation, not
  // authorization to bind or renew a converted credential on this command.
  const prepareLinkedCredentials = credentialUse === null || credentialUse.kind === "legacy";
  const requireCurrentLinkedSlug = opts?.firstStart === true && credentialUse === null;
  if (managerAuthority && executionTarget.snapshot.kind === "scratch") {
    if (opts?.firstStartLinkedRepos !== undefined) {
      linkedRepos = boundLinked?.length
        ? await restoreLinkedSpawnCredentials(
            db,
            task.projectId,
            opts.firstStartLinkedRepos,
            boundLinked,
            reissueRepo,
          )
        : [...opts.firstStartLinkedRepos];
    } else {
      const frozen = await loadScratchManagerLinkedRepos(db, {
        agent,
        hostProject: project,
        runtimeId: rt.id,
        prepareCredentials: prepareLinkedCredentials,
        credentialUse,
      });
      if (frozen !== null) linkedRepos = frozen;
      else if (boundLinked?.length)
        throw new SessionSupersededError("Original linked spawn manifest changed");
      else if (opts?.firstStart === true && credentialUse === null)
        linkedRepos = await resolveLinkedRepoWorkspaces(db, {
          hostProject: project,
          runtimeId: rt.id,
        });
    }
  }

  if (
    reissueRepo &&
    !boundLinked?.length &&
    linkedRepos.some((repo) => credentialRepoIdentity(repo.repoUrl) === reissueRepo)
  ) {
    linkedRepos = await refreshFrozenLinkedRepoCredentials(db, linkedRepos, reissueRepo);
  }
  const mainExpiries = credentialUse?.expiries.filter(
    ({ remote }) => remote && remote.linkedBranch === undefined,
  );
  const mainExpiry = mainExpiries?.[0];
  const mainReissue =
    executionTarget.pinnedRepository && credentialUse
      ? mainExpiries?.length === 1 && mainExpiry
        ? restoreSpawnRepoCredential(executionTarget, mainExpiry)
        : (() => {
            throw new SessionSupersededError("Original bound spawn credential is missing");
          })()
      : undefined;

  if (task.workflowId) {
    if (jwtRole === "coordinator") {
      renderInitialPrompt = () =>
        buildCoordinatorInitialPrompt(db, {
          branchName,
          taskId: task.id,
          projectId: project.id,
          roleId: agent.roleId,
          adapterType: agent.agentConfig.type,
          model: agent.agentConfig.model,
          executionTarget,
          linkedRepos,
        });
    } else {
      renderInitialPrompt = () =>
        buildInitialPrompt(db, {
          taskId: task.id,
          projectId: project.id,
          roleId: agent.roleId,
          adapterType: agent.agentConfig.type,
          model: agent.agentConfig.model,
          executionTarget,
          wireName: agent.wireName,
        });
      // First activation of a pre-created worker: generate the branch name.
      if (!branchName && !executionTarget.snapshot.readOnly) {
        branchName = await agentBranchName(
          db,
          task,
          agent.wireName,
          "",
          project.branchNameTemplate,
        );
      }
    }
    gitWorktree = (repo) => ({
      type: "Branch",
      parentBranch: opts?.firstStartParentBranch ?? taskBaseBranch(task, repo),
      branch: branchName,
      ...(opts?.firstStart && task.startPointRequestSha
        ? { startPointSha: task.startPointRequestSha }
        : {}),
      ...(opts?.firstStartExpectedParentSha === undefined
        ? {}
        : { expectedParentSha: opts.firstStartExpectedParentSha }),
      // Destination freshness does not change a goal child's local-only parent namespace.
      ...(task.goalTaskId != null
        ? { localStartPoint: true }
        : freshConversationBranch
          ? { localStartPoint: false, preserveExistingBranch: false }
          : jwtRole === "coordinator" &&
              task.kind === "goal" &&
              !opts?.firstStart &&
              !opts?.freshBranch
            ? { preserveExistingBranch: true }
            : {}),
    });
  } else {
    renderInitialPrompt = () =>
      buildCoordinatorInitialPrompt(db, {
        branchName,
        taskId: task.id,
        projectId: project.id,
        roleId: agent.roleId,
        adapterType: agent.agentConfig.type,
        model: agent.agentConfig.model,
        executionTarget,
        linkedRepos,
      });
    gitWorktree = (repo) => ({
      type: "Branch",
      parentBranch: opts?.firstStartParentBranch ?? taskBaseBranch(task, repo),
      branch: branchName,
      ...(task.goalTaskId != null
        ? { localStartPoint: true }
        : freshConversationBranch
          ? { localStartPoint: false, preserveExistingBranch: false }
          : task.kind === "goal" && !opts?.firstStart && !opts?.freshBranch
            ? { preserveExistingBranch: true }
            : {}),
    });
  }

  // A validator respawned mid-review relaunches detached at the commit it
  // reviews; a resumed session must not wake up on its own branch.
  const reviewHeadSha =
    jwtRole !== "coordinator" ? await runningReviewHeadShaForValidator(db, agent.id) : null;
  if (reviewHeadSha !== null) {
    const branchWorktree = gitWorktree;
    gitWorktree = (repo) => {
      const worktree = branchWorktree(repo);
      return worktree.type === "Branch" && worktree.preserveExistingBranch !== true
        ? { ...worktree, reviewHeadSha }
        : worktree;
    };
  }

  const codeTargetLaunch =
    agent.wireName === "coordinator" && task.codeTarget
      ? (opts?.codeTargetLaunch ??
        opts?.spawnAttempt?.codeTargetLaunch ??
        freezeCodeTargetLaunch(task))
      : undefined;
  if (codeTargetLaunch) {
    assertCodeTargetRepository(task, executionTarget, codeTargetLaunch);
    branchName = codeTargetLaunch.branch;
    gitWorktree = (repo) => codeTargetWorktree(codeTargetLaunch, taskBaseBranch(task, repo));
  }
  if (executionTarget.snapshot.readOnly) branchName = "";

  // Durable starts already own admission and bypass transitionAgentToLive.
  // Reserve a freshly allocated branch independently so retries reuse it even
  // when the project's template or the task label changes before dispatch.
  if (opts?.spawnAttempt && !codeTargetLaunch && agent.branchName === "" && branchName !== "") {
    // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- One-time branch reservation; the committed field is published through a source declaration.
    const [reserved] = await db
      .update(agents)
      .set({ branchName })
      .where(and(eq(agents.id, agent.id), eq(agents.branchName, "")))
      .returning({ branchName: agents.branchName });
    if (reserved) {
      branchName = reserved.branchName;
      await declareTaskEntitySources(db, task.id, ["agents"]);
    } else {
      const [current] = await db
        .select({ branchName: agents.branchName })
        .from(agents)
        .where(eq(agents.id, agent.id))
        .limit(1);
      if (!current?.branchName) return "stale";
      branchName = current.branchName;
    }
  }

  // Build the process-generation claim once.  A fresh execution reset must
  // publish this boundary BEFORE touching the runtime: otherwise a delivery
  // that starts after StopAgent has been dispatched can still observe the old
  // idle/blocked/live-errored row and type into the process being destroyed.
  // Administrative starts use this live projection while claiming capacity.
  // A durable runtime_spawn/runtime_wake keeps the lifecycle-owned state
  // unknown or errored until exact runtime evidence arrives; its effect row
  // owns the capacity slot in the meantime.
  const respawnState = {
    ...(opts?.spawnAttempt !== undefined || opts?.spawnIncarnationId === agent.turnIncarnationId
      ? clearedSpawnReservationValues
      : endedSpawnReservationValues()),
    pid: null,
    branchName,
    executionRepo: executionTarget.snapshot,
    executionProjectId: executionTarget.snapshot.projectId,
    ...(freshExecutionReset
      ? {
          executionGeneration: sql`${agents.executionGeneration} + 1`,
          sessionId: null,
          sessionProvisional: false,
          errorType: null,
        }
      : {}),
    // Clear any stale lifecycle flags from a prior cycle.
    shutdownRequestedAt: null,
    dreamingRequestedAt: null,
    dreamingQueuedAt: null,
    // A fresh process has no quota baggage from the prior cycle.
    ...CLEARED_RETRY_MARKER,
    // Direct live-state admission consumes the flag. Durable spawn dispatch
    // consumes it under its exact process lock. Reconnect captures demand first.
    resumeNudgePending: false,
    // Clear the intentional-stop marker: this is a resurrection to a live state.
    ...CLEARED_INTENTIONAL_STOP,
    // Manual respawn resets the lifetime automatic-start count and the provider
    // retry streak, and clears user-recoverable control-plane error fences.
    ...(opts?.manual
      ? {
          restartAttempts: 0,
          autoStartCount: 0,
          ...(agent.errorType === "nudge_loop" || isSpawnFailureFence(agent.errorType)
            ? { errorType: null }
            : {}),
        }
      : {}),
    ...stoppedAtFor("working"),
    ...runningTimeFor("working"),
  };
  const capacity: AgentLiveCapacityPolicy =
    validationReservation === null
      ? { kind: "unreserved" }
      : {
          kind: "validation_reservation",
          validationId: validationReservation.validationId,
        };
  if (freshExecutionReset && opts?.manual === true && opts.spawnAttempt === undefined) {
    await dispatchInvalidatedManualAgentSpawn(db, {
      taskId: agent.taskId,
      agentId: agent.id,
      executionGeneration: agent.executionGeneration,
      executionRepo: executionTarget.snapshot,
    });
    return;
  }

  if (freshExecutionReset && opts?.spawnAttempt === undefined) {
    let claimed: typeof agents.$inferSelect | null;
    try {
      claimed = await transitionAgentToLive(db, {
        runtimeId: rt.id,
        agentId: agent.id,
        expectedExecutionGeneration: agent.executionGeneration,
        expectedStates: opts?.expectedStates,
        values: respawnState,
        capacity,
        authority: spawnAuthority,
        clearPendingInputs: true,
      });
    } catch (err) {
      if (
        err instanceof RuntimeCapacityExhaustedError ||
        err instanceof RuntimeCapacityReservationError
      ) {
        throw new McpToolError(err.message, { cause: err });
      }
      throw err;
    }
    if (!claimed) {
      throw new ExecutionRepoUnavailableError("Agent execution reset was already claimed");
    }
  }

  if (!freshExecutionReset && opts?.manual === true && opts.spawnAttempt === undefined) {
    const current = await readTaskLifecycleState(db, agent.taskId);
    if (current?.phase !== "closed") {
      await clearErrorOccurrenceForManualStart(db, {
        agentId: agent.id,
        executionGeneration: agent.executionGeneration,
        lastErrorAt: agent.lastErrorAt,
      });
      await dispatchManualAgentSpawn(db, {
        taskId: agent.taskId,
        agentId: agent.id,
        executionGeneration: agent.executionGeneration,
      });
      return;
    }
  }

  // Note: agentConfig is intentionally NOT in this update — it's owned by the
  // explicit user-input spawn sites (spawnCoordinator, startTask,
  // manager first-chat admission) and worker pre-creation (preCreateWorkflowAgents).
  // Respawn is pass-through for model identity.
  const durableSpawnEffectOwnsAdmission = opts?.spawnAttempt !== undefined;
  if (!freshExecutionReset && !durableSpawnEffectOwnsAdmission) {
    let claimed: typeof agents.$inferSelect | null;
    try {
      claimed = await transitionAgentToLive(db, {
        runtimeId: rt.id,
        agentId: agent.id,
        expectedExecutionGeneration: agent.executionGeneration,
        expectedStates: opts?.expectedStates,
        expectedRuntimeId: opts?.spawnAttempt?.runtimeId,
        expectedSpawnIncarnationId: opts?.spawnAttempt?.spawnIncarnationId,
        expectedPid: opts?.spawnAttempt ? null : undefined,
        values: respawnState,
        capacity,
        authority: spawnAuthority,
      });
    } catch (err) {
      if (
        err instanceof RuntimeCapacityExhaustedError ||
        err instanceof RuntimeCapacityReservationError
      ) {
        throw new McpToolError(err.message, { cause: err });
      }
      throw err;
    }
    if (!claimed) return "stale";
  }

  // origin/main: an agent resuming an existing session reuses its immutable
  // per-session prompt snapshot instead of re-rendering. A fresh execution
  // reset is not a resume — `respawnState` clears `sessionId` and the spawn
  // below passes none — so it must re-render rather than resurrect the
  // superseded incarnation's prompt.
  const initialPrompt =
    !freshExecutionReset &&
    agent.promptSnapshot !== null &&
    (agent.sessionId !== null ||
      opts?.spawnIncarnationId !== undefined ||
      opts?.spawnAttempt !== undefined)
      ? agent.promptSnapshot
      : await renderInitialPrompt();

  const spawnGeneration = agent.executionGeneration + (freshExecutionReset ? 1 : 0);
  let declarativeCommandAccepted = false;
  let preparedSpawnIncarnationId = agent.turnIncarnationId;
  try {
    const token = await signMcpJwt(
      {
        sub: agent.wireName,
        task: formatTaskSessionClaim(task.number),
        projectId: project.id,
        role: jwtRole,
        executionGeneration: spawnGeneration,
      },
      getMcpJwtSecret(),
    );

    const taskUser = snapshot.user ?? undefined;

    const gitConfig = await buildExecutionSpawnGitConfig(db, executionTarget, {
      worktree: gitWorktree,
      user: taskUser,
      // The resolver ignores this value when a fresh reset selected another project.
      preloadedOverride: snapshot.commitProjectId
        ? { projectId: snapshot.commitProjectId, gitEmail: snapshot.commitEmailOverride }
        : undefined,
      wireName: agent.wireName,
      fresh: reissueRepo !== undefined && !mainReissue,
      renew: mainExpiry?.repoUrl === reissueRepo ? mainReissue : undefined,
      retained: mainExpiry?.repoUrl !== reissueRepo ? mainReissue : undefined,
    });
    // A role edit cannot change the checkout kind frozen at conversion.
    const assignedBranchOnly = gitConfig?.legacyPark
      ? !!gitConfig.legacyPark.localBranch
      : !executionTarget.snapshot.readOnly &&
        reviewHeadSha === null &&
        (agent.wireName === "coordinator" || !snapshot.validator);
    if (gitConfig && assignedBranchOnly) gitConfig.assignedBranchOnly = true;
    if (gitConfig?.legacyPark?.localBranch) {
      const work = gitConfig.worktree;
      if (
        work.type !== "Branch" ||
        work.branch !== gitConfig.legacyPark.localBranch.branch ||
        work.adoptRemoteHead ||
        work.expectedRemoteHeadSha ||
        work.adoptLocalExpectedSha ||
        "startPointSha" in work ||
        "reviewHeadSha" in work ||
        !executionTarget.pinnedRepository ||
        (agent.wireName === "coordinator" && !preservesPark(task, work.branch, codeTargetLaunch))
      )
        throw new SessionSupersededError("Parked branch launch changed");
      const siblings = await prepareParkSiblings(
        db,
        agent.id,
        gitConfig.legacyPark,
        executionTarget.pinnedRepository,
      );
      if (siblings.length) gitConfig.legacyPark = { ...gitConfig.legacyPark, siblings };
    }
    await executeSpawnWorker({
      db,
      coordinatorRuntimeId: rt.id,
      workerAgentId: agent.id,
      executionGeneration: spawnGeneration,
      initialPrompt,
      mcpSessionToken: token,
      adapterType: agent.agentConfig.type,
      model: agent.agentConfig.model,
      effort: committedLaunch
        ? (committedLaunch.effort ?? undefined)
        : resolveSpawnEffort(agent.agentConfig, rt.availableAdapters),
      sessionId: freshExecutionReset ? undefined : (agent.sessionId ?? undefined),
      gitConfig,
      linkedRepos,
      requireCurrentLinkedSlug,
      autoResumeOnQuota: opts?.autoResumeOnQuota ?? project.autoResumeOnQuota,
      authority: spawnAuthority ?? undefined,
      spawnIncarnationId: opts?.spawnIncarnationId,
      onPreparedLaunch: (launch) => {
        preparedSpawnIncarnationId = launch.spawnIncarnationId;
      },
      spawnAttempt: opts?.spawnAttempt,
      codeTargetLaunch,
      beforeSpawnDispatch: opts?.beforeSpawnDispatch,
      spawnDispatchFence: opts?.spawnDispatchFence,
      spawnDispatchFenceForLaunch:
        opts?.spawnDispatchFenceForLaunch ??
        (opts?.spawnDispatchFence
          ? undefined
          : (dispatch, launch) =>
              dispatchSpawnFenced(
                db,
                {
                  agentId: agent.id,
                  taskId: task.id,
                  executionGeneration: spawnGeneration,
                  expectedSpawnIncarnationId: launch.spawnIncarnationId,
                  expectedRuntimeId: rt.id,
                  expectedManagerAuthority: managerAuthority,
                  linkedRepoOwners: launch.linkedRepoOwners,
                  requireCurrentLinkedSlug,
                  gitRepoOwner: launch.gitRepoOwner,
                  authority: spawnAuthority ?? undefined,
                  coverageFences: launch.coverageFences,
                  repoExpiries: launch.repoExpiries,
                },
                dispatch,
              )),
      spawnDispatchPolicyForLaunch:
        opts?.spawnDispatchPolicyForLaunch ??
        (opts?.spawnDispatchFence === undefined && opts?.spawnDispatchFenceForLaunch === undefined
          ? (launch) =>
              spawnOwnerPolicy.descriptor({
                agentId: agent.id,
                taskId: task.id,
                executionGeneration: spawnGeneration,
                expectedSpawnIncarnationId: launch.spawnIncarnationId,
                expectedRuntimeId: rt.id,
                expectedManagerAuthority: launch.fingerprint.audience === "manager",
                linkedRepoOwners: launch.linkedRepoOwners,
                requireCurrentLinkedSlug,
                gitRepoOwner: launch.gitRepoOwner,
                coverageFences: [...(launch.coverageFences ?? [])],
                repoExpiries: launch.repoExpiries,
              })
          : undefined),
    });
    declarativeCommandAccepted = opts?.spawnAttempt !== undefined;
    const verification = await verifySpawnExecutionGeneration(db, {
      agentId: agent.id,
      runtimeId: rt.id,
      generation: spawnGeneration,
      spawnIncarnationId: preparedSpawnIncarnationId ?? undefined,
      snapshot: executionTarget.snapshot,
      authority: spawnAuthority ?? undefined,
    });
    if (verification === "stale") return "stale";
  } catch (err) {
    // A refused dispatch means this session lost authority; the replacement
    // still owns this execution generation, so compensating would corrupt it.
    if (!opts?.spawnAttempt && isAgentDataRemovalPendingError(err)) {
      const decision = await db.transaction((tx) => agentDataLaunchDecision(tx, rt.id, agent.id));
      throw new AgentDataRemovalPendingError(decision.kind === "failed" ? decision.error : null);
    }
    if (opts?.spawnAttempt && declarativeCommandAccepted) {
      throw new RuntimeSpawnPostAckError(err instanceof Error ? err : new Error(String(err)));
    }
    if (
      err instanceof Error &&
      (isRuntimeOfflineError(err) ||
        err.name === "CommandNotDispatchedError" ||
        err.name === "SessionSupersededError") &&
      (!(await isRuntimeConnectedDb(db, rt.id)) || !isRuntimeConnected(rt.id))
    ) {
      if (!opts?.spawnAttempt) {
        await parkUnsentSpawnExecutionGeneration(
          db,
          {
            agentId: agent.id,
            generation: spawnGeneration,
            runtimeId: rt.id,
            spawnIncarnationId: preparedSpawnIncarnationId,
          },
          null,
        );
      }
      throw new RuntimeOfflineError(err.message);
    }
    if (err instanceof SessionSupersededError) throw err;
    // Declarative dispatch owns classification centrally: a lost ACK must not
    // be turned into a synthetic spawn failure, while a proven refusal or
    // pre-dispatch error is compensated by its effect handler.
    if (opts?.spawnAttempt) throw err;
    await failSpawnExecutionGeneration(
      db,
      {
        agentId: agent.id,
        generation: spawnGeneration,
      },
      spawnAuthority,
      spawnFailureMarker(err as Error),
    );
    throw err;
  }

  if (task.runtimeId !== rt.id) {
    await pinTaskRuntime(db, task.id, rt.id, spawnAuthority ?? undefined);
  }
  return;
}
