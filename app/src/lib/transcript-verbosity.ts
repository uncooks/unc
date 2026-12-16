import { isSystemInputKind } from "@/lib/is-system-input-kind";
import { SYSTEM_INPUT_CLASS } from "@/lib/system-input-kinds";
import type { ControlEvent } from "@/server/db/json-types";
import type { HistoricalRuntimeSignal } from "@/server/runtime/protocol";

/**
 * Server-side transcript filtering for the concise task chat.
 *
 * Client-safe by construction: the only imports are types, so neither
 * `schema.ts` nor the runtime protocol reaches the browser bundle. The SQL half
 * lives in `server/ui/verbosity-sql.ts` and is built FROM the constants here —
 * a parity test asserts the two agree, because two hand-written copies of a
 * filter is exactly how a "why is this event missing" bug gets made.
 *
 * The rule may only read `event_type`, `payload->>'kind'` and `payload->>'tool'`.
 * That is what makes it expressible as a SQL predicate at all, and it holds
 * because every write site keeps `events.event_type` equal to `payload.type`
 * (enforced on the wire by `uiEventWireSchema`'s superRefine).
 */

export type ChatVerbosity = "verbose" | "concise";

/**
 * - `always` — passes in both modes. Either it renders a row a reader wants, or
 *   some client-side state machine reads it. Dropping one of these does not
 *   just hide a row: it desyncs agent status, avatars, or the catch-up check.
 * - `verbose-only` — dropped in concise. Machine-facing chatter, or telemetry
 *   with no client reader at all.
 * - `by-tool` / `by-kind` — decided per row from the payload.
 */
type VisibilityClass = "always" | "verbose-only" | "by-tool" | "by-kind";

/**
 * Every persisted event type, with an explicit visibility class.
 *
 * `satisfies Record<…>` over BOTH unions is the point: add or rename an event
 * and this fails to compile until someone decides what it means for a reader.
 * A default-to-keep would be silently wrong for telemetry; a default-to-drop
 * would silently break state. Neither is a decision.
 */
