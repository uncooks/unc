import { redactUncoverArgs } from "@/server/uncover/journal";
import { loopHistoryReason } from "@/server/db/loop-history";
import { isSystemInputKind } from "@/lib/is-system-input-kind";
import { CROSS_TASK_SYSTEM_INPUT_KINDS } from "@/lib/system-input-kinds";
import {
  isLifecycleEventPayload,
  LIFECYCLE_EVENT_TYPES,
  type LifecycleEventPayload,
} from "@/lib/lifecycle-events";
import {
  UI_BOUND_FEEDBACK_PARAM,
  UI_CROSS_TASK_KINDS_PARAM,
  UI_ROW_TARGETS_PARAM,
  uiEventWireSchema,
  wireSignalShortSchema,
  type ControlEventShort,
  type UiEventWire,
  type WireSignalShort,
} from "@/lib/ui-event-wire";
import type {
  ControlEvent,
  EventPayloadJson,
  InternalBrowserCommandEventPayload,
  InternalDocumentEventPayload,
  MemorySearchResultHit,
} from "@/server/db/json-types";
import { events } from "@/server/db/schema";
import type { HistoricalRuntimeSignal } from "@/server/runtime/protocol";
import { notInArray, type SQL } from "drizzle-orm";

// Exhaustive over `InternalDocumentEventPayload` in both directions, like
// `controlEventTypes` below: a new internal document fact fails to compile
// until it is listed here, so every replay query that filters on this list
// follows.
const internalDocumentEventTypes = {
  GoalBaseProvisionIntent: true,
  UserQuestionDecisionAdmitted: true,
  UserSpawnCoordinator: true,
  ResultAcceptanceRefusalRecorded: true,
  TaskExecutionCommandAccepted: true,
  TaskDocumentAttachmentChanged: true,
  DocumentMutationOutcome: true,
  ResultDocumentApplicationStarted: true,
  GoalDocumentProposalStaged: true,
  GoalDocumentPublicationRepairOpened: true,
  GoalDocumentPublicationRepairSettled: true,
  ResultDocumentProposalApplied: true,
  ResultDocumentProposalConflict: true,
  ResultDocumentRepairOpened: true,
} satisfies Record<
  InternalDocumentEventPayload["type"] | InternalBrowserCommandEventPayload["type"],
  true
>;

/**
 * The `events.event_type` values of every internal document journal fact.
 * These rows never reach a chat client. `event_type` mirrors `payload.type` at
 * every write site and no renderable payload shares one of these names, so a
 * type filter on the column is exact.
 */
export const INTERNAL_DOCUMENT_EVENT_TYPES = Object.keys(internalDocumentEventTypes) as readonly (
  | InternalDocumentEventPayload["type"]
  | InternalBrowserCommandEventPayload["type"]
)[];

function isInternalDocumentEvent(
  payload: EventPayloadJson,
): payload is InternalDocumentEventPayload | InternalBrowserCommandEventPayload {
  return payload.type in internalDocumentEventTypes;
}

const journalOnlyTaskEvent = "UncoverRetracted";

export function isJournalOnlyTaskEvent(type: string): type is typeof journalOnlyTaskEvent {
  return type === journalOnlyTaskEvent;
}

/** Replay mappers and the live hub silently skip rows that have no UI wire form. */
export function isUiHiddenJournalEvent(payload: EventPayloadJson): boolean {
  return (
    payload.type === "AdapterCatalogUpdated" ||
    isJournalOnlyTaskEvent(payload.type) ||
    isUiHiddenLifecycleEvent(payload) ||
    isInternalDocumentEvent(payload)
  );
}

/**
 * Whether a row is a lifecycle fact, decided by `type` wherever the name is
 * unambiguous. Persisted lifecycle rows keep the shape they were written with
 * (pre-round `PlanValidationStarted` rows carry `validationId`, older
 * `*ValidationCompleted` rows a `verdict`), so the strict current-schema parse
 * cannot be the routing test for them. Only a name that a renderable payload
 * also uses (`WorktreeChanged`, `CommitDetected`) needs the parse to tell the
 * lifecycle fact from the runtime signal. The guard narrows by type: a legacy
 * row matched by name is a lifecycle fact of an older shape.
 */
