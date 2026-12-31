import type { UncoverToolMetadata } from "@/lib/uncover-types";
import { uncCloudCapabilitiesSchema } from "@/server/unc-cloud/protocol";
import type {
  ResultAcceptanceRefusalCause,
  ResultAcceptanceRefusalDisposition,
} from "@/lib/result-acceptance-refusal";
import type { ChildTaskTransitionPayload } from "@/lib/child-task-transition";
import type { ExternalFailureOperation } from "@/lib/chat-failure-operation";
import type { RuntimeAdapterType, RuntimeModelTier } from "@/lib/adapter-types";
import type { HistoricalRuntimeSignal } from "@/server/runtime/protocol";
import type {
  FrozenDocumentManifestEntry,
  PendingAgentInputKind,
  GitProvider,
} from "@/server/db/schema";
import type { LegacyTaskStatus, TaskStateTransitionEvent } from "@/lib/task-state/events";
import type { GoalBaseProvisionIntent } from "@/lib/task-state/first-start-provision";
import type { AgentLifecycleEventPayload, TaskLifecycleEventPayload } from "@/lib/lifecycle-events";
import { z } from "zod";
/** Typed JSON payloads stored in jsonb columns (no `unknown`). */

/** Frozen presentation data attached to one Result item. */
export type ResultDisplayMetadata = Readonly<Record<string, JsonValue>>;

/** Sanitized provider acknowledgement captured with a frozen Result snapshot. */
export type ResultProviderReceipt = Readonly<Record<string, JsonValue>>;

export type SystemInputKind =
  | PendingAgentInputKind
  | "task_notice"
  | "finish_task_nudge"
  | "validation_assignment"
  // Transcript-only records of a question or answer exchanged with the
  // coordinator of a parent or child task. Never pending inputs.
  | "cross_task_question"
  | "cross_task_answer";

/** Admission-time display facts, independent of the agent's framed input. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type IntegrationInputPresentationJson = {
  provider: string;
  eventType: string;
  channel?: { id: string; provider: string; kind: string; closed?: true };
  author:
    | { kind: "member"; userId: string; providerUserId?: string; login?: string }
    | { kind: "external"; providerUserId: string; login?: string }
    | { kind: "bot"; providerUserId?: string; login?: string }
    | { kind: "machine" };
};

/** An agent's accepted post intent, not a delivery receipt. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type ChannelPostJson = {
  channelId: string;
  provider: string;
  kind: string;
  text: string;
  fileCount: number;
  opIds: string[];
};

export type ChatDeliveryFailureCause =
  | "retired"
  | "needs_manual_start"
  | "stopped"
  | "loop_breaker"
  | "suppressed"
  | "refused"
  | "ttl"
  | "deliberate_stop";

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type ChatRouteRecipient = {
  agentId: number | null;
  roleId: string;
  wire: string;
};

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type RouteFailure = {
  recipient: ChatRouteRecipient;
  cause:
    | Exclude<ChatDeliveryFailureCause, "deliberate_stop">
    | "plan_replaced"
    | "result_superseded"
    | "not_joinable"
    | "validation_refused"
    | "witness_missing";
  message?: string;
};

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type ChatInputOrigin = {
  userChatEventId: string;
  recipient: ChatRouteRecipient | null;
  attemptId: string;
};

/** Same as wire `adapter_type` / `Handshake.availableAdapters[].id`. */
export type RuntimeAdapterId = RuntimeAdapterType;

export type RuntimeModelEntry = Readonly<{
  id: string;
  family?: string;
  version?: string;
  label?: string;
  resolvesTo?: string;
  /** Max context-window tokens — `undefined` if the runtime didn't supply it. */
  contextLength?: number;
  /** Max single-response output tokens — `undefined` if not supplied. */
  outputLimit?: number;
  /**
   * Supported reasoning-effort levels for this model, e.g. `["low","medium","high"]`.
   * `undefined`/absent = the model has no effort setting. No entry is marked
   * default — "no effort selected" means no flag is passed to the CLI, so the
   * adapter's own default wins.
   */
  efforts?: readonly string[];
  /** Capability tier the adapter assigns. Absent: the adapter does not classify it. */
  tier?: RuntimeModelTier;
}>;

export type RuntimeAdapterEntry = Readonly<{
  id: RuntimeAdapterId;
  name: string;
  models: readonly RuntimeModelEntry[];
}>;

/** One window of provider rate-limit utilisation. */
export type UsageWindow = Readonly<{
  utilizationPct: number;
  /** ISO 8601 UTC, or `null` if the reset string couldn't be parsed. */
  resetsAt: string | null;
}>;

/** Snapshot from a single adapter's latest usage report on this runtime. */
export type RuntimeUsageSnapshot = Readonly<{
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  sevenDaySonnet: UsageWindow | null;
  /** ISO 8601 UTC. */
  capturedAt: string;
}>;

/**
 * Per-adapter snapshot store. Each adapter that supports a usage probe
 * gets its own slot keyed by
 * adapter id. Adapters with no probe are simply absent from the record.
 */
export type RuntimeUsageByAdapter = Readonly<
  Partial<Record<RuntimeAdapterId, RuntimeUsageSnapshot>>
>;

export type AgentConfig = Readonly<{
  type: RuntimeAdapterType;
  model: string;
  /**
   * Optional reasoning-effort level, e.g. `"high"`. Absent = no flag is sent
   * to the CLI adapter, so its own default wins. Must be one of the selected
   * model's `RuntimeModelEntry.efforts` — reconciliation drops it otherwise.
   */
  effort?: string;
}>;

/** Inspectable identity of the prompt captured for one provider session. */
export type AgentPromptSnapshotFingerprint = Readonly<{
  version: 1;
  audience: "manager" | "coordinator" | "worker" | "validator" | "goalie" | "collab";
  agentConfig: Readonly<{
    type: RuntimeAdapterType;
    model: string;
    /** Normalized to null because a snapshot cannot leave absence open to reinterpretation. */
    effort: string | null;
  }>;
}>;

/** Exact, versioned value stored in `projects.poll_guardrail_settings`. */
export type PollGuardrailSettings = Readonly<{
  version: 1;
  revision: number;
  mode: "off" | "nudge" | "nudge_then_interrupt";
  audienceMask: number;
  windowMs: number;
  nudgeThreshold: number;
  interruptThreshold: number;
  interruptDelayMs: number;
}>;

export type PollEpisodeNudgeAction = Readonly<{
  version: 1;
  status: "returned";
  requestedAt: string;
  completedAt: string;
  triggerEventId: string | null;
  runLength: number;
  outcome: "mcp_error_returned";
}>;

export type PollEpisodeInterruptStatus =
  | "pending"
  | "claimed"
  | "dispatching"
  | "applied"
  | "skipped"
  | "failed"
  | "unconfirmed";

export type PollEpisodeInterruptOutcome =
  | "applied"
  | "no_active_turn"
  | "incarnation_mismatch"
  | "turn_mismatch"
  | "settings_changed"
  | "episode_resolved"
  | "gate_resolved"
  | "pending_input"
  | "agent_not_working"
  | "runtime_unavailable"
  | "identity_missing"
  | "ack_failed"
  | "confirmation_timeout";

export type PollEpisodeInterruptAction = Readonly<{
  version: 1;
  status: PollEpisodeInterruptStatus;
  requestedAt: string;
  triggerEventId: string | null;
  runLength: number;
  runtimeId: string | null;
  pid: number | null;
  claimAttempts: number;
  claimToken?: string;
  claimedAt?: string;
  claimExpiresAt?: string;
  dispatchStartedAt?: string;
  completedAt?: string;
  pendingInputCount?: number;
  outcome?: PollEpisodeInterruptOutcome;
  reason?: string;
  error?: string;
}>;

/** Bounded one-nudge/one-interrupt audit stored inline on a polling episode. */
export type PollEpisodeActions = Readonly<{
  nudge?: PollEpisodeNudgeAction;
  interrupt?: PollEpisodeInterruptAction;
}>;

/**
 * Per-task worker model overrides set in the task setup view. Maps a worker
 * role id → the `AgentConfig` to spawn that role's worker(s) with instead of
 * the role default. Read by `preCreateWorkflowAgents` at worker pre-creation;
 * absent/missing entries fall back to `role.agent`.
 */
export type WorkerAgentOverrides = Readonly<Record<string, AgentConfig>>;

/**
 * Per-workflow agent defaults. Maps every participating role id
 * (coordinator included) to the config this workflow uses instead of the
 * role's project-wide default. A task override still wins over this value.
 */
export type WorkflowAgentOverrides = Readonly<Record<string, AgentConfig>>;

/** One active Playwright browser session on the agent's runtime. */
export type PlaywrightSession = Readonly<{
  name: string;
  browser: string;
  /** Unix epoch milliseconds when the session was started. */
  startedAt: number;
}>;

type TokenQuad = Readonly<{
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}>;

/**
 * Denormalized token usage stored on the agents row.
 * `main` is overwritten on each `TokenUsage` runtime signal (cumulative snapshot).
 * `subagent` is accumulated (+=) on each `SubagentMessage` signal that carries tokenUsage.
 * The column is NULL until the first signal of either kind arrives.
 */
export type AgentTokenUsageJson = Readonly<{
  main?: TokenQuad;
  subagent?: TokenQuad & { runs: number };
}>;

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type ArtifactRefData = Readonly<Record<string, JsonValue>>;

export type MessageChoicesJson = readonly string[];

export type UserQuestionItemsJson = readonly { content: string; choices?: string[] }[];

/**
 * The documents a `request_document_access` question asks the user to grant,
 * stored on its question todo. `version` starts at 1 and grows on every merge,
 * so a browser answer to an older list can be refused.
 */