export const EVENT_VERBOSITY = {
  // -- State carriers. Audited by CONSUMER, not by grepping for the type name:
  //    several of these are read through `switch (payload.type)` case labels,
  //    which a `payload.type ===` grep does not find.
  AgentStateChanged: "always",
  AgentSpawned: "always",
  AgentExited: "always",
  SpawnFailed: "always",
  // Only thing that CLEARS the runtime-disconnected flag in
  // `working-activity-from-ui-events.ts`. That helper has no call sites today,
  // so dropping this would be inert now and broken the moment it gets wired up.
  ActiveAgents: "always",
  RuntimeDraining: "always",
  AgentMessage: "always",
  AgentResponseDelta: "always",
  AgentDreamingStarted: "always",
  ConversationReset: "always",
  FeedbackRequested: "always",
  // Renders nothing, but `mapUiEventWiresToTranscriptEvents` builds its
  // delivered-at map from it to resolve pending user bubbles.
  InputSent: "always",
  WorktreeChanged: "always",
  RuntimeDisconnected: "always",
  AuthRequired: "always",
  AuthComplete: "always",
  AuthFailed: "always",

  // -- The conversation.
  UserChat: "always",
  UserChatCancelled: "always",
  // Closes a survey panel; concise viewers render surveys too.
  FeedbackResolved: "always",
  // -- Task and agent lifecycle, and outcomes a reader acts on.
  UserCreateTask: "always",
  UserUpdateTaskStatus: "always",
  // Canonical state-machine bookkeeping is persisted for audit/replay but is
  // never a transcript row. Verbose clients receive it so their journal cursor
  // advances; concise clients omit it under the ordinary verbosity contract.
  TaskStateTransition: "verbose-only",
  UserApprovePlan: "always",
  UserRejectPlan: "always",
  UserPlanComments: "always",
  UserWireframeComments: "always",
  UserDiffComments: "always",
  UserDocumentDiffComments: "always",
  UserRespawnAgent: "always",
  UserDormantWakeRequested: "verbose-only",
  StopAgent: "always",
  StopAllAgents: "always",
  AutoRespawnRefused: "always",
  SystemAutoReview: "always",
  // The goalie's findings, on the task they were written about. Nothing else on
  // this side carries them: the tool call is journaled on the goal task, and the
  // PTY delivery is goal feedback, which this very filter drops.
  GoalFindingsDelivered: "always",
  ChildTaskTransition: "always",
  SystemPushFailed: "always",
  SystemPublicationFailed: "always",
  SystemExternalFailed: "always",
  TaskSummaryPosted: "always",
  TaskPullRequestNotAttached: "always",
  TaskResultChannelLost: "always",
  TaskChannelDeliveryFailed: "always",
  IntegrationDeliveryFailed: "always",
  TaskChannelClosed: "always",
  TaskAutomaticDeliverySkipped: "always",
  DocumentUpdated: "always",
  ArtifactCreated: "always",
  ValidationStarted: "always",
  // The submission card is the transcript's record of the deliverable arriving
  // for review — the one row a reader must not switch to verbose to find.
  ResultAttemptSubmitted: "always",
  ValidationCompleted: "always",
  ValidationErrored: "always",
  ValidationCancelled: "always",
  WebhookPrMerged: "always",
  WebhookPrClosed: "always",
  WebhookCheckCompleted: "always",
  WebhookMergeConflict: "always",
  WebhookMergeabilityChanged: "always",

  // -- Decided per row.
  McpToolCall: "by-tool",
  UncoverRetracted: "verbose-only",
  SystemInput: "by-kind",
  SystemInputSuppressed: "always",

  // -- Machine-facing chatter. The bulk of what buries the conversation.
  ExternalMcpCall: "verbose-only",
  McpStdioExited: "always",
  McpCredentialsStale: "verbose-only",

  // The transcript row is the only trigger for the prompt/response/token
  // detail drawer. Dropping it in concise mode makes that durable runtime
  // record unreachable even though the mapper and drawer both support it.
  SubagentMessage: "always",

  // -- Telemetry and transport. Verified to have no client reader; kept
  //    together so the "drives no state TODAY" claim is easy to re-check.
  ContextLength: "verbose-only",
  TokenUsage: "verbose-only",
  ClaudeUsageReport: "verbose-only",
  CodexUsageReport: "verbose-only",
  CommitDetected: "verbose-only",
  BranchStatus: "verbose-only",
  DevServerStarted: "verbose-only",
  DevServerStopped: "verbose-only",
  DevServerFailed: "always",
  // Push progress. The outcome is the branch-pushed artifact or a push failure.
  PrePushHookStarted: "verbose-only",
  PlaywrightSessionsChanged: "verbose-only",
  AgentArtifactFailed: "verbose-only",
  AgentArtifact: "verbose-only",
  WireframePresented: "verbose-only",
  Handshake: "verbose-only",
  SessionStarted: "verbose-only",
  SessionResumable: "verbose-only",
  HeartbeatTimeout: "verbose-only",
  AgentInactivityObserved: "verbose-only",
  AdapterCatalogUpdated: "verbose-only",
  // Never persisted (live frames / transient fork bookkeeping). Listed so the
  // exhaustiveness check has an answer rather than a hole.
  SpawnProgress: "verbose-only",
  PtyOutput: "verbose-only",
  ForkContextCaptured: "verbose-only",
  GitPushFinished: "verbose-only",
  GitPushCredentialRenewalRequested: "verbose-only",
  GitPushSshPermissionRequested: "verbose-only",
  RepoFetchDue: "verbose-only",
  ForkContextFailed: "verbose-only",
  InputDeliveryDropped: "verbose-only",
  UserChatDeliveryFailed: "always",
  UserChatRouted: "always",
  UserChatDeliveryRetried: "always",
  UserChatRouteRetried: "always",
  UserChatRouteFailed: "always",
  UserChatAttemptDelivered: "always",
  UserResultDecision: "always",
} as const satisfies Record<
  ControlEvent["type"] | HistoricalRuntimeSignal["type"],
  VisibilityClass
>;

/** Event types dropped outright in concise mode. */
export const VERBOSE_ONLY_EVENT_TYPES: readonly string[] = Object.entries(EVENT_VERBOSITY)
  .filter(([, visibility]) => visibility === "verbose-only")
  .map(([type]) => type);

/**
 * `SystemInput` kinds dropped in concise mode: everything except comms.
 *
 * `noise` is the nudges an agent needs and a reader does not. `lifecycle` is
 * dropped too, for a different reason — it is not noise, it is already said
 * somewhere better. A worker dying is carried by `AgentExited` and the status
 * line; lifecycle notices each have a surface of their own. What is left is the
 * conversation, which is the whole premise of the mode.
 *
 * Derived from the class table rather than restating a list, so a new kind is
 * classified once and both halves follow. The classification stays three-way —
 * `SYSTEM_INPUT_CLASS` says what a kind IS, and one surface choosing to render
 * only `comms` must not collapse that distinction.
 */