function isUiHiddenLifecycleEvent(payload: EventPayloadJson): payload is LifecycleEventPayload {
  if (lifecycleOnlyEventTypes.has(payload.type)) return true;
  return isLifecycleEventPayload(payload);
}

/**
 * SQL side of the journal-only task and document facts in `isUiHiddenJournalEvent`. Every
 * replay query (`events.before`, `/ws/ui` catch-up, the snapshot's catch-up
 * target) applies it before `LIMIT`, so a page never spends its cap on rows the
 * client will not get. Lifecycle rows are not filtered here: `WorktreeChanged`
 * and `CommitDetected` also name legacy renderable payloads.
 */
export function excludeInternalTaskEventsWhere(): SQL {
  return notInArray(events.eventType, [...INTERNAL_DOCUMENT_EVENT_TYPES, journalOnlyTaskEvent]);
}

// Single source of truth for runtime-signal-vs-control-event routing. The
// `satisfies Record<ControlEvent["type"], true>` makes this exhaustive at
// compile time in BOTH directions: add a new `ControlEvent` variant (or rename
// one) and this fails to compile until it's listed here. Previously this was a
// hand-maintained denylist of `!==` checks that silently drifted — `UserChatCancelled`
// and `SystemPushFailed` were added to `ControlEvent` but never listed, so those
// events were misrouted to `wireSignalShortFromPayload` and blew up UI catch-up
// with an "Invalid discriminator value" union error.
const controlEventTypes = {
  TaskStateTransition: true,
  McpToolCall: true,
  UncoverRetracted: true,
  UserChat: true,
  UserChatCancelled: true,
  FeedbackResolved: true,
  UserChatDeliveryFailed: true,
  UserChatRouted: true,
  UserChatDeliveryRetried: true,
  UserChatRouteRetried: true,
  UserChatRouteFailed: true,
  UserChatAttemptDelivered: true,
  UserResultDecision: true,

  UserCreateTask: true,
  UserUpdateTaskStatus: true,
  UserApprovePlan: true,
  UserRejectPlan: true,
  UserPlanComments: true,
  UserWireframeComments: true,
  UserDiffComments: true,
  UserDocumentDiffComments: true,
  RuntimeDisconnected: true,
  ConversationReset: true,
  SystemAutoReview: true,
  WebhookPrMerged: true,
  WebhookPrClosed: true,
  WebhookCheckCompleted: true,
  WebhookMergeConflict: true,
  WebhookMergeabilityChanged: true,
  ArtifactCreated: true,
  StopAllAgents: true,
  StopAgent: true,
  AgentDreamingStarted: true,
  AutoRespawnRefused: true,
  UserRespawnAgent: true,
  UserDormantWakeRequested: true,
  GoalFindingsDelivered: true,
  ChildTaskTransition: true,
  SystemInput: true,
  SystemInputSuppressed: true,
  SystemPushFailed: true,
  SystemPublicationFailed: true,
  SystemExternalFailed: true,
  PrePushHookStarted: true,
  TaskSummaryPosted: true,
  TaskPullRequestNotAttached: true,
  TaskResultChannelLost: true,
  TaskChannelDeliveryFailed: true,
  IntegrationDeliveryFailed: true,
  TaskChannelClosed: true,
  TaskAutomaticDeliverySkipped: true,
  DocumentUpdated: true,
  ValidationStarted: true,
  ResultAttemptSubmitted: true,
  ValidationCompleted: true,
  ValidationErrored: true,
  ValidationCancelled: true,
  ExternalMcpCall: true,
  McpStdioExited: true,
} satisfies Record<ControlEvent["type"], true>;

// Lifecycle `type` names no renderable payload shares, so a match on the name
// alone hides the row whatever shape it was persisted with.
const renderablePayloadTypes = new Set<string>([
  ...wireSignalShortSchema.options.map((option) => option.shape.type.value),
  ...Object.keys(controlEventTypes),
]);
const lifecycleOnlyEventTypes = new Set(
  LIFECYCLE_EVENT_TYPES.filter((type) => !renderablePayloadTypes.has(type)),
);