export interface DocumentAccessRequestJson {
  version: number;
  documents: readonly { ref: string; title: string; documentId: string }[];
  messages: readonly string[];
}

export interface ForgeItemIntent {
  host: string;
  repoId: string;
  targetKind: "issue" | "pr";
  number: number;
}

export interface ChannelAttachmentItemJson extends ForgeItemIntent {
  ref: string;
  provider: "github" | "gitlab";
  title: string;
  url: string;
}

export interface ChannelAttachmentRequestJson {
  version: number;
  items: readonly ChannelAttachmentItemJson[];
  messages: readonly string[];
}

/**
 * One role name shadowed by a Slack workspace principal, produced by the
 * background roster scan (`server/integrations/slack/roster.ts`) and stored on
 * `project_integrations.rosterWarnings`.
 *
 * `match: "prefix"` is not a lesser finding than `"exact"`: a workspace group
 * handled `@tech-team` shadows the role `tech` in Slack's composer
 * autocomplete, so a human typing `@tech` never produces a role mention at all.
 */
export type SlackRosterWarning = Readonly<{
  /** The unc role name (or the reserved `unc` alias) being shadowed. */
  roleName: string;
  /** The colliding workspace name/handle, lowercased. */
  workspaceName: string;
  kind: "user" | "usergroup";
  match: "exact" | "prefix";
}>;

/**
 * An answer accepted from an external transport whose delivery has not finished
 * — the payload of `todos.pending_answer`. See that column's comment for why it
 * exists and how the claim works.
 *
 * `answers` is stored positionally, exactly as `answerQuestionCore` consumes it:
 * one entry per item of `todos.questions` (or a single entry for a legacy
 * single-question todo), so a resume reconstructs the original call rather than
 * re-deriving it from prose.
 *
 * `byUserId` is the unc user who submitted — recorded because who ANSWERED may
 * not be who was asked (an `ask_user` re-addressed to a substitute), and because
 * a resume must attribute the delivery to the original submitter rather than to
 * whoever happened to press the button again.
 */
export type SlackModalPendingAnswerJson = Readonly<{
  answers: readonly string[];
  byUserId: string;
  /** Bare `users.name` of the submitter, resolved once at claim time. */
  byUserName: string;
  /**
   * The claim's fencing token, and NOT a reliable record of when the person
   * pressed Submit.
   *
   * It starts as the submission clock; a takeover re-stamps it
   * with the takeover's clock to transfer ownership, and every marker write and
   * the final clear are keyed on the current value. After one takeover it says
   * when the repair ran. Read `humanSubmittedAtMs` for the human's clock.
   */
  submittedAtMs: number;
  /**
   * When the person pressed Submit, written once at claim time and never
   * rewritten.
   *
   * The takeover re-stamp is a `jsonb_set` on `{submittedAtMs}` alone, so this
   * survives any number of repairs — which is the point. What an agent is told
   * about WHEN a human answered has to stay the human's clock even when the
   * delivery that carries it runs minutes later in a different process.
   *
   * Optional only because a claim written before this field existed can still be
   * sitting in a row; on those the repair path falls back to the value it
   * observed before its own takeover.
   */
  humanSubmittedAtMs?: number;
  /** Which transport accepted it. Only Slack today; named so a second one cannot be silently assumed. */
  via: "slack";
  /**
   * True once `answerQuestionAsUser` has been ENTERED for this claim.
   *
   * Written before the call, not after, and that ordering is the whole point.
   * `delivered` is written after the call returns, so a process that dies
   * between the two leaves a todo that IS completed by our answer while the
   * claim still says it was never delivered. Deciding from `delivered` alone,
   * the resume would read that as "somebody else answered", discard the claim,
   * and permanently lose the thread record it was holding everything needed to
   * write.
   *
   * So the two flags answer two different questions: `attempted` says the
   * completion could be OURS, `delivered` says it definitely is. On an
   * `already completed` error the difference decides between finishing the
   * record and discarding a losing answer.
   */
  attempted?: boolean;
  /**
   * True once the answer has reached the asking agent.
   *
   * The claim records how far it got, because "the todo is completed" cannot say
   * WHO completed it. On a resume both the ordinary case (we delivered, the
   * thread post failed) and the race (someone answered in the web UI between our
   * claim and our delivery) present as a completed todo with our claim still
   * attached — and they need opposite handling: finish the record, or discard it
   * so no losing answer is published.
   */
  delivered?: boolean;
}>;

export type PendingAnswerJson = SlackModalPendingAnswerJson;