export const CONCISE_HIDDEN_SYSTEM_INPUT_KINDS: readonly string[] = Object.entries(
  SYSTEM_INPUT_CLASS,
)
  .filter(([, klass]) => klass !== "comms")
  .map(([kind]) => kind);

/**
 * MCP tools whose invocation row survives concise mode.
 *
 * Keyed on the TOOL, not on the derived entity ref. Two reasons a ref-based
 * rule fails: `get_memory` derives a `memory` ref and is pure read-only noise;
 * and `task` refs split — the coordinator's `create_task` has an
 * `ArtifactCreated` companion row while the manager's does not, because
 * `mcp/tools/manager.ts` contains no artifact inserts at all.
 *
 * The set is "mutating, and the outcome has no companion event of its own".
 * `create_task` and `save_memory` are in it unconditionally and de-duplicated
 * against their companion artifact client-side by
 * `dedupeTaskOutcomeToolCalls` — which resolves the coordinator/manager split
 * for free.
 */
export const CONCISE_KEPT_MCP_TOOLS: ReadonlySet<string> = new Set([
  // The plan is the deliverable of a planning task.
  "submit_plan",
  // Core channel mutations retain their MCP audit as transcript evidence.
  "post_to_channel",
  // Roles and workflows — configuration the reader owns.
  "create_role",
  "update_role",
  "delete_role",
  "restore_role",
  "create_workflow",
  "update_workflow",
  "delete_workflow",
  "restore_workflow",
  // Project settings — prompt rules, task labels, document kinds.
  "create_prompt_rule",
  "update_prompt_rule",
  "delete_prompt_rule",
  "reorder_prompt_rules",
  "create_task_label",
  "update_task_label",
  "delete_task_label",
  "create_document_kind",
  "update_document_kind",
  "delete_document_kind",
  // Model policy.
  "update_model_policy",
  "create_model_compaction",
  "update_model_compaction",
  "delete_model_compaction",
  // Memory writes. Reads (`get_memory`, `memory_search`) are noise.
  "save_memory",
  "update_memory",
  "patch_memory",
  "delete_memory",
  // Task management, from either the manager or a coordinator.
  "create_task",
  "update_task",
  "cancel_task",
  "restore_task",
  // Goal children.
  "create_child",
  "update_child",
  "cancel_child",
  "ask_child",
  "accept",
  "request_changes",
  "complete_goal_child",
  "return_goal_child_to_work",
]);

export const UNCOVER_TRANSCRIPT_TOOLS = [
  "uncover_search",
  "uncover_read",
  "uncover_create_topic",
  "uncover_create_post",
  "uncover_propose",
  "uncover_feedback",
] as const;
const uncoverTools: ReadonlySet<string> = new Set(UNCOVER_TRANSCRIPT_TOOLS);

export function hasConciseUncoverTool(tool?: string | null, uncover?: object | null): boolean {
  return tool != null && uncover != null && uncoverTools.has(tool);
}

/** One event's identity, reduced to the fields the rule may read. */
export interface VerbosityInput {
  eventType: string;
  /** `payload->>'kind'` — only meaningful for `SystemInput`. */
  payloadKind?: string | null;
  /** `payload->>'tool'` — only meaningful for `McpToolCall`. */
  tool?: string | null;
  uncover?: object | null;
}

export function isVisibleAtVerbosity(ev: VerbosityInput, verbosity: ChatVerbosity): boolean {
  if (ev.eventType === "SystemInput" && !isSystemInputKind(ev.payloadKind)) return false;
  if (verbosity === "verbose") return true;

  const visibility = (EVENT_VERBOSITY as Record<string, VisibilityClass | undefined>)[ev.eventType];
  // An unknown event type is a row this build does not know about (a rollback,
  // a future type). Keep it: a stranger in the transcript is a smaller failure
  // than a silently missing one.
  if (visibility === undefined) return true;

  switch (visibility) {
    case "always":
      return true;
    case "verbose-only":
      return false;
    case "by-tool":
      return (
        hasConciseUncoverTool(ev.tool, ev.uncover) ||
        (ev.tool != null && CONCISE_KEPT_MCP_TOOLS.has(ev.tool))
      );
    case "by-kind":
      // The active-kind guard above excludes unrecognised inputs in both modes.
      return !CONCISE_HIDDEN_SYSTEM_INPUT_KINDS.includes(ev.payloadKind ?? "");
  }
}