/**
 * SQL side of the name-only half of the lifecycle test: drops rows whose type
 * no renderable payload shares. `WorktreeChanged` and `CommitDetected` pass,
 * since only their payload shape tells the lifecycle fact from the runtime
 * signal (`uiEventWireFromRowOrNull` decides those).
 */
export function excludeLifecycleOnlyEventsWhere(): SQL {
  return notInArray(events.eventType, [...lifecycleOnlyEventTypes]);
}

function isRuntimeSignal(payload: EventPayloadJson): payload is HistoricalRuntimeSignal {
  return !(payload.type in controlEventTypes);
}

/** Recorded hits as the UI wire carries them: each staged hit with its journaled stage id. */
function projectResultHits(
  hits: readonly MemorySearchResultHit[],
  stageIds: readonly (string | null)[] | undefined,
) {
  return hits.map((hit, index) => {
    const stageId = stageIds?.[index];
    return hit.staged && stageId ? { ...hit, stageId } : { ...hit };
  });
}

type RenderableControlEvent = Exclude<ControlEvent, { type: typeof journalOnlyTaskEvent }>;

function controlEventShortFromPayload(payload: RenderableControlEvent): ControlEventShort {
  if (
    payload.type === "ArtifactCreated" &&
    (payload.artifactType === "branch-pushed" || payload.artifactType === "commit")
  ) {
    const history = { ...payload };
    delete history.url;
    return history;
  }
  if (payload.type === "TaskPullRequestNotAttached") {
    return {
      ...payload,
      reason:
        loopHistoryReason(payload.reason) === "no_pr_follow_up_loop"
          ? "no_pr_follow_up_loop"
          : payload.reason,
    };
  }
  if (payload.type === "UserDocumentDiffComments") {
    return {
      type: payload.type,
      userId: payload.userId,
      target: payload.target,
      commentCount: payload.commentCount,
      ...(payload.feedback === undefined ? {} : { feedback: payload.feedback }),
      ...(payload.resultAttemptRef === undefined
        ? {}
        : { resultAttemptRef: payload.resultAttemptRef }),
      ...(payload.comments === undefined
        ? {}
        : {
            comments: payload.comments.map((comment) => ({
              field: comment.field,
              side: comment.side,
              ...(comment.line === undefined ? {} : { line: comment.line }),
              quote: comment.quote,
              body: comment.body,
            })),
          }),
    };
  }
  if (payload.type === "McpToolCall") {
    // Argument identity bindings authorize history server-side, not on the strict UI wire.
    return {
      type: payload.type,
      tool: payload.tool,
      args: payload.tool.startsWith("uncover_")
        ? redactUncoverArgs(payload.args, payload.uncover)
        : payload.args,
      ...(payload.uncover ? { uncover: payload.uncover } : {}),
      ...(payload.client !== undefined ? { client: payload.client } : {}),
      ...(payload.entityRef !== undefined ? { entityRef: payload.entityRef } : {}),
      ...(payload.resultSeqs !== undefined ? { resultSeqs: payload.resultSeqs } : {}),
      ...(payload.resultHits !== undefined
        ? { resultHits: projectResultHits(payload.resultHits, payload.resultHitStageIds) }
        : {}),
      ...(payload.targetProjectId !== undefined
        ? { targetProjectId: payload.targetProjectId }
        : {}),
      ...(payload.rowTarget !== undefined ? { rowTarget: payload.rowTarget } : {}),
      ...(payload.channelPost !== undefined ? { channelPost: payload.channelPost } : {}),
    };
  }
  if (payload.type === "UserChat") {
    // `followupIntent` authorizes the follow-up enqueue server-side; the
    // transcript has no use for it.
    return {
      type: payload.type,
      userId: payload.userId,
      text: payload.text,
      ...(payload.commandId !== undefined ? { commandId: payload.commandId } : {}),
      ...(payload.audience !== undefined ? { audience: payload.audience } : {}),
    };
  }
  if (payload.type === "ValidationCompleted") {
    // Rows persisted before findings decided the gate also carry `verdict`,
    // `roundStatus`, `openFindingCount` and `highestOpenSeverity`. Built from
    // the declared fields only, so none of those reach the strict wire. Rows
    // that predate attempt ordinals or the report lack those fields.
    const { attempt, summary, findings } = payload as Partial<typeof payload>;
    return {
      type: payload.type,
      validationId: payload.validationId,
      kind: payload.kind,
      validatorWire: payload.validatorWire,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(findings !== undefined ? { findings } : {}),
    };
  }
  if (payload.type === "UserDiffComments") {
    const { command: _command, ...wire } = payload;
    void _command;
    return wire;
  }
  if (payload.type === "UserRespawnAgent") {
    const {
      command: _command,
      attemptId: _attemptId,
      executionGeneration: _generation,
      spawnIncarnationId: _incarnation,
      ...wire
    } = payload;
    void _command;
    void _attemptId;
    void _generation;
    void _incarnation;
    return wire;
  }
  return payload;
}