/** Task-bound provider-operation evidence. Times are ISO strings in JSON. */
export interface PullRequestOperationEvidence {
  /** Only the landing that opened this request may initiate reviewer automation. */
  firstPushId?: string;
  projectId: string;
  cycle: number;
  repoUrl: string;
  headBranch: string;
  baseBranch: string;
  deadlineAt: string;
  completedAt?: string;
  knownUnsent?: boolean;
  request?: {
    id: string;
    number: number;
    url: string;
    sourceRepositoryId: string;
    targetRepositoryId: string;
  };
  closure?: { kind: "abandoned" | "error_archived"; stamp: string };
  cleanup?: {
    cycle: number;
    kind: "abandoned" | "error_archived";
    stamp: string;
    disposition: "terminal" | "shared";
  };
  closeOccurredAt?: string;
  observedOpenAt?: string;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON identities support implicit index signatures.
export type SourceRepositoryIdentity = Readonly<{
  forgeRepoId: string | null;
  repoUrl: string;
  provider: GitProvider;
}>;

export type EntityRefJson =
  | { kind: "workflow"; workflowId: string }
  | { kind: "role"; roleId: string }
  /** `projectId` is set when the memory belongs to a linked project, not the host. */
  | { kind: "memory"; memoryId: number; projectId?: string }
  | { kind: "task"; taskDbId: string; projectId?: string }
  | { kind: "plan"; planId: string; taskDbId: string }
  | { kind: "todo"; todoSeq: number }
  /** A finding write (`report_finding`, `update_finding`, `finding_decision`)
   *  or `complete_validation` names the pass it touched, so the row's signals
   *  refresh the snapshot's `validations` slice the way the tRPC decision path
   *  does. `ref` is the canonical entity ref the transcript row opens: the
   *  finding `report_finding` created, or the pass `complete_validation`
   *  finished. Absent on rows whose args already name the finding. */
  | { kind: "validation"; validationId: string; ref?: string }
  /** Per-project document seq plus the exact immutable source the call read or
   *  produced. `sourceRef` is optional only for stored tool rows that predate
   *  canonical document identity on the event. */
  | { kind: "document"; documentSeq: number; sourceRef?: string; projectId?: string }
  | { kind: "wireframe"; wireframeSeq: number; sourceRef: string; projectId?: string };

/**
 * What a tool row shows and opens when neither its arguments nor `entityRef`
 * say it: facts only the tool knew when it ran.
 */
export type ToolRowTargetJson = Readonly<{
  /** The entity's name at the time of the call. */
  name?: string;
  /** The canonical ref of the entity the call produced. */
  ref?: string;
  /** The web page of what the call read. */
  url?: string;
  /** The staged memory version the call acted on; the stage itself can change later. */
  memory?: Readonly<{ seq: number; stageId: string }>;
}>;

/** One `memory_search` hit exactly as the agent received it. */
export type MemorySearchResultHit = Readonly<{
  projectId: string;
  seq: number;
  description: string;
  /** The hit is the caller's staged overlay, not the shared memory. */
  staged: boolean;
}>;

/** Machine-readable causes for cross-task goal lifecycle transitions. */
export type TaskStatusChangeReason =
  | "goal_child_failed"
  | "goal_cancelled"
  | "goal_completed"
  | "goal_failed";

/** A region comment on a plan. An empty `quote` is a note bound to no region. */
export type PlanCommentRecord = Readonly<{
  quote: string;
  body: string;
  /** Source lines of the region in the plan, when the surface recorded them. */
  line?: number;
  lineEnd?: number;
}>;

/** A code-review comment on one line of a diff. */
export type DiffCommentRecord = Readonly<{
  file: string;
  line: number;
  side: "old" | "new";
  body: string;
}>;

/** A document diff comment, with the text it quotes. */
export type DocumentDiffCommentRecord = Readonly<{
  field: "title" | "kind" | "body";
  side: "before" | "after";
  line?: number;
  quote: string;
  body: string;
}>;

/** A wireframe comment, with the element name the agent was given. */
export type WireframeCommentRecord = Readonly<{
  elementId: string;
  elementName: string;
  body: string;
}>;

export type ControlEvent =
  | Readonly<{ type: "UncoverRetracted"; ref: string }>
  | Readonly<{
      type: "TaskAutomaticDeliverySkipped";
      channelId: string;
      channelDisplayName?: string;
      reason: "origin_channel_only";
    }>
  | Readonly<{
      type: "TaskPullRequestNotAttached";
      prNumber: number;
      reason: "no_pr_follow_up_loop" | "account_is_being_deleted" | "project_is_being_deleted";
    }>
  | Readonly<{
      type: "TaskChannelDeliveryFailed";
      outboxId: string;
      channelId: string | null;
      operation: string;
      errorCode: string;
    }>
  | Readonly<{
      type: "IntegrationDeliveryFailed";
      deliveryId: string;
      provider: string;
      eventType: string;
      reason: "dead_letter" | "deferred_exhausted";
    }>
  | Readonly<{ type: "TaskChannelClosed"; channelId: string; reason: string }>
  | Readonly<{ type: "TaskResultChannelLost"; channelId: string; reason: string }>
  | Readonly<TaskStateTransitionEvent>
  | Readonly<{
      type: "McpToolCall";
      channelPost?: ChannelPostJson;
      uncover?: UncoverToolMetadata;
      /** Task/dedupe-key indexed command receipt, inspected only after the point lookup. */
      invocation?: { canonicalInput: string; response: JsonValue };
      tool: string;
      args: string;
      client?: "mem";
      entityRef?: EntityRefJson;
      /** Server-declared tool policy; the audit does not repeat committed creation publication. */
      taskListPublication?: "committed_creation";
      /** Server-only reference bindings; argument identities bind before execution, independently of results. */
      taskRefBindings?: {
        projectSlug: string;
        taskNumber: number | null;
        taskDbId: string | null;
        /** Immutable admission identity survives descendant/todo deletion and label reuse. */
        childAdmissionIds?: string[];
        /** Exact task-owned canonical spelling; absent for a bare task reference. */
        ref?: string;
      }[];
      /**
       * Set on `memory_search` calls — rank-ordered seqs of memories the search
       * returned (empty array when no hits). Consumed by the dreaming-phase
       * `loadZeroResultQueries` loader to surface searches the agent should
       * improve descriptions for.
       */
      resultSeqs?: number[];
      /**
       * Set on `memory_search` calls that read anything but the host alone:
       * the returned page with each hit's owning project (empty when no hits).
       */
      resultHits?: MemorySearchResultHit[];
      /**
       * The `memory_stages.id` of each staged `resultHits` entry (null for a
       * shared hit), index-aligned; written only when some hit is staged. A
       * separate member, not a hit key: a replica on the previous build
       * projects named fields only, so it omits this and still parses the row.
       */
      resultHitStageIds?: (string | null)[];
      /** The linked project of the call's argument ref, when not the host. */
      targetProjectId?: string;
      /**
       * Sent only to clients that negotiated it. A separate member, not an
       * `entityRef` kind: a replica on the previous build projects named fields
       * only, so it omits this and still parses the row.
       */
      rowTarget?: ToolRowTargetJson;
      /**
       * Server-only: the memory row id a `get_memory` call read. Replicas share
       * this as the worker get-before-write evidence (`engine/memory/agent-guards.ts`).
       */
      readMemoryId?: string;
    }>
  | Readonly<{
      type: "UserChat";
      commandId?: string;
      command?: Readonly<{ actorId: string; requestHash: string }>;
      userId: string;
      text: string;
      /** Durable replay receipt for an atomic browser Git sync. */
      gitSync?: Readonly<{ requestHash: string; baseBranch: string }>;
      followupIntent?: Readonly<{ kind: "closed_success_followup"; cycle: number }>;
      attachedChannelIds?: string[];
      channelAttachmentNotice?: string;
      /** Addressed to people only: recorded and notified, never delivered to an agent. */
      audience?: "people";
    }>
  | Readonly<{ type: "UserChatCancelled"; userId: string; triggeringEventId: string }>
  /** A user answer or dismissal closed this Claude survey step (`FeedbackRequested` row). */
  | Readonly<{ type: "FeedbackResolved"; agentId: string; requestEventId: string }>
  | Readonly<{
      type: "UserChatDeliveryFailed";
      triggeringEventId: string;
      reason: "dropped" | "ttl";
      cause?: ChatDeliveryFailureCause;
      attemptId?: string;
    }>
  | Readonly<{
      /** A task-chat message addressed to colleagues was routed server-side. */
      type: "UserChatRouted";
      triggeringEventId: string;
      attemptId: string;
      recipients: ChatRouteRecipient[];
      pendingRecipients: ChatRouteRecipient[];
      failures: RouteFailure[];
    }>
  | Readonly<{
      type: "UserChatDeliveryRetried";
      triggeringEventId: string;
      attemptId: string;
      command: Readonly<{ actorId: string; requestHash: string }>;
    }>
  | Readonly<{
      type: "UserChatRouteRetried";
      triggeringEventId: string;
      attemptId: string;
      recipients: ChatRouteRecipient[];
      command: Readonly<{ actorId: string; requestHash: string }>;
    }>
  | Readonly<{
      type: "UserChatRouteFailed";
      triggeringEventId: string;
      attemptId: string;
      recipient: ChatRouteRecipient;
      cause: RouteFailure["cause"];
      message?: string;
    }>
  | Readonly<{
      type: "UserChatAttemptDelivered";
      triggeringEventId: string;
      attemptId: string;
      recipient: ChatRouteRecipient | null;
    }>
  | Readonly<{
      type: "UserCreateTask";
      userId: string;
      number: string;
      status: LegacyTaskStatus;
      requirePlanApproval: "true" | "false";
    }>
  | Readonly<{
      type: "UserUpdateTaskStatus";
      userId: string;
      from: LegacyTaskStatus;
      to: LegacyTaskStatus;
      /** Present when another task caused this transition. */
      reason?: TaskStatusChangeReason;
      /** DB id of the task that caused this transition. */
      originTaskId?: string;
    }>
  | Readonly<{ type: "UserApprovePlan"; userId: string; planId: string; commandId?: string }>
  | Readonly<{
      type: "UserRejectPlan";
      commandId?: string;
      userId: string;
      planId: string;
      feedbackPreview: string;
      feedback?: string;
      commentCount?: number;
      /** The region comments sent with the rejection. Absent on rows written
       *  before the payload carried them. */
      comments?: PlanCommentRecord[];
    }>
  | Readonly<{
      type: "UserPlanComments";
      userId: string;
      planId: string;
      /** The browser command this act was recorded under. */
      commandId: string;
      /** Hash of the exact arguments, so a replayed command id is provably the same request. */
      requestHash: string;
      commentCount: number;
      /** Absent on rows written before the payload carried them. */
      comments?: PlanCommentRecord[];
    }>
  | Readonly<{
      type: "UserWireframeComments";
      userId: string;
      commandId: string;
      requestHash: string;
      wireframeRef: string;
      commentCount: number;
      feedback?: string;
      /** Absent on rows written before the payload carried them. */
      comments?: WireframeCommentRecord[];
    }>
  | Readonly<{
      type: "UserDiffComments";
      commandId?: string;
      resultId?: string;
      attemptId?: string;
      command?: Readonly<{ actorId: string; requestHash: string }>;
      userId: string;
      scope: "commit" | "uncommitted" | "task";
      /** Set for scope `commit`. */
      sha?: string;
      commentCount: number;
      /** Freeform note sent alongside the comments, in full. */
      feedback?: string;
      /** Absent on rows written before the payload carried them. */
      comments?: DiffCommentRecord[];
    }>
  | Readonly<{
      type: "UserResultDecision";
      userId: string;
      commandId: string;
      resultId: string;
      attemptId: string;
      decision: "accepted" | "merge_requested" | "merged" | "merge_failed" | "acceptance_returned";
      reason?: string;
    }>
  | Readonly<{
      type: "UserDocumentDiffComments";
      userId: string;
      commandId: string;
      requestHash: string;
      target:
        | Readonly<{ kind: "proposal_diff"; proposalRef: string }>
        | Readonly<{
            kind: "revision_diff";
            documentRef: string;
            fromRef: string | null;
            toRef: string;
          }>;
      commentCount: number;
      resultAttemptRef?: string;
      /** Freeform note sent alongside the comments, in full. */
      feedback?: string;
      /** The comments as submitted. Absent on rows that stored only the count. */
      comments?: DocumentDiffCommentRecord[];
      /** The task was closed: the comments were recorded, not queued for the coordinator. */
      undelivered?: "task_closed";
    }>
  | Readonly<{ type: "RuntimeDisconnected"; runtimeId: string; agentId: string }>
  | Readonly<{ type: "ConversationReset" }>
  | Readonly<{ type: "SystemAutoReview" }>
  | Readonly<{ type: "WebhookPrMerged"; prNumber: number; prUrl: string }>
  | Readonly<{ type: "WebhookPrClosed"; prNumber: number; prUrl: string }>
  | Readonly<{
      type: "WebhookCheckCompleted";
      prNumber: number;
      succeeded: string[];
      failed: string[];
      headSha?: string;
    }>
  | Readonly<{
      type: "WebhookMergeConflict";
      headSha?: string;
      prNumber: number;
      targetBranch: string;
      pipelineId?: number;
    }>
  | Readonly<{
      type: "WebhookMergeabilityChanged";
      prNumber: number;
      status: "checking" | "mergeable";
    }>
  | Readonly<{
      type: "ArtifactCreated";
      artifactType: string;
      title: string;
      subtitle?: string;
      url?: string;
      artifactId?: string;
      taskDbId?: string;
      targetProjectId?: string;
      memorySeq?: number;
      artifactSeq?: number;
    }>
  | Readonly<{ type: "StopAllAgents"; userId: string; stoppedCount: number }>
  | Readonly<{ type: "StopAgent"; userId: string; agentId: string; stopped: boolean }>
  | Readonly<{ type: "AgentDreamingStarted"; agentId: string; prompt?: string }>
  | Readonly<{
      type: "AutoRespawnRefused";
      agentId: string;
      attempts: number;
      windowMs?: number;
      limit?: "auto_start_cap" | "provider_retries";
    }>
  | Readonly<{
      type: "UserRespawnAgent";
      command?: Readonly<{ actorId: string; requestHash: string }>;
      attemptId?: string;
      executionGeneration?: number;
      spawnIncarnationId?: string | null;
      userId: string;
      agentId: string;
      taskStateSource?: Readonly<{ cycle: number; revision: number }>;
    }>
  | Readonly<{
      type: "UserDormantWakeRequested";
      commandId: string;
      requestHash: string;
      userId: string;
      dormantEventId: string;
    }>
  | ChildTaskTransitionPayload
  | Readonly<{
      type: "GoalFindingsDelivered";
      /** The goalie's brief, verbatim — the same string the coordinator got. */
      findings: string;
      /** The goal task, for the row's link. */
      goalTaskId: string;
      /** Its public `#N`. Denormalised because the transcript resolves nothing
       *  server-side and a row must be readable from the event alone. */
      goalTaskNumber: number;
    }>
  | Readonly<{
      type: "SystemInput";
      data?: { childAdmissionId: string };
      pendingInputId?: string;
      commandId?: string;
      kind: SystemInputKind;
      text: string;
      /** Agent that sent this. Absent for a human sender or a system-authored
       *  notice. Agent ids are reused across conversation resets, so this is
       *  only meaningful together with `senderWire`. */
      senderAgentId?: number;
      /** Durable wire name of the sender (`agents.wire_name`, or `user_<handle>`
       *  for a human) — the label the header renders, resolvable at replay time
       *  from the event alone. */
      senderWire?: string;
      /** Set when a human, not an agent, is the sender. */
      senderUserId?: string;
      /** Todo this message is about, for the `#seq` link. */
      todoSeq?: number;
      /** The sender's own content, without the delivery scaffolding wrapped
       *  around it in `text`. */
      body?: string;
      /** Cross-task kinds only: label of a recipient in another task, on a
       *  record of a message sent from this task (no local recipient). */
      recipientWire?: string;
      /** Cross-task kinds only: project of the child task on the other end,
       *  when it is a linked project rather than this task's own. */
      peerProjectId?: string;
      integration?: IntegrationInputPresentationJson;
    }>
  | Readonly<{
      type: "SystemInputSuppressed";
      pendingInputId: string;
      /** Transcript events carrying the input: the person's covering act
       *  (comments, plan rejection) first when there is one, then every
       *  correlated `SystemInput`. */
      systemInputEventIds: string[];
      status: "not_delivered" | "cancellation_unconfirmed";
      reason: string;
    }>
  | Readonly<{ type: "SystemPushFailed"; reason: string }>
  | Readonly<{ type: "SystemPublicationFailed"; reason: string }>
  | Readonly<{
      type: "SystemExternalFailed";
      operation: ExternalFailureOperation;
      reason: string;
      errorTail?: string;
    }>
  | Readonly<{ type: "PrePushHookStarted"; branch: string; timeoutSeconds: number }>
  | Readonly<{ type: "TaskSummaryPosted"; summary: string }>
  | Readonly<{
      type: "DocumentUpdated";
      documentId: string;
      /** Owning project identity. Optional only for rows written before
       *  cross-project document updates carried their target project. */
      documentProjectId?: string;
      /** Per-project sequence — the agent-facing id is `doc_<seq>`. */
      documentSeq: number;
      title: string;
      kind: string;
      version: number;
      action: "created" | "updated" | "patched" | "moved";
      operation?: string;
      moveDirection?: "out" | "in";
      /** The task at the other end of a document move. */
      moveTaskDbId?: string;
      moveTaskNumber?: number;
      text: string;
    }>
  | Readonly<{
      type: "ValidationStarted";
      validationId: string;
      kind: "plan" | "result";
      validatorWire: string;
      attempt: number;
    }>
  | Readonly<{
      type: "ResultAttemptSubmitted";
      resultId: string;
      attemptId: string;
      summary: string;
    }>
  | Readonly<{
      type: "ValidationCompleted";
      validationId: string;
      kind: "plan" | "result";
      validatorWire: string;
      attempt: number;
      /**
       * The report as the validator returned it. Immutable: decision and
       * repair state live on the snapshot. Absent on rows written before the
       * report rode the event.
       */
      summary?: string | null;
      findings?: {
        ref: string;
        severity: "BLOCKER" | "MAJOR" | "MINOR";
        title: string;
        detail: string | null;
        path: string | null;
      }[];
    }>
  | Readonly<{
      type: "ValidationErrored";
      validationId: string;
      kind: "plan" | "result";
      validatorWire: string;
      attempt: number;
    }>
  | Readonly<{
      type: "ValidationCancelled";
      validationId: string;
      kind: "plan" | "result";
      attempt: number;
      /** Why the pass stopped, e.g. "Validation cancelled because the Result was accepted." */
      reason?: string;
    }>
  | Readonly<{
      /**
       * One invocation against a custom MCP server, reported by its owning runtime.
       *
       * `status` is the call outcome: `error` for a transport failure, a JSON-RPC
       * error response, or a tool result with `isError: true`. `httpStatus` keeps
       * the transport code, so a tool failure is `error` with a 2xx status, and a
       * transport failure has status 0 or a non-2xx code. A call whose JSON-RPC
       * response the runtime could not read keeps the transport outcome.
       */
      type: "ExternalMcpCall";
      /** Server alias. */
      server: string;
      /** JSON-RPC method: "tools/call" | "resources/read" | "prompts/get". */
      method: string;
      /** params.name (tools/call, prompts/get) or params.uri (resources/read). */
      tool?: string;
      status: "ok" | "error";
      /** Transport code: 200 for stdio responses, the upstream code over HTTP, 0 when unreachable. */
      httpStatus?: number;
      /** Time from request start to the call's JSON-RPC response or transport failure. */
      latencyMs: number;
      /** Redacted failure text, at most 4096 bytes. Stdio tool failures end with the server's error log. */
      error?: string;
    }>
  | Readonly<Extract<HistoricalRuntimeSignal, { type: "McpStdioExited" }>>;

/** Stored runtime wire signal, sanitized and enriched on write. */
export type WireSignal = HistoricalRuntimeSignal;

/** Internal document facts. They never enter ControlEvent or runtime projections. */
export type InternalDocumentEventPayload =
  | Readonly<{
      type: "GoalDocumentPublicationRepairOpened";
      goalTaskId: string;
      headId: string;
      documentId: string;
      headProposalId: string;
      headGeneration: number;
      currentRevisionId: string;
      resultId: string;
      attemptId: string;
      currentRevisionRef: string;
      headProposalRef: string;
    }>
  | Readonly<{
      type: "GoalDocumentPublicationRepairSettled";
      repairEventId: string;
      headId: string;
      generation: number;
    }>
  | Readonly<{
      type: "GoalDocumentProposalStaged";
      sourceTask?: Readonly<{
        number: number;
        title: string;
        cycle: number;
        creatorWireName: string;
      }>;
      documentId: string;
      proposalId: string;
      headId: string;
      generation: number;
    }>
  | Readonly<{
      type: "TaskDocumentAttachmentChanged";
      operation: "grant" | "advance" | "revoke" | "access";
      attachmentId: string;
      documentId: string;
      previousRevisionRef: string | null;
      nextRevisionRef: string | null;
      /** Present on `access`: role and agent access before and after the change. */
      previousAccess?: Readonly<{ role: "reference" | "dependency"; agentAccess: "read" | "edit" }>;
      nextAccess?: Readonly<{ role: "reference" | "dependency"; agentAccess: "read" | "edit" }>;
      actor: Readonly<{ kind: "user" | "agent"; id: string | number }>;
      source: string;
    }>
  | Readonly<{
      type: "DocumentMutationOutcome";
      commandId: string;
      requestHash: string;
      operation: "create" | "update" | "patch" | "promote" | "provider_update";
      resultRef: string;
    }>
  | Readonly<{
      type: "ResultDocumentApplicationStarted";
      resultId: string;
      attemptId: string;
    }>
  | Readonly<{
      type: "ResultDocumentProposalApplied";
      resultId: string;
      attemptId: string;
      proposalRef: string;
      revisionRef: string;
    }>
  | Readonly<{
      type: "ResultDocumentProposalConflict";
      resultId: string;
      attemptId: string;
      proposalRef: string;
      currentRevisionRef: string | null;
    }>
  | Readonly<{
      type: "ResultDocumentRepairOpened";
      applicationEffectId?: string;
      applicationGeneration?: number;
      resultId: string;
      attemptId: string;
      proposalRef: string;
      reason: string;
      repairKind?: "partial_provider" | "post_merge";
      confirmedProposalIds?: string[];
      unresolvedProposalIds?: string[];
      mergeCommitSha?: string | null;
      memoryHeads?: { stageId: string; revision: number; seq: number }[];
      memoryMessage?: string;
      goalDocumentResubmission?: true;
      goalDocumentRepair?: import("@/server/engine/results/goal-document-publication-schema").GoalDocumentRepairRecord;
    }>;

/** Strict JSON payload stored in `events.payload`. */
export type InternalBrowserCommandEventPayload =
  | GoalBaseProvisionIntent
  | Readonly<{
      type: "TaskExecutionCommandAccepted";
      paused: boolean;
      userId: string;
      command?: Readonly<{ actorId: string; requestHash: string }>;
    }>
  | Readonly<{
      type: "UserQuestionDecisionAdmitted";
      drawn?: boolean;
      todoId: string;
      todoSeq: number;
      command: Readonly<{ actorId: string; requestHash: string }>;
      decision: "answer" | "dismiss";
      channelAttachment?: Readonly<{ refs: string[]; version: number }>;
    }>
  | Readonly<{
      type: "UserSpawnCoordinator";
      command: Readonly<{ actorId: string; requestHash: string }>;
      agentId: number;
      attemptId: string;
      executionGeneration: number;
      spawnIncarnationId: string | null;
    }>
  | Readonly<{
      /**
       * Per-press receipt for a refused member Result acceptance: a replayed
       * press answers with the recorded outcome instead of acting again.
       */
      type: "ResultAcceptanceRefusalRecorded";
      attemptId: string;
      refusal: Readonly<{
        cause: ResultAcceptanceRefusalCause;
        disposition: ResultAcceptanceRefusalDisposition;
      }>;
    }>;

export interface HandoffTargetLabelInterval {
  projectId: string;
  projectSlug: string;
  validFrom: string;
  validUntil: string | null;
}

export type EventPayloadJson =
  | WireSignal
  | ControlEvent
  | TaskLifecycleEventPayload
  | AgentLifecycleEventPayload
  | InternalDocumentEventPayload
  | InternalBrowserCommandEventPayload;

/**
 * Raw JSONB value stored in `projects.memory_settings`. All fields are optional
 * so partial/legacy rows can be handled gracefully by `resolveMemorySettings`.
 */
export interface StoredMemorySettings {
  related?: {
    threshold?: number;
    maxSuggestions?: number;
    ranker?: "cosine" | "pagerank";
  };
  concepts?: {
    resolution?: number;
    knnK?: number;
    edgeMin?: number;
    seed?: number;
  };
  chunk?: {
    minWords?: number;
    skipKinds?: string[];
    blacklist?: string[];
  };
  embed?: {
    model?: string;
  };
  indexedWith?: {
    minWords: number;
    skipKinds: string[];
    /** Optional: legacy snapshots predate the blacklist field. */
    blacklist?: string[];
    model: string;
  } | null;
  /**
   * Cached description tie-break ε for embedding `memory_search`.
   * Corpus-resolved at reindex (proxy-query median Δ(chunk−desc) over top-K);
   * non-tunable. Cleared (null) when an index-affecting setting changes. null =
   * not yet resolved → callers fall back to the ε₀ constant.
   */
  search_resolvedEpsilon?: number | null;
  /**
   * Hard cap on the number of rows the agent-facing `memory_search` MCP tool
   * returns (caps the requested `limit`). Per-project tunable; absent → falls
   * back to {@link DEFAULT_SEARCH_MAX_RESULTS}.
   */
  search_maxResults?: number;
  /**
   * Corpus percentile of the background rankScore distribution to use as a
   * relevance floor for embedding `memory_search`. Resolved to a
   * cosine at reindex; absent → falls back to {@link DEFAULT_SEARCH_FLOOR_PERCENTILE}.
   */
  search_floorPercentile?: number;
  /**
   * Cached relevance floor cosine for embedding `memory_search`.
   * Derived from the background rankScore distribution at reindex (p-th
   * percentile of the cross-memory rank pool from the same proxy-query pass as
   * ε). null = not yet resolved → callers apply no floor (cold-start parity).
   * Cleared when an index-affecting setting or the percentile changes.
   */
  search_resolvedFloor?: number | null;
  /**
   * Search mode override for `memory_search`. Absent → resolved to
   * `DEFAULT_SEARCH_MODE` ("rrf"). "embedding" / "lexical" give the legacy
   * single-leg behaviour for projects that prefer it.
   */
  search_mode?: "rrf" | "embedding" | "lexical";
  /**
   * Per-leg RRF weights. Absent or partially absent → missing keys
   * fall back to `DEFAULT_RRF_WEIGHTS`. Only used when `search_mode === "rrf"`.
   */
  search_rrfWeights?: { title?: number; chunkLexical?: number; embedding?: number };
  /**
   * RRF k parameter (rank denominator). Absent → `DEFAULT_RRF_K`.
   * Only used when `search_mode === "rrf"`.
   */
  search_rrfK?: number;
  /**
   * Cached minimum RRF score floor. Reserved for a future calibration
   * step (analogous to `search_resolvedFloor` for the embedding path). null = no
   * floor applied.
   */
  search_resolvedRrfFloor?: number | null;
}

/** Provider-report deletion ownership stored in the nullable projects.flags JSONB column. */
export interface ProjectFlags {
  /** Owner token that fences Slack Result card work during project/account deletion. */
  providerReportDeletionToken?: string;
}

/**
 * What one canvas download looked like. `blocks[]` carries Slack's `temp:C:`
 * block ids in document order — stable across replace/insert/delete/rename
 * (live probe, 2026-08-25) — and is the only place block identity lives:
 * every canvas write resolves its target ids from the latest observation.
 */
export interface CanvasObservationMetadata {
  exactFingerprint: string;
  semanticFingerprint: string;
  blocks: { id: string; tag: string; markdown: string }[];
  losses: {
    kind: "fenced_code_language_unavailable" | "unresolved_container";
    blockId: string | null;
  }[];
  unresolvedContainers: boolean;
}

/**
 * Per-project memory embedding settings stored in `projects.memory_settings`
 * (nullable JSONB). Absent fields are filled by `resolveMemorySettings`.
 * This is the *resolved* (fully-populated) version — never has undefined fields.
 */
export interface MemorySettings {
  /** Related-region suggestion knobs (query-time, no re-embed needed). */
  related: {
    /** Minimum cosine similarity to suggest a related region. Corpus/model-specific
     *  (bge ≈ 0.78); derive from the nearest-neighbor distribution. Default 0.78. */
    threshold: number;
    /** Max distinct related memories to surface per write. Default 5. */
    maxSuggestions: number;
    /** Ranking algorithm — "pagerank" (default) uses PPR over the chunk kNN graph;
     *  "cosine" uses the direct threshold-cosine path. Query-time: no reindex needed.
     *  Always populated by `resolveMemorySettings`; optional here so legacy/partial
     *  fixtures remain assignable. */
    ranker?: "cosine" | "pagerank";
  };
  /** Concept-clustering knobs (query-time, no re-embed needed). */
  concepts: {
    /** Louvain resolution — higher splits umbrella concepts. Default 1.0. */
    resolution: number;
    /** Top-K nearest neighbors per chunk for the kNN graph. Default 8. */
    knnK: number;
    /** Minimum cosine edge weight. Default 0.78. */
    edgeMin: number;
    /** LCG seed for reproducible Louvain communities. Default 1. */
    seed: number;
  };
  /** Index-time chunk knobs (require re-embed when changed). */
  chunk: {
    /** Drop chunks with fewer than this many alphanumeric words. Default 5. */
    minWords: number;
    /** Memory kinds skipped during indexing. Default ['unc']. */
    skipKinds: string[];
    /** Code-noise tokens stripped from chunk text + concept labels. File paths
     *  are always stripped separately, so filenames don't belong here. */
    blacklist: string[];
  };
  /** Embed model knob (requires re-embed when changed). */
  embed: {
    /** HuggingFace model id. Must be in ALLOWED_EMBED_MODELS. Default 'Xenova/bge-small-en-v1.5'. */
    model: string;
  };
  /**
   * Snapshot of index-time knobs at last full reindex. Used to detect when
   * a reindex is needed (knobs changed since last run). null = never reindexed.
   */
  indexedWith: {
    minWords: number;
    skipKinds: string[];
    blacklist: string[];
    model: string;
  } | null;
  /**
   * Cached description tie-break ε for embedding `memory_search`.
   * Corpus-resolved at reindex via the proxy-query median Δ(chunk−desc) over
   * top-K; non-tunable cache. null when not yet resolved (callers fall back to
   * the ε₀ constant) or after an index-affecting settings change clears it.
   */
  search_resolvedEpsilon: number | null;
  /**
   * Hard cap on rows returned by the agent-facing `memory_search` MCP tool.
   * Caps the requested `limit`; default {@link DEFAULT_SEARCH_MAX_RESULTS}.
   */
  search_maxResults: number;
  /**
   * Corpus percentile of the background rankScore distribution to use as a
   * relevance floor. Per-project tunable; default
   * {@link DEFAULT_SEARCH_FLOOR_PERCENTILE}.
   */
  search_floorPercentile: number;
  /**
   * Cached relevance floor cosine for embedding `memory_search`.
   * Derived at reindex (p-th percentile of the cross-memory rank pool from the
   * proxy-query pass); null = not yet resolved → callers apply no floor.
   */
  search_resolvedFloor: number | null;
  /**
   * Active search mode for `memory_search`. Default "rrf".
   * "embedding" and "lexical" give the legacy single-leg behaviour.
   */
  search_mode: "rrf" | "embedding" | "lexical";
  /**
   * Per-leg RRF weights for the weighted fusion.
   * Shipped optimum: `{ title: 0.25, chunkLexical: 0.6, embedding: 0.45 }`.
   */
  search_rrfWeights: { title: number; chunkLexical: number; embedding: number };
  /**
   * RRF k parameter — rank denominator. Default `DEFAULT_RRF_K` (10).
   * Higher k reduces the score gap between top and middle ranks.
   */
  search_rrfK: number;
  /**
   * Cached minimum RRF score floor. Reserved; null until a future
   * calibration step populates it. null = no floor applied.
   */
  search_resolvedRrfFloor: number | null;
}

/**
 * `instance_settings.value` for key `github_app`. The three secrets are stored
 * only as app-secret envelopes; `server/app-secrets/instance-settings.ts` owns
 * their AAD. Public fields come from GitHub's manifest conversion response.
 */
export const githubAppSettingSchema = z
  .object({
    public: z.boolean().optional(),
    appId: z.number().int().positive(),
    slug: z.string().min(1),
    name: z.string().min(1),
    clientId: z.string().min(1),
    ownerLogin: z.string().min(1),
    ownerType: z.enum(["User", "Organization"]),
    htmlUrl: z.url(),
    permissions: z.record(z.string(), z.string()),
    events: z.array(z.string()),
    createdByUserId: z.string().min(1),
    createdAt: z.iso.datetime(),
    clientSecretCiphertext: z.string().startsWith("as1."),
    privateKeyCiphertext: z.string().startsWith("as1."),
    webhookSecretCiphertext: z.string().startsWith("as1.").nullable(),
  })
  .strict();

export type GithubAppSettingValue = z.infer<typeof githubAppSettingSchema>;

export const gitlabInstanceConfigSchema = z
  .object({
    applicationId: z.string().min(1).max(512),
    clientSecretCiphertext: z.string().startsWith("as1."),
  })
  .strict();
export type GitlabInstanceConfig = z.infer<typeof gitlabInstanceConfigSchema>;

/** Diagnostic capability snapshot; absence means the App has not been checked yet. */
/** The App whose metadata produced a snapshot; where its events and permissions are edited. */
export const githubAppIdentitySchema = z.strictObject({
  slug: z.string().min(1),
  ownerLogin: z.string().min(1),
  ownerType: z.enum(["User", "Organization"]),
});
export type GithubAppIdentity = z.infer<typeof githubAppIdentitySchema>;

export const githubAppCapabilitiesSchema = z.strictObject({
  events: z.array(z.string()).nullable(),
  permissions: z.record(z.string(), z.string()).nullable(),
  appPermissions: z.record(z.string(), z.string()).nullable(),
  /** Null when App metadata was unavailable or ownerless; absent on older snapshots. */
  app: githubAppIdentitySchema.nullable().optional(),
  checkedAt: z.iso.datetime(),
  /** Separate only when the snapshot retains App metadata from another read. */
  permissionsCheckedAt: z.iso.datetime().optional(),
});
export type GithubAppCapabilities = z.infer<typeof githubAppCapabilitiesSchema>;

export const githubAppInstallationConfigSchema = z
  .object({
    targetLogin: z.string().min(1),
    targetType: z.enum(["User", "Organization"]),
    repositorySelection: z.enum(["all", "selected"]),
    suspendedAt: z.string().nullable(),
    boundByUserId: z.string().nullable(),
    coverageSyncedAt: z.string().nullable(),
    capabilities: githubAppCapabilitiesSchema.optional(),
  })
  .strict();
export type GithubAppInstallationConfig = z.infer<typeof githubAppInstallationConfigSchema>;

/** One repository an installation covers. `repoId` is GitHub's numeric id as a decimal string. */
export const githubAppCoverageEntrySchema = z
  .object({
    repoId: z.string().regex(/^[1-9][0-9]*$/),
    fullName: z.string().min(1),
    key: z.string().min(1),
  })
  .strict();
export type GithubAppCoverageEntry = z.infer<typeof githubAppCoverageEntrySchema>;

/**
 * One direct membership of a GitLab bot. `path` is the lowercase full path of
 * the group or project. `projectId` is GitLab's numeric id as a decimal string,
 * set for project memberships.
 */
export const gitlabBotMembershipSchema = z
  .object({
    kind: z.enum(["group", "project"]),
    path: z.string().min(1).max(1024),
    membershipExpiresAt: z.iso.datetime().nullable().optional(),
    accessLevel: z.number().int().min(0).max(100),
    projectId: z
      .string()
      .regex(/^[1-9][0-9]{0,19}$/)
      .optional(),
  })
  .strict();
export type GitlabBotMembership = z.infer<typeof gitlabBotMembershipSchema>;

export const GITLAB_BOT_TOKEN_KINDS = [
  "project_access_token",
  "group_access_token",
  "service_account",
] as const;
export type GitlabBotTokenKind = (typeof GITLAB_BOT_TOKEN_KINDS)[number];

/**
 * `account_integrations.config` for provider `gitlab_bot`. `namespaces` lists
 * every direct membership at any level for display; `coverage` holds the
 * Developer+ subset used for matching. `tokenKind` is display only.
 * `refreshSeq` counts fenced refresh writes.
 */
export const gitlabBotConfigSchema = z
  .object({
    host: z.string().min(1).max(253),
    botUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
    botLogin: z.string().min(1).max(255),
    tokenKind: z.enum(GITLAB_BOT_TOKEN_KINDS),
    tokenExpiresAt: z.string().nullable(),
    coverageRefreshedAt: z.string(),
    refreshSeq: z.number().int().nonnegative(),
    writeEvidence: z
      .strictObject({
        secretId: z.string(),
        updatedAt: z.iso.datetime({ precision: 6 }),
        canPush: z.boolean(),
      })
      .optional(),
    namespaces: z.array(gitlabBotMembershipSchema).max(2000),
  })
  .strict();
export type GitlabBotConfig = z.infer<typeof gitlabBotConfigSchema>;

export type GitlabBotCoverageEntry = GitlabBotMembership;

export const gitPatConfigSchema = z.strictObject({
  provider: z.enum(["github", "gitlab"]),
  origin: z.string().min(1),
  owner: z.strictObject({ login: z.string().min(1).nullable(), email: z.string().nullable() }),
  expiresAt: z.iso.datetime().nullable(),
  refreshSeq: z.number().int().nonnegative(),
  verifiedSecret: z
    .strictObject({
      id: z.string().min(1),
      updatedAt: z.iso.datetime({ precision: 6 }),
    })
    .nullable(),
});
export const gitPatCoverageSchema = z
  .array(
    z.strictObject({
      forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      repoUrl: z.string().max(4096),
      repoUrlKey: z.string().min(1),
      verifiedAt: z.iso.datetime().nullable(),
      // Older verified snapshots have no recorded membership deadline.
      membershipExpiresAt: z.iso.datetime().nullable().optional(),
    }),
  )
  .max(2000);
type GitPatCoverageEntry = z.infer<typeof gitPatCoverageSchema>[number];

export type AccountIntegrationConfig =
  | z.infer<typeof gitPatConfigSchema>
  | GitlabInstanceConfig
  | GithubAppInstallationConfig
  | GitlabBotConfig;
export type AccountIntegrationCoverageEntry =
  | GithubAppCoverageEntry
  | GitlabBotCoverageEntry
  | GitPatCoverageEntry;

/** The github_app entries of a stored coverage array. */
export function githubAppCoverageEntries(
  coverage: readonly AccountIntegrationCoverageEntry[] | null | undefined,
): GithubAppCoverageEntry[] {
  return (coverage ?? []).filter((entry): entry is GithubAppCoverageEntry => "repoId" in entry);
}

/** The gitlab_bot entries of a stored coverage array. */
export function gitlabBotCoverageEntries(
  coverage: readonly AccountIntegrationCoverageEntry[] | null | undefined,
): GitlabBotCoverageEntry[] {
  return (coverage ?? []).filter((entry): entry is GitlabBotCoverageEntry => "kind" in entry);
}

/** `project_git_remotes.webhook_bot_denied`: the bot got 403 on hook admin at this lifecycle revision. */
export const webhookBotDeniedSchema = z
  .object({ integrationId: z.string().min(1), lifecycleRevision: z.number().int().nonnegative() })
  .strict();
export type WebhookBotDenied = z.infer<typeof webhookBotDeniedSchema>;

export type WebhookSetupFailureCode =
  | "token_invalid"
  | "token_permission"
  | "repo_not_found"
  | "provider_rejected"
  | "rate_limited"
  | "token_missing"
  | "bot_denied"
  | "connection_problem"
  | "runtime_unavailable"
  | "public_origin"
  | "unknown";

export interface WebhookSetupFailure {
  code: WebhookSetupFailureCode;
  /** Attempt start in UTC, retaining database timestamp precision. */
  at: string;
}

export type LegacyWebhookDeliveryScope = "installation" | "project" | "app";
export type WebhookDeliveryScope = LegacyWebhookDeliveryScope | "remote";
export type WebhookDeliveryStatus = "claimed" | "done" | "failed";
export type WebhookRetryRoute = "project" | "app";

/** Repository identity verified before the initial project delivery ingest. */
export interface WebhookRetryRepoSnapshot {
  repoUrl: string;
  forgeRepoId: string | null;
  candidateRepoId?: string;
}
export type IntegrationChangeKind =
  | "bound"
  | "lifecycle"
  | "synced"
  | "sync_failed"
  | "access_changed"
  | `access_changed:v1:${string}`
  | "uninstalled"
  | "removed";

export const authConfigSettingSchema = z
  .object({ revision: z.number().int().nonnegative() })
  .strict();
export type AuthConfigSettingValue = z.infer<typeof authConfigSettingSchema>;

/** @public Persists the heartbeat identity, opt-out and last successful send. */
export const telemetrySettingSchema = z
  .object({
    instance_id: z.uuid(),
    salt: z.string().min(32),
    last_sent_day: z.iso.date().nullable(),
    last_sent_at: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict();
export type TelemetrySettingValue = z.infer<typeof telemetrySettingSchema>;

/** @public Registration and capability metadata for the unc cloud client. */
export const uncCloudSettingSchema = z
  .object({
    registration_state: z.enum(["pending", "active"]).optional(),
    client_id: z.string().optional(),
    client_secret_enc: z.string().startsWith("as1.").optional(),
    registration_access_token_enc: z.string().startsWith("as1.").optional(),
    registration_client_uri: z.url().optional(),
    registered_url: z.url().optional(),
    pending_url: z.url().optional(),
    registered_at: z.iso.datetime({ offset: true }).optional(),
    registration_invalid_reason: z.enum(["revoked", "invalid_client"]).optional(),
    registration_invalid_at: z.iso.datetime({ offset: true }).optional(),
    capabilities: uncCloudCapabilitiesSchema.optional(),
    capabilities_fetched_at: z.iso.datetime({ offset: true }).optional(),
    capabilities_client_id: z.string().optional(),
  })
  .strict();
export type UncCloudSettingValue = z.infer<typeof uncCloudSettingSchema>;

/** @public Instance-wide admission rules for private GitLab destinations. */
export const privateForgeHostsSettingSchema = z
  .object({
    rules: z.array(z.object({ hostname: z.string(), cidrs: z.array(z.string()) }).strict()),
  })
  .strict();
type PrivateForgeHostsSettingValue = z.infer<typeof privateForgeHostsSettingSchema>;

/** Keys of `instance_settings`. One value schema per key. */
export const INSTANCE_SETTING_KEYS = [
  "github_app",
  "auth_config",
  "telemetry",
  "unc_cloud",
  "private_forge_hosts",
] as const;
export type InstanceSettingKey = (typeof INSTANCE_SETTING_KEYS)[number];
export type InstanceSettingValue =
  | GithubAppSettingValue
  | AuthConfigSettingValue
  | TelemetrySettingValue
  | UncCloudSettingValue
  | PrivateForgeHostsSettingValue;

/** Expiry and sealed bound credential evidence, frozen for one dispatched command. */
export interface SpawnRepoExpiry {
  legacyPark?: import("@/server/git/verified-repository-owner").LegacyPark;
  repoUrl: string;
  expiresAt: string | null;
  remote?: import("@/server/task-state/spawn-dispatch-contract").SpawnRemoteCredential;
}

/** Persisted policy axes; task provenance never selects lifecycle behavior. */
export interface TaskExecutionPolicy {
  version: 1;
  startMode: "plan" | "direct";
  planApproval: boolean;
  autonomous: boolean;
  deliveryCode: import("./schema").TaskDeliveryCode;
  resultRequirement: import("./schema").TaskResultRequirement;
  retention: "standard" | "conversation";
  dormancy: "enabled" | "disabled";
}

/** Bounded JSON-schema-lite tree shared by loop validation and providers. */
export interface PayloadSchema {
  type: "object" | "array" | "string" | "number" | "boolean" | "null";
  properties?: Record<string, PayloadSchema>;
  items?: PayloadSchema;
  required?: string[];
  /** Short editor hint shown beside the path in loop pickers. */
  description?: string;
}

// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type IntegrationActor = {
  botPrincipal?: { userId: string };
  providerUserId: string;
  uncUserId?: string;
  isBot: boolean;
  machine: boolean;
};

/** Provider-normalized event data; dates are ISO strings in persisted JSON. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- JSON payload aliases support implicit index signatures.
export type NormalizedEnvelope = {
  /** Authenticated adapter disposition, independent of task visibility. */
  ignoredReason?: string;
  provider: string;
  type: string;
  subtype?: string;
  actor: IntegrationActor;
  text?: string;
  url?: string;
  subject: import("@/lib/json-value").JsonObject;
  receivedAt: string;
  command?: import("@/lib/json-value").JsonObject;
};

export interface IntegrationCondition {
  path: string;
  op: "eq" | "neq" | "contains" | "startsWith" | "matches" | "exists" | "in";
  value: JsonValue;
}

export interface IntegrationScopedKey {
  scope: string;
  key: string;
}

export interface IntegrationAccessTarget {
  kind: string;
  frozen: JsonValue;
}

export interface IntegrationCapabilityTarget {
  kind: string;
  targetId: string;
  taskId?: string;
  generation: number;
  exp: number;
  signature: string;
}

export interface DecisionGroupPolicy {
  durationMs: number;
  expiry: "fixed" | "sliding";
  maxMessages: number;
  maxBytes: number;
}

export type DecisionGroupOutcome =
  | { kind: "existing"; taskId: string; channelId: string }
  | { kind: "new"; taskId: string; loopId: string; revisionId: string; subscriptionId: string };

/** Group state survives settlement or deletion of its anchor's source message. */
export interface IntegrationDecisionGroup {
  phase: "awaiting" | "selected" | "activating" | "active" | "failed" | "settled";
  policy: DecisionGroupPolicy;
  nextSequence: number;
  drainedThrough: number;
  /** Numbered deliveries removed before the routing frontier reached them. */
  expiredSequences?: number[];
  runtimeThrough: number;
  fallbackThrough: number;
  fallbackRootId: string | null;
  renderRevision: number;
  outcome: DecisionGroupOutcome | null;
  /** Ordinary create-key handoff; the signed selection remains immutable. */
  holder?: {
    outcome: Extract<DecisionGroupOutcome, { kind: "existing" }>;
    claimId: string;
    generation: number;
  };
  actor: IntegrationActor | null;
  failure: string | null;
}

export interface IntegrationActivationGate {
  outboxId: string;
  deadline: string;
  released: "sent" | "failed" | "timeout" | null;
}

export interface IntegrationDecisionActivation {
  selection: { taskId: string } | { newFromLoopId: string };
  leaderId: string;
  actor: IntegrationActor;
}

export interface IntegrationAttachmentDescriptor {
  ref: string;
  name: string;
  size: number;
  mime: string;
}

export interface CandidateSnapshot {
  subscriptionId: string;
  projectId: string;
  loopId: string;
  revisionId: string;
  action: "create" | "follow_up";
  priority: number;
  enabled: boolean;
}

export interface RenderedSegment {
  text: string;
  trusted: boolean;
}

export interface TaskIntegrationProvenance {
  forgeAssignment?: {
    notificationId: string;
    agentId: number;
    executionGeneration: number;
    pendingId: string;
    payload: string;
    documentManifest: readonly FrozenDocumentManifestEntry[];
    refused?: true;
  };
  forgeStart?: {
    edit?: { accessTarget: IntegrationAccessTarget; actor: IntegrationActor; eventType: string };
    deliveryId: string;
    runtimeId: string;
    actorId: string;
    subscriptionId: string;
    revisionId: string;
    subjectRevision: string | null;
    baseBranch: string | null;
  };
  title?: RenderedSegment[];
  brief?: RenderedSegment[];
  content?: RenderedSegment[];
}

/** Full Git object identity, supporting SHA-1 and SHA-256 repositories. */
export const fullGitShaSchema = z
  .string()
  .refine(
    (sha) =>
      (sha.length === 40 || sha.length === 64) &&
      !/[^a-fA-F0-9]/.test(sha) &&
      /[1-9a-f]/i.test(sha),
    "Expected a full 40- or 64-hex Git SHA",
  )
  .brand<"FullGitSha">();
export type FullGitSha = z.infer<typeof fullGitShaSchema>;

export const taskCodeTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("trigger_pr_head"),
    repository: z.object({
      forgeRepoId: z.string().nullable(),
      repoUrl: z.string(),
      provider: z.enum(["github", "gitlab"]),
    }),
    branch: z.string().min(1),
    baseBranch: z.string().min(1),
    initialHeadSha: fullGitShaSchema,
  }),
]);
export type TaskCodeTarget = z.infer<typeof taskCodeTargetSchema>;

/** Immutable checkout policy owned by one coordinator spawn attempt. */
const codeTargetLaunchIdentity = {
  branch: z.string().min(1).max(256),
  repositoryUrl: z.string().min(1),
  repositoryProvider: z.enum(["github", "gitlab"]).optional(),
  expectedRepositoryId: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .optional(),
  epoch: z.number().int().nonnegative(),
};
const codeTargetLaunchShaSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
  .refine(
    (sha) => (sha.length === 40 || sha.length === 64) && /[1-9a-f]/i.test(sha),
    "Expected a non-zero Git SHA",
  );
export const codeTargetLaunchSchema = z.discriminatedUnion("mode", [
  z
    .object({
      ...codeTargetLaunchIdentity,
      mode: z.literal("initial"),
      expectedRemoteHeadSha: codeTargetLaunchShaSchema,
    })
    .strict(),
  z
    .object({
      ...codeTargetLaunchIdentity,
      mode: z.literal("adopt"),
      adoptLocalExpectedSha: codeTargetLaunchShaSchema,
    })
    .strict(),
  z.object({ ...codeTargetLaunchIdentity, mode: z.literal("preserve") }).strict(),
]);
export type CodeTargetLaunch = z.infer<typeof codeTargetLaunchSchema>;

export interface RenderedField {
  text: string;
  segments: RenderedSegment[];
}