/**
 * `ControlEvent` variants `controlEventShortFromPayload` returns as persisted.
 * TypeScript lets a payload with extra keys flow into the narrower
 * `ControlEventShort`, and the strict wire schema then rejects the whole row at
 * runtime. This guard fails the build instead: every variant listed here must
 * declare no key its wire variant lacks, and a variant that needs one gets an
 * explicit projection above and leaves this list.
 */
type ProjectedControlEventType =
  | "McpToolCall"
  | "UserDocumentDiffComments"
  | "UserChat"
  | "UserDiffComments"
  | "UserRespawnAgent"
  | "ValidationCompleted";
type ServerOnlyControlEventKeys = {
  [K in Exclude<RenderableControlEvent["type"], ProjectedControlEventType>]: Exclude<
    keyof Extract<ControlEvent, { type: K }>,
    keyof Extract<ControlEventShort, { type: K }>
  >;
};
type ControlEventTypesWithServerOnlyKeys = {
  [K in keyof ServerOnlyControlEventKeys]: [ServerOnlyControlEventKeys[K]] extends [never]
    ? never
    : K;
}[keyof ServerOnlyControlEventKeys];
const passThroughControlEventsMatchWire: [ControlEventTypesWithServerOnlyKeys] extends [never]
  ? true
  : ControlEventTypesWithServerOnlyKeys = true;
void passThroughControlEventsMatchWire;

function wireSignalShortFromPayload(signal: HistoricalRuntimeSignal): WireSignalShort {
  switch (signal.type) {
    case "Handshake":
      return {
        type: signal.type,
        runtimeId: signal.runtimeId,
        version: signal.version,
        adapterCount: String(signal.availableAdapters.length),
      };
    case "AgentSpawned":
      return {
        type: signal.type,
        agentId: signal.agentId,
        pid: String(signal.pid),
        worktreePath: signal.worktreePath ?? null,
      };
    case "SpawnFailed":
      return {
        type: signal.type,
        agentId: signal.agentId,
        error: signal.error,
        ...(signal.retryAt !== undefined ? { retryAt: signal.retryAt } : {}),
        ...(signal.errorClass !== undefined ? { errorClass: signal.errorClass } : {}),
      };
    case "AgentStateChanged": {
      let activityFields: { activityType: string; activityDetail: string } | undefined;
      if (signal.state.newState === "working" && signal.state.activity) {
        const act = signal.state.activity;
        const detail =
          act.type === "asking_user"
            ? JSON.stringify(act.detail)
            : act.type === "compacting"
              ? "compacting"
              : act.type === "retrying"
                ? JSON.stringify(act.detail)
                : act.detail;
        activityFields = {
          activityType: act.type,
          activityDetail: detail,
        };
      }
      // Map wire state names to DB/UI names (e.g. memory_update → dreaming)
      const uiState =
        signal.state.newState === "memory_update" ? "dreaming" : signal.state.newState;
      return {
        type: signal.type,
        agentId: signal.agentId,
        ...(signal.executionGeneration != null && {
          executionGeneration: signal.executionGeneration,
        }),
        newState: uiState,
        ...(signal.state.newState === "errored" && {
          errorType: signal.state.errorType,
          ...("quotaResetTime" in signal.state &&
            signal.state.quotaResetTime && {
              quotaResetTime: signal.state.quotaResetTime,
            }),
          ...(signal.state.errorMessage && { errorMessage: signal.state.errorMessage }),
        }),
        ...activityFields,
      };
    }
    case "InputSent":
      return {
        type: signal.type,
        agentId: signal.agentId,
        text: signal.text,
        timestamp: signal.timestamp,
        ...(signal.triggeringEventId && { triggeringEventId: signal.triggeringEventId }),
      };
    case "AgentExited":
      return {
        type: signal.type,
        agentId: signal.agentId,
        exitCode: signal.exitCode === null ? null : String(signal.exitCode),
        signal: signal.signal ?? null,
        exitReason: signal.exitReason,
      };
    case "HeartbeatTimeout":
    case "AgentInactivityObserved":
      return {
        type: signal.type,
        agentId: signal.agentId,
        lastActivity: signal.lastActivity,
      };
    case "ContextLength":
      return {
        type: signal.type,
        agentId: signal.agentId,
        tokensUsed: String(signal.tokensUsed),
        tokensMax: String(signal.tokensMax),
      };
    case "AgentMessage":
      return {
        type: signal.type,
        agentId: signal.agentId,
        responseId: String(signal.responseId),
        text: signal.text,
        ...(signal.usage && {
          inputTokens: String(signal.usage.inputTokens),
          outputTokens: String(signal.usage.outputTokens),
          cacheReadInputTokens: String(signal.usage.cacheReadInputTokens),
          cacheCreationInputTokens: String(signal.usage.cacheCreationInputTokens),
        }),
      };
    case "SubagentMessage":
      return {
        type: signal.type,
        agentId: signal.agentId,
        subagentId: signal.subagentId,
        agentType: signal.agentType,
        description: signal.description,
        ...(signal.usage && {
          inputTokens: String(signal.usage.inputTokens),
          outputTokens: String(signal.usage.outputTokens),
          cacheReadInputTokens: String(signal.usage.cacheReadInputTokens),
          cacheCreationInputTokens: String(signal.usage.cacheCreationInputTokens),
        }),
        ...(signal.prompt !== undefined && { prompt: signal.prompt }),
        ...(signal.response !== undefined && { response: signal.response }),
        ...(signal.tokenUsage && {
          tokenUsage: {
            inputTokens: String(signal.tokenUsage.inputTokens),
            outputTokens: String(signal.tokenUsage.outputTokens),
            cacheReadInputTokens: String(signal.tokenUsage.cacheReadInputTokens),
            cacheCreationInputTokens: String(signal.tokenUsage.cacheCreationInputTokens),
          },
        }),
      };
    case "AgentResponseDelta":
      return {
        type: signal.type,
        agentId: signal.agentId,
        responseId: String(signal.responseId),
        delta: signal.delta,
      };
    case "WorktreeChanged":
      return {
        type: signal.type,
        agentId: signal.agentId,
        dirty: signal.dirty,
        changedFiles: signal.changedFiles,
        uncommittedOnly: true,
        ...(signal.summaryOnly !== undefined && { summaryOnly: signal.summaryOnly }),
      };
    case "CommitDetected":
      return {
        type: signal.type,
        agentId: signal.agentId,
        sha: signal.sha,
        branch: signal.branch,
        message: signal.message,
        changedFiles: signal.changedFiles,
      };
    case "AuthRequired":
      return {
        type: signal.type,
        adapterType: signal.adapterType,
        url: signal.url ?? null,
        needsCode: signal.needsCode,
        ...(signal.code !== undefined && { code: signal.code }),
      };
    case "AuthComplete":
      return { type: signal.type, adapterType: signal.adapterType };
    case "AuthFailed":
      return {
        type: signal.type,
        adapterType: signal.adapterType,
        error: signal.error,
      };
    case "ActiveAgents":
      return {
        type: signal.type,
        count: String(signal.agents.length),
        agentIds: signal.agents.map((a) => a.agentId).join(","),
      };
    case "SessionStarted":
      return {
        type: signal.type,
        agentId: signal.agentId,
        ...(signal.executionGeneration != null && {
          executionGeneration: signal.executionGeneration,
        }),
        sessionId: signal.sessionId,
      };
    case "PtyOutput":
      // PtyOutput is never persisted to DB — this case exists only
      // for exhaustiveness. Broadcast is handled directly by the hub.
      return { type: signal.type, agentId: signal.agentId, data: signal.data };
    case "FeedbackRequested":
      return {
        type: signal.type,
        agentId: signal.agentId,
        executionGeneration: signal.executionGeneration,
        spawnIncarnationId: signal.spawnIncarnationId,
        question: signal.request.question,
        options: JSON.stringify(signal.request.options),
      };
    case "TokenUsage":
      return {
        type: signal.type,
        agentId: signal.agentId,
        inputTokens: String(signal.usage.inputTokens),
        outputTokens: String(signal.usage.outputTokens),
        cacheReadInputTokens: String(signal.usage.cacheReadInputTokens),
        cacheCreationInputTokens: String(signal.usage.cacheCreationInputTokens),
      };
    case "ClaudeUsageReport":
    case "CodexUsageReport":
      // Not surfaced as a per-task UI event; persisted on `runtimes.lastUsage`
      // and broadcast via the per-account `runtimeChanged` invalidation signal.
      return { type: signal.type };
    case "DevServerStarted":
      return {
        type: signal.type,
        agentId: signal.agentId,
        devServerId: signal.devServerId,
        url: signal.url,
      };
    case "DevServerStopped":
      return { type: signal.type, agentId: signal.agentId, devServerId: signal.devServerId };
    case "DevServerFailed":
      return {
        type: signal.type,
        agentId: signal.agentId,
        devServerId: signal.devServerId,
        error: signal.error,
        ...(signal.phase === undefined ? {} : { phase: signal.phase }),
      };
    case "AgentArtifact":
      // The event log excludes base64 bytes. The signal handler stores the blob
      // through FileStorage and emits a separate ArtifactCreated event.
      return {
        type: signal.type,
        agentId: signal.agentId,
        mimeType: signal.mimeType,
        filename: signal.filename,
        title: signal.title,
      };
    case "PlaywrightSessionsChanged":
      return { type: signal.type, agentId: signal.agentId, sessions: signal.sessions };
    case "BranchStatus":
      return {
        type: signal.type,
        agentId: signal.agentId,
        branch: signal.branch,
        baseBranch: signal.baseBranch,
        ahead: String(signal.ahead),
        behind: String(signal.behind),
      };
    case "ExternalMcpCall":
    case "McpStdioExited":
    case "McpCredentialsStale":
    case "AdapterCatalogUpdated":
    case "ForkContextCaptured":
    case "ForkContextFailed":
    case "GitPushFinished":
    case "GitPushCredentialRenewalRequested":
    case "GitPushSshPermissionRequested":
    case "SpawnProgress":
    case "RepoFetchDue":
    case "PrePushHookStarted":
    case "InputDeliveryDropped":
    case "SessionResumable":
    case "AgentArtifactFailed":
    case "WireframePresented":
    case "RuntimeDraining":
      throw new Error(`${signal.type} is an internal synchronization signal`);
    default: {
      // Exhaustive over HistoricalRuntimeSignal at compile time; throw at runtime so a
      // misrouted control event (see `isRuntimeSignal`) fails loudly here rather
      // than emitting an invalid wire object that dies in `uiEventWireSchema.parse`.
      const _exhaustive: never = signal;
      void _exhaustive;
      throw new Error(
        `wireSignalShortFromPayload: unhandled signal type ${(signal as { type?: string }).type ?? "unknown"}`,
      );
    }
  }
}