/** A frozen, wholly untrusted excerpt preceding an authorized member's entry. */
export interface PreviousChannelContext {
  channelId: string;
  text: string;
  omittedCount: number;
  truncated: boolean;
}

export interface IntegrationChannelContextActor {
  providerUserId: string;
  isBot: boolean;
  displayName?: string;
}

export interface PassiveChannelContextSubject {
  taskChannelId: string;
  originalActorId: string;
  originalEventType: string;
  state: "pending" | "consumed";
}

export interface RenderedIntent {
  /** Public history omits the message when its template reads the destination task. */
  taskMessage?: true;
  title?: RenderedField;
  brief?: RenderedField;
  content?: RenderedField;
  message?: RenderedField;
  dedupeKey?: string;
}

export interface ChannelSpec {
  provider: string;
  kind: string;
  destination: import("@/lib/json-value").JsonObject;
  result: boolean;
  triggerOrigin: boolean;
}

export type LoopChannelSpec = ChannelSpec | { triggerOrigin: true; result: boolean };

export interface LoopTriggerSnapshot {
  provider: string;
  connectionKey: string;
  eventTypes: string[];
  subtype?: string;
  filter: JsonValue;
  routingKey?: string;
  conditions: IntegrationCondition[];
  payloadSchemas: Record<string, PayloadSchema>;
}

export interface LoopAfterClose {
  mode: "stop" | "reopen";
  ttlDays: number;
}

export interface LoopFollowupRow {
  enabled: boolean;
  message: string;
}

/** Repeats delivered to one task when the loop sets no explicit maximum. */
export const DEFAULT_LOOP_MAX_REPEATS = 3;
/** Largest Repeats max: `tasks.loop_repeat_count` is an int4. */
export const LOOP_MAX_REPEATS_LIMIT = 2147483647;

export interface LoopRepeatsRow extends LoopFollowupRow {
  /** Repeats routing accepts for one task; null = unlimited. */
  max: number | null;
}

export interface LoopCreateRevisionConfig {
  action: "create";
  title: string;
  brief: string;
  content: string;
  product: "code" | "other";
  requirePlanApproval: boolean;
  validationEffort: import("./schema").ValidationEffort;
  runDevServer: boolean;
  coordinatorAgentOverride: AgentConfig | null;
  workerAgentOverrides: WorkerAgentOverrides;
  baseBranch: string | null;
  workOn: "new_branch" | "trigger_pr_head";
  dedupeKeyTemplate: string | null;
  followups: { repeats: LoopRepeatsRow; replies: LoopFollowupRow };
  afterClose: LoopAfterClose;
  channels: LoopChannelSpec[];
  trigger: LoopTriggerSnapshot;
}