export function uiEventWireFromRow(row: typeof events.$inferSelect): UiEventWire {
  if (isUiHiddenLifecycleEvent(row.payload)) {
    throw new Error(`${row.payload.type} is an internal lifecycle journal event`);
  }
  if (isInternalDocumentEvent(row.payload)) {
    throw new Error(`${row.payload.type} is an internal document journal event`);
  }
  if (row.payload.type === journalOnlyTaskEvent) {
    throw new Error(`${row.payload.type} is a journal-only task event`);
  }
  const payloadShort = isRuntimeSignal(row.payload)
    ? wireSignalShortFromPayload(row.payload)
    : controlEventShortFromPayload(row.payload);
  const raw = {
    id: row.id,
    taskId: row.taskId,
    channelId: row.channelId,
    agentId: row.agentId,
    eventType: row.eventType,
    source: row.source,
    payload: payloadShort,
    createdAt: row.createdAt.toISOString(),
  };
  return uiEventWireSchema.parse(raw);
}

/** Wire shapes a journal client negotiated through its request params. */
export interface UiWireCapabilities {
  boundFeedback: boolean;
  crossTaskKinds: boolean;
  rowTargets: boolean;
}

export const NO_UI_WIRE_CAPABILITIES: UiWireCapabilities = {
  boundFeedback: false,
  crossTaskKinds: false,
  rowTargets: false,
};