export interface LoopFollowUpRevisionConfig {
  action: "follow_up";
  trigger: LoopTriggerSnapshot;
  ownerResolver: string;
  messages: Record<string, string>;
  channelReplies: string;
  attachAsChannel: boolean;
  afterClose: LoopAfterClose;
}

export type LoopRevisionConfig = LoopCreateRevisionConfig | LoopFollowUpRevisionConfig;

/** Runtime a create loop's tasks run on: a fixed runtime, or the initiator's own. */
export const LOOP_RUNTIME_ROUTINGS = ["runtime", "initiator"] as const;
export type LoopRuntimeRouting = (typeof LOOP_RUNTIME_ROUTINGS)[number];

export interface IntegrationClaimAcceptance {
  eventTypes: string[];
  /** Root-post identity survives confirmation and terminal claim transitions. */
  pendingRootMarker?: string;
}

export interface IntegrationRoutingTraceEntry {
  step: string;
  reason: string;
}

export type OutboxOpType =
  | "create_root"
  | "closure_notice"
  | "post"
  | "update"
  | "delete"
  | "reaction"
  | "status"
  | "upload"
  | "result_card"
  | "callback"
  | "identity_prompt"
  | "user_notice"
  | "open_private_channel"
  | "unfurl";

export type OutboxStatus = "pending" | "sending" | "sent" | "unconfirmed" | "failed" | "superseded";
export type OutboxLaneRole = "transition" | "terminal" | "converge";
export type OutboxLifecycleEvent =
  | "started"
  | "needs_input"
  | "awaiting_review"
  | "reopened"
  | "closed";