export const ALL_UI_WIRE_CAPABILITIES: UiWireCapabilities = {
  boundFeedback: true,
  crossTaskKinds: true,
  rowTargets: true,
};

export function uiWireCapabilities(params: URLSearchParams): UiWireCapabilities {
  return {
    boundFeedback: params.get(UI_BOUND_FEEDBACK_PARAM) === "1",
    crossTaskKinds: params.get(UI_CROSS_TASK_KINDS_PARAM) === "1",
    rowTargets: params.get(UI_ROW_TARGETS_PARAM) === "1",
  };
}

/** The applied capabilities as param names, echoed so a client can certify a horizon. */
export function uiWireCapabilityNames(capabilities: UiWireCapabilities): string[] {
  return [
    ...(capabilities.boundFeedback ? [UI_BOUND_FEEDBACK_PARAM] : []),
    ...(capabilities.crossTaskKinds ? [UI_CROSS_TASK_KINDS_PARAM] : []),
    ...(capabilities.rowTargets ? [UI_ROW_TARGETS_PARAM] : []),
  ];
}

/** Whether a client with `capabilities` may receive the row at all. */
export function uiWireAdmitsRow(
  row: Pick<typeof events.$inferSelect, "payload">,
  capabilities: UiWireCapabilities,
): boolean {
  return (
    capabilities.crossTaskKinds ||
    row.payload.type !== "SystemInput" ||
    !CROSS_TASK_SYSTEM_INPUT_KINDS.has(row.payload.kind)
  );
}

/**
 * The row as a client with `capabilities` parses it: unnegotiated clients get
 * the original strict survey payload and tool rows without `rowTarget`.
 * Returns `wire` itself when nothing is withheld.
 */
export function wireForCapabilities(
  wire: UiEventWire,
  capabilities: UiWireCapabilities,
): UiEventWire {
  const { payload } = wire;
  if (payload.type === "FeedbackRequested" && !capabilities.boundFeedback) {
    const { type, agentId, question, options } = payload;
    return { ...wire, payload: { type, agentId, question, options } };
  }
  if (
    payload.type === "McpToolCall" &&
    payload.rowTarget !== undefined &&
    !capabilities.rowTargets
  ) {
    const withheld = { ...payload };
    delete withheld.rowTarget;
    return { ...wire, payload: withheld };
  }
  return wire;
}

/**
 * Journal-replay variant: a row the strict wire schema rejects is logged and
 * dropped instead of failing the batch. `uiEventWireFromRow` throws, and both
 * replay paths (the `events.before` page fetch and the `/ws/ui` catch-up loop)
 * map every row of a task, so one unrenderable row would blank the whole
 * transcript / close the socket. Loud in the log, degraded by one row in the UI.
 */
export function uiEventWireFromRowOrNull(
  row: typeof events.$inferSelect,
  capabilities: UiWireCapabilities = NO_UI_WIRE_CAPABILITIES,
): UiEventWire | null {
  if (isUiHiddenJournalEvent(row.payload)) return null;
  if (row.payload.type === "SystemInput" && !isSystemInputKind(row.payload.kind)) return null;
  if (!uiWireAdmitsRow(row, capabilities)) return null;
  try {
    return wireForCapabilities(uiEventWireFromRow(row), capabilities);
  } catch (err) {
    console.error(
      `[ui-event-wire] Unrenderable event ${row.id} (${row.eventType}) on task ${row.taskId}:`,
      err,
    );
    return null;
  }
}