/** Logical identity is stable when a root becomes a thread. */
export interface OutboxDestinationSnapshot {
  provider: string;
  kind: string;
  connection: { accountId: string; provider: string; connectionKey: string };
  coordinates: import("@/lib/json-value").JsonObject;
  logicalKey: string;
}

export type OutboxActor =
  | { kind: "agent"; agentId: number; userId?: string }
  | { kind: "system" }
  | { kind: "user"; userId: string };

export interface OutboxResultSnapshot {
  status: "completed" | "cancelled" | "failed";
  summary: string;
}

export type ConnectionUserAuthorization = { identity_hold: string } | { notice: string };
export interface DisclosureEntity {
  kind: "task" | "document" | "result_attempt" | "summary_draft";
  id: string;
  revision: string;
}
/** Exact content consented to by a Result owner; never refreshed from private metadata. */
export interface DisclosureConsentSnapshot {
  taskTitle: string;
  resultSummary: string;
  hasDocumentProposals: boolean;
  documents: {
    documentId: string;
    title: string;
    revision: string | null;
    version: number | null;
    change: "created" | "updated";
    added: number;
    removed: number;
  }[];
}
export interface DisclosureMessageRef {
  outboxId: string;
  channelId: string;
  providerMessageId: string;
  deleteOpId: string | null;
}
export interface DisclosureUnfurlRef {
  projectionId: string;
  channelId: string;
  providerMessageId: string;
  url: string;
}
export interface DisclosureBinding {
  grantId: string;
  generation: number;
}

/** Complete desired state. Targets remain until their bot-owned glyphs are cleared. */
export interface ChannelStatusSnapshot {
  phase: "setup" | "plan" | "execute" | "assess" | "closed";
  outcome: "success" | "abandoned" | "error" | null;
  activity: "queued" | "working" | "rest" | "failed";
  messageText: string | null;
  targets: {
    messageId: string;
    deliveryId?: string;
    role: "origin" | "addressed";
    answered: boolean;
    state: "queued" | "working";
  }[];
  composer: {
    text: string;
    ownerUserId: string;
    expiresAt: string;
    rootGeneration: number;
    revision?: number;
  } | null;
}

/**
 * Bot status reactions the provider confirmed on each status target, written
 * only under the dispatching row's live claim. A missing key is unknown state.
 */
export interface ChannelStatusPresentation {
  /** Provider destination the reactions belong to; any other scope is unknown state. */
  scope: string;
  /** Confirmed bot glyph per target message id; null is confirmed absent. */
  reactions: Record<string, string | null>;
}

/** The compacted arm retains identity without retaining message prose. */
export type OutboxOpPayload = (
  | {
      op: "closure_notice";
      reason: "superseded";
      successorChannelId: string;
      successorRootGeneration: number;
      linkAllowed: boolean;
    }
  | { op: "unfurl"; projectionId: string; generation: number }
  | {
      op: "create_root";
      text: string;
      offerId?: string;
      breakoutIntentId?: string;
      addressedMessageIds?: string[];
      composerRevision?: number | null;
    }
  | {
      op: "post";
      text: string;
      offerId?: string;
      breakoutIntentId?: string;
      addressedMessageIds?: string[];
      composerRevision?: number | null;
    }
  | { op: "update"; providerMessageId: string; text: string; offerId?: string; attemptId?: string }
  | { op: "delete"; providerMessageId: string; redactText?: string }
  | { op: "reaction"; providerMessageId: string; reaction: string; remove?: boolean }
  | {
      op: "status";
      state: OutboxLifecycleEvent;
      text: string;
      snapshot?: ChannelStatusSnapshot;
      outcome?: "success" | "abandoned" | "error";
    }
  | { op: "upload"; ref: string; filename?: string; text?: string }
  | {
      op: "result_card";
      phase?: "terminal";
      text: string;
      result: OutboxResultSnapshot;
      attemptId?: string;
    }
  | { op: "result_card"; phase: "review"; text: string; attemptId: string }
  | { op: "callback"; text: string; result?: OutboxResultSnapshot }
  | { op: "identity_prompt"; holdId: string; reason: string }
  | { op: "user_notice"; noticeId: string }
  | { op: "open_private_channel"; intentId: string }
  /** Unmarked rows repair: they discard the confirmed presentation before repainting. */
  | { converge: true; trustPresentation?: true }
  | { compacted: true }
) & {
  notice?: { kind: string; data: JsonValue };
  /** Preserve automatic Result routing when a provider updates or removes its Result message. */
  automaticResult?: true;
};

export interface OutboxReceipt {
  coordinates?: import("@/lib/json-value").JsonObject;
  destinationRevision?: number;
  providerReceipt?: JsonValue;
}

/** Completed provider content preparation, without transport identity or credentials. */
export interface IntegrationPreparedOccurrence {
  envelope: NormalizedEnvelope;
  payload: JsonValue;
  attachments?: IntegrationAttachmentDescriptor[];
  parentRootMarker?: string;
  ownRootEcho?: boolean;
}

/** Durable selection identity; never a boolean or a caller-supplied destination. */
export interface ResultDocumentPublicationRef {
  provider: string;
  requestId: string;
}

export interface DisclosureScope {
  kind: "exact_revision";
}

/** Selective authority, deliberately independent of ordinary transport notice updates. */
export interface SlackCanvasChannelAuthority {
  id: string;
  taskId: string;
  logicalKey: string;
  provider: string;
  kind: string;
  coordinates: import("@/lib/json-value").JsonObject;
  status: "pending" | "active" | "closed";
  result: boolean;
  side: boolean;
  privacy: "public" | "private";
  ownerUserId: string | null;
  rootGeneration: number;
  accessRevision: number | null;
  bindingRevision: number | null;
}

export interface SlackCanvasInstallationAuthority {
  accountId: string;
  projectId: string;
  accountIntegrationId: string;
  projectIntegrationId: string;
  externalWorkspaceId: string;
  lifecycleRevision: number;
  accessRevision: number;
  bindingRevision: number;
}

export interface SlackCanvasSourceAuthority {
  version: 1;
  inboxId: string;
  deliveryId: string;
  userId: string;
  externalUserId: string;
  installation: SlackCanvasInstallationAuthority;
  channel: SlackCanvasChannelAuthority;
}

export interface SlackCanvasPublicationDocumentTarget {
  documentId: string;
  title: string;
  documentOwnerTaskId: string | null;
  documentProjectId: string;
  proposalId: string;
  sourceRevisionId: string | null;
  lineageId: string;
  providerScopeId: string;
  installation: SlackCanvasInstallationAuthority;
}
export interface SlackCanvasPublicationSnapshot {
  principal: SlackCanvasPublicationPrincipal;
  destination: SlackCanvasChannelAuthority;
  installation: SlackCanvasInstallationAuthority;
  providerScopeId: string;
  documents: SlackCanvasPublicationDocumentTarget[];
  surface:
    | { kind: "web"; actorUserId: string }
    | {
        kind: "card";
        actorUserId: string;
        projectionId: string;
        generation: number;
        sourceChannelId: string;
        installationId: string;
      }
    | {
        kind: "embed";
        actorUserId: string;
        capabilityId: string;
        projectionId: string;
        generation: number;
      };
}
export interface SlackCanvasPublicationPrincipal {
  kind: "channel" | "user";
  id: string;
}

/** Confirmed remote identity only; delivery state remains in the existing outbox. */
export interface SlackCanvasPublicationLinkReceipt {
  channelId: string;
  providerMessageId: string;
}

/** Durable selection refusal; retry retains the original frozen intent. */
export type SlackCanvasPublicationRefusalCode =
  | "conflicting_canvas_installations"
  | "incompatible_canvas_binding";

/** Public P-256 authority key for a Trustee account. */
export interface KbsTrustAnchor {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
}

/** Immutable admission evidence; current link and membership are checked separately. */
export interface ChildAdmissionSource {
  kind: "collab_parent";
  parentTaskId: string;
  principalSource: { sourceTaskId: string; loopRevisionId: string | null };
  createCommandId: string;
  requestHash: string;
}
