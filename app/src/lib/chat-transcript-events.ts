import type { UncoverToolMetadata } from "@/lib/uncover-types";
import type { ChildTaskTransitionPayload } from "@/lib/child-task-transition";
import { externalFailurePrefixes } from "@/lib/chat-failure-operation";
import { publicFailureReason } from "@/lib/public-failure-copy";
import { isSystemInputKind } from "@/lib/is-system-input-kind";
import type {
  ChannelPostJson,
  IntegrationInputPresentationJson,
  SystemInputKind,
  ToolRowTargetJson,
} from "@/server/db/json-types";
import { withoutUntrustedNotice } from "@/server/engine/messages/untrusted-input";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import type { UiEventWire } from "@/lib/ui-event-wire";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import type { ChatDeliveryFailureCause, RouteFailure } from "@/server/db/json-types";
import { humanizeErrorDetail } from "@/lib/agent-error-copy";
import type { DocumentDiffTarget } from "@/lib/document-diff-client";
import { normalizeErrorLabel } from "@/lib/agent-error-kind";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import { formatChildPeerLabel } from "@/lib/cross-task-peer";
import { isCommsSystemInputKind, type CommsSystemInputKind } from "@/lib/system-input-kinds";

/** An `ask_child` call's question as a directed row's recipient and body. */
function askChildQuestion(
  payload: Extract<UiEventWire["payload"], { type: "McpToolCall" }>,
): Pick<
  Extract<ChatTranscriptEvent, { kind: "directed" }>,
  "recipientLabel" | "peerProjectId" | "todoSeq" | "body"
> | null {
  if (payload.tool !== "ask_child") return null;
  let args: JsonValue;
  try {
    args = JSON.parse(payload.args) as JsonValue;
  } catch {
    return null;
  }
  if (!isJsonObject(args) || typeof args.content !== "string" || !args.content) return null;
  const ref = typeof args.ref === "string" ? parseUncRef(args.ref) : null;
  if (ref?.kind !== "task") return null;
  return {
    recipientLabel: formatChildPeerLabel(ref.taskNumber),
    ...(payload.targetProjectId ? { peerProjectId: payload.targetProjectId } : {}),
    ...(payload.entityRef?.kind === "todo" ? { todoSeq: payload.entityRef.todoSeq } : {}),
    body: args.content,
  };
}

/** Recover the canonical source from stored document calls whose entity ref
 *  predates `sourceRef`. Calls with no exact source stay inert rather than
 *  guessing that a per-project sequence belongs to the transcript project. */
function transcriptToolEntityRef(
  payload: Extract<UiEventWire["payload"], { type: "McpToolCall" }>,
): Extract<ChatTranscriptEvent, { kind: "tool" }>["entityRef"] {
  const entityRef = payload.entityRef;
  if (entityRef?.kind !== "document" || entityRef.sourceRef !== undefined) return entityRef;
  try {
    const args = JSON.parse(payload.args) as Record<string, JsonValue>;
    const candidate =
      payload.tool === "diff_document" || payload.tool === "update_document"
        ? args.ref
        : payload.tool === "read"
          ? args.ref
          : undefined;
    if (typeof candidate !== "string") return entityRef;
    const parsed = parseDocumentTaskRefSource(candidate);
    return parsed === null ? entityRef : { ...entityRef, sourceRef: candidate };
  } catch {
    return entityRef;
  }
}

/** One finding as the `ValidationCompleted` event reported it. */
export interface ValidationReportFinding {
  ref: string;
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail: string | null;
  path: string | null;
}

/** Normalized chat rows for `ChatTranscript` — discriminated by `kind`. */
export type ChatTranscriptEvent =
  /** `userId` is the AUTHOR, not the viewer — a task can carry turns from
   *  several teammates, and the transcript has to attribute each to the person
   *  who actually sent it. */
  | {
      id: string;
      kind: "user";
      channelId?: string;
      text: string;
      createdAt: string;
      agentId: number | null;
      pending: boolean;
      deliveryStatus?: "pending" | "delivered" | "failed";
      deliveryFailure?: { cause: ChatDeliveryFailureCause; attemptId: string };
      recipientFailures?: RouteFailure[];
      deliveryAttemptId?: string;
      routingAttemptId?: string;
      userId: string;
    }
  | {
      id: string;
      kind: "agent";
      text: string;
      createdAt: string;
      responseId?: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "tool";
      uncover?: UncoverToolMetadata;
      tool: string;
      args: string;
      client?: "mem";
      createdAt: string;
      agentId: number | null;
      entityRef?:
        | { kind: "workflow"; workflowId: string }
        | { kind: "role"; roleId: string }
        | { kind: "memory"; memoryId: number; projectId?: string }
        | { kind: "task"; taskDbId: string; projectId?: string }
        | { kind: "plan"; planId: string; taskDbId: string }
        | { kind: "todo"; todoSeq: number }
        | { kind: "validation"; validationId: string; ref?: string }
        | { kind: "document"; documentSeq: number; sourceRef?: string; projectId?: string }
        | { kind: "wireframe"; wireframeSeq: number; sourceRef: string; projectId?: string };
      /** The linked project of the call's argument ref, when not the host. */
      targetProjectId?: string;
      /** What the row shows and opens beyond its arguments and `entityRef`. */
      rowTarget?: ToolRowTargetJson;
      /** A `memory_search` page with each hit's owning project. */
      resultHits?: {
        projectId: string;
        seq: number;
        description: string;
        staged: boolean;
        stageId?: string;
      }[];
    }
  | {
      id: string;
      kind: "delta";
      delta: string;
      createdAt: string;
      responseId?: string;
      agentId: number | null;
    }
  | { id: string; kind: "reset"; createdAt: string; agentId: number | null }
  | {
      id: string;
      kind: "error";
      message: string;
      detail?: string;
      createdAt: string;
      agentId: number | null;
    }
  | { id: string; kind: "notice"; message: string; createdAt: string; agentId: number | null }
  | {
      id: string;
      kind: "warning";
      message: string;
      detail?: string;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "task-status";
      from: Extract<UiEventWire["payload"], { type: "UserUpdateTaskStatus" }>["from"];
      to: Extract<UiEventWire["payload"], { type: "UserUpdateTaskStatus" }>["to"];
      reason?: Extract<UiEventWire["payload"], { type: "UserUpdateTaskStatus" }>["reason"];
      originTaskId?: string;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "artifact";
      artifactType: string;
      title: string;
      subtitle?: string;
      url?: string;
      artifactId?: string;
      taskDbId?: string;
      taskProjectId?: string;
      memorySeq?: number;
      seq?: number;
      createdAt: string;
      agentId: number | null;
    }
  | { id: string; kind: "task-summary"; summary: string; createdAt: string; agentId: number | null }
  | {
      id: string;
      kind: "document";
      documentId: string;
      documentProjectId?: string;
      documentSeq: number;
      title: string;
      documentKind: string;
      version: number;
      action: "created" | "updated" | "patched" | "moved";
      moveDirection?: "out" | "in";
      moveTaskDbId?: string;
      moveTaskNumber?: number;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "check";
      succeeded: readonly string[];
      failed: readonly string[];
      prNumber: number;
      createdAt: string;
      agentId: number | null;
    }
  | { id: string; kind: "dreaming"; createdAt: string; agentId: number | null; prompt?: string }
  | {
      id: string;
      kind: "subagent";
      subagentId: string;
      agentType: string;
      description: string;
      createdAt: string;
      agentId: number | null;
      prompt?: string;
      response?: string;
      inputTokens?: string;
      outputTokens?: string;
      cacheReadInputTokens?: string;
      cacheCreationInputTokens?: string;
    }
  | {
      id: string;
      kind: "system";
      inputKind: SystemInputKind;
      text: string;
      /** Set when this input was removed without a delivery receipt; the
       *  outcome copy shown under the row. Never contains the input text. */
      deliveryFailure?: string;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "directed";
      commandId?: string;
      pendingCommand?: CommandOverlayEntry;
      inputKind: CommsSystemInputKind;
      /** Sender's durable wire name — agent ids are reused across resets, so
       *  this is what the header renders. */
      senderWire: string;
      recipientAgentId: number | null;
      /** The recipient in another task ("parent", "child #N"); set on the
       *  sender's own record of a cross-task question or answer. */
      recipientLabel?: string;
      /** The other task's project when it is not this task's own; the row
       *  renders its current slug next to the external party's label. */
      peerProjectId?: string;
      /** Set when a human sent this. */
      senderUserId?: string;
      todoSeq?: number;
      /** The sender's own content. Falls back to `text` when the row predates
       *  the structured fields. */
      body: string;
      /** Set when this input was removed without a delivery receipt; the
       *  outcome copy shown under the row. Never contains the input text. */
      deliveryFailure?: string;
      createdAt: string;
      agentId: number | null;
    }
  /** A person, or a bot, writing in through one of the task's integrations — a
   *  Slack message, a PR comment. `agentId` is null: the row belongs to its
   *  external author, and `recipientAgentId` is the agent it was routed to. */
  | {
      id: string;
      kind: "channel-message";
      recipientAgentId: number | null;
      /** Absent on a row admitted before presentation facts were recorded;
       *  `legacy` is then set and `body` is recovered from the framed text. */
      integration?: IntegrationInputPresentationJson;
      legacy?: true;
      /** What was written, before the control plane framed it for the agent. */
      body: string;
      deliveryFailure?: string;
      createdAt: string;
      agentId: null;
    }
  /** A machine event an integration delivered: CI, a webhook, a schedule. */
  | {
      id: string;
      kind: "channel-event";
      recipientAgentId: number | null;
      integration: IntegrationInputPresentationJson;
      body: string;
      deliveryFailure?: string;
      createdAt: string;
      agentId: null;
    }
  /** An agent's `post_to_channel` call: what it asked to send, and where. An
   *  intent, not a receipt; `deliveryFailure` is set once the outbox reports
   *  that the post did not land. */
  | {
      id: string;
      kind: "channel-post";
      channelPost: ChannelPostJson;
      deliveryFailure?: string;
      createdAt: string;
      agentId: number | null;
    }
  | (Omit<ChildTaskTransitionPayload, "type"> & {
      id: string;
      kind: "child-transition";
      createdAt: string;
      agentId: null;
    })
  | {
      id: string;
      kind: "goal-findings";
      findings: string;
      goalTaskDbId: string;
      /** The goal's public `#N`, for the header's reference. */
      goalTaskNumber: number;
      createdAt: string;
      agentId: null;
    }
  | {
      id: string;
      kind: "user-act";
      /** Set when this input was removed without a delivery receipt; the
       *  outcome copy shown under the row. Never contains the input text. */
      deliveryFailure?: string;
      variant:
        | "plan-approved"
        | "plan-rejected"
        | "plan-commented"
        | "result-accepted"
        | "result-merging"
        | "result-merged"
        | "result-merge-failed"
        | "result-accept-returned"
        | "result-changes-requested"
        | "diff-commented"
        | "document-commented"
        | "wireframe-commented";
      /** Absent on `diff-commented` — code review is not about a plan. */
      planId?: string;
      resultId?: string;
      attemptId?: string;
      commandId?: string;
      /** `diff-commented` only: which review scope the comments were left on. */
      scope?: "commit" | "uncommitted" | "task";
      /** `diff-commented` on scope `commit` only. */
      sha?: string;
      /** `wireframe-commented` only: the immutable revision under review. */
      wireframeRef?: string;
      /** The person who decided. Never empty — an empty `userId` is the
       *  control plane, and those map to `rail` instead. */
      userId: string;
      /** The freeform rejection or review text, in full. Absent on an
       *  approval, on a comment-only batch, and on rows written before the
       *  payload carried it. */
      feedback?: string;
      /** Plain text for a failed Result merge. */
      reason?: string;
      /** How many comments the person sent. */
      commentCount?: number;
      /** `plan-rejected` / `plan-commented`: the region comments, each with the
       *  plan text it quotes. Absent on rows written before they were stored. */
      planComments?: readonly { quote: string; body: string }[];
      /** `diff-commented`: each comment with its file and line. */
      diffComments?: readonly { file: string; line: number; side: "old" | "new"; body: string }[];
      /** `document-commented`: the diff the comments were left on. */
      documentTarget?: DocumentDiffTarget;
      /** `document-commented` on a Result revision item. */
      resultAttemptRef?: string;
      /** `document-commented`: each comment with the text it quotes. Absent on
       *  rows that stored only the count. */
      documentComments?: readonly {
        field: "title" | "kind" | "body";
        side: "before" | "after";
        line?: number;
        quote: string;
        body: string;
      }[];
      /** `wireframe-commented`: each comment with the element it is pinned to. */
      wireframeComments?: readonly { elementId: string; elementName: string; body: string }[];
      /** Truncated rejection preview, including comments-only rejections. */
      feedbackPreview?: string;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "rail";
      variant: "plan-approved" | "plan-rejected" | "pr-merged" | "pr-closed" | "merge-conflict";
      planId?: string;
      prNumber?: number;
      prUrl?: string;
      /** Rejection feedback, or the branch a merge conflicted against. */
      detail?: string;
      /**
       * The verdict came from the control plane, not a person: both
       * `engine/validation.ts` and `engine/auto-validation.ts` write
       * `UserApprovePlan`/`UserRejectPlan` with an empty `userId`. It is the
       * ONLY way a plan verdict reaches this kind — a person's goes to
       * `user-act` — so on the two plan variants it is always true, and the
       * folds in `chat-transcript-groups.ts` still assert it rather than
       * inferring it from the kind.
       */
      bySystem?: boolean;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "validation";
      /**
       * Lifecycle states come from their corresponding wire events.
       */
      status: "started" | "completed" | "errored" | "cancelled";
      validationId: string;
      validationKind: "plan" | "result";
      validatorWire: string;
      /** 1-based per-kind attempt counter stamped on the pass. */
      attempt: number;
      /**
       * The report as the validator returned it, carried by the completed
       * event. Immutable — decision and repair state are joined in from the
       * snapshot by the row. Null summary and no findings on rows written
       * before the report rode the event, and on every non-completed status.
       */
      summary: string | null;
      findings: readonly ValidationReportFinding[];
      /** Why a cancelled pass stopped, as its `ValidationCancelled` event
       *  recorded it. Absent on other statuses and on reasonless events. */
      cancelReason?: string;
      /**
       * The pass itself rejected the plan. Set by `dedupeTaskOutcomeToolCalls`
       * when it folds the system `plan-rejected` rail row into this one — not by
       * the mapper, because the fact lives in a SECOND event and this one cannot
       * know it alone.
       */
      rejectedPlan?: boolean;
      /** The mirror of `rejectedPlan`: a passing plan gate on a task nobody has
       *  to approve releases the plan itself, and that approval folds in here. */
      approvedPlan?: boolean;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "result";
      resultId: string;
      attemptId: string;
      /**
       * The attempt's summary as submitted — the row's immutable copy. Review
       * state never rides the event; the row joins it live from the task's
       * Result slice, the same way a validation row joins finding decisions.
       */
      summary: string;
      createdAt: string;
      agentId: number | null;
    }
  | {
      id: string;
      kind: "external-mcp-call";
      server: string;
      method: string;
      tool?: string;
      /** Call outcome; a tool failure is `error` with a 2xx `httpStatus`. */
      status: "ok" | "error";
      /** Absent on legacy rows. */
      httpStatus?: number;
      error?: string;
      latencyMs: number;
      createdAt: string;
      agentId: number | null;
    };

export type DocumentTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "document" }>;

/**
 * Resolve the exact document target a transcript row opens.
 *
 * New events carry the owning project. Rows persisted without that field keep
 * the transcript project's scope for same-project compatibility. The globally
 * unique document id remains the target in both cases, so an old foreign row
 * cannot turn into a different document with the same project-local sequence.
 */
export function documentTranscriptLinkTarget(
  event: DocumentTranscriptEvent,
  transcriptProjectId: string,
  taskId?: string,
): {
  documentId: string;
  projectId: string;
  actingTaskId?: string;
} {
  const projectId = event.documentProjectId ?? transcriptProjectId;
  return {
    documentId: event.documentId,
    projectId,
    ...(taskId !== undefined && projectId === transcriptProjectId ? { actingTaskId: taskId } : {}),
  };
}

/**
 * A goalie's Result change request carries
 * WRITING. Its `findings` argument is a brief for the child's coordinator, so
 * the row renders like the assignment it is (sentence over prose) rather than
 * as a metadata line that opens another task and shows none of it.
 *
 * Keyed on the tool NAME alone, never on whether `args` parsed or `findings`
 * came out of it. Three separate tables consult this — spacing, the run frame's
 * name fold, activity clustering — and a row that renders as prose while the
 * spacing table calls it metadata is a disagreement nobody would find twice.
 * With no body, `TranscriptProseRow` renders the header by itself.
 */
export const GOAL_RETURN_TO_WORK_TOOL = "return_goal_child_to_work";
export const RESULT_CHANGES_TOOL = "request_changes";

export function isGoalReturnToWorkEvent(ev: ChatTranscriptEvent): boolean {
  return (
    ev.kind === "tool" && (ev.tool === RESULT_CHANGES_TOOL || ev.tool === GOAL_RETURN_TO_WORK_TOOL)
  );
}

/**
 * "retrying at 3:14 PM" / "retrying" for a spawn failure the control plane
 * will retry, or null when it will not. `retryAt` is stamped whenever a retry
 * is scheduled; `shutdown_cancelled` is retried immediately and carries none.
 * A `transient` failure without `retryAt` exhausted its retry budget.
 */
function spawnRetryLabel(retryAt: string | undefined, errorClass: string | undefined) {
  if (retryAt !== undefined) {
    const due = new Date(retryAt);
    return isNaN(due.getTime())
      ? "retrying"
      : `retrying at ${due.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }
  return errorClass === "shutdown_cancelled" ? "retrying" : null;
}

export function mapUiEventWireToTranscriptEvent(ev: UiEventWire): ChatTranscriptEvent | null {
  const aid = ev.agentId;
  if (ev.payload.type === "UserChat" && ev.source === "user") {
    return {
      id: ev.id,
      kind: "user",
      text: ev.payload.text,
      ...(ev.channelId ? { channelId: ev.channelId } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
      pending: false,
      deliveryStatus: "delivered",
      userId: ev.payload.userId,
    };
  }
  if (ev.payload.type === "UserChatCancelled") {
    // Rendered side-effect only — the cancelled UserChat row is filtered out
    // in `mapUiEventWiresToTranscriptEvents`. No standalone transcript row.
    return null;
  }
  if (ev.payload.type === "UserChatDeliveryFailed" || ev.payload.type === "UserChatRouted") {
    return null;
  }
  if (ev.payload.type === "McpToolCall" && ev.source === "agent" && ev.payload.channelPost) {
    return {
      id: ev.id,
      kind: "channel-post",
      channelPost: ev.payload.channelPost,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "McpToolCall" && ev.source === "agent") {
    const asked = askChildQuestion(ev.payload);
    if (asked)
      return {
        id: ev.id,
        kind: "directed",
        inputKind: "question",
        // Never rendered: the sender is the local agent `agentId` names.
        senderWire: "",
        recipientAgentId: null,
        ...asked,
        createdAt: ev.createdAt,
        agentId: aid,
      };
    return {
      id: ev.id,
      kind: "tool",
      tool: ev.payload.tool,
      args: ev.payload.args,
      ...(ev.payload.uncover ? { uncover: ev.payload.uncover } : {}),
      ...(ev.payload.client ? { client: ev.payload.client } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
      ...(ev.payload.entityRef ? { entityRef: transcriptToolEntityRef(ev.payload) } : {}),
      ...(ev.payload.targetProjectId ? { targetProjectId: ev.payload.targetProjectId } : {}),
      ...(ev.payload.rowTarget ? { rowTarget: ev.payload.rowTarget } : {}),
      ...(ev.payload.resultHits ? { resultHits: ev.payload.resultHits } : {}),
    };
  }
  if (ev.payload.type === "AgentMessage" && ev.source === "runtime") {
    // An agent that ends a turn without saying anything still emits a finalizing
    // `AgentMessage`. Dropping it here rather than returning null from the row
    // component is what keeps it from producing a display item at all — the
    // transcript frame draws the sender avatar and name around whatever the row
    // renders, so an empty bubble shows up as an orphan name with nothing under
    // it. Same treatment as a clean `AgentExited`.
    if (!ev.payload.text) return null;
    return {
      id: ev.id,
      kind: "agent",
      text: ev.payload.text,
      createdAt: ev.createdAt,
      responseId: ev.payload.responseId,
      agentId: aid,
    };
  }
  if (ev.payload.type === "SubagentMessage" && ev.source === "runtime") {
    return {
      id: ev.id,
      kind: "subagent",
      subagentId: ev.payload.subagentId,
      agentType: ev.payload.agentType,
      description: ev.payload.description,
      createdAt: ev.createdAt,
      agentId: aid,
      ...(ev.payload.prompt !== undefined ? { prompt: ev.payload.prompt } : {}),
      ...(ev.payload.response !== undefined ? { response: ev.payload.response } : {}),
      ...(ev.payload.tokenUsage?.inputTokens !== undefined
        ? { inputTokens: ev.payload.tokenUsage.inputTokens }
        : {}),
      ...(ev.payload.tokenUsage?.outputTokens !== undefined
        ? { outputTokens: ev.payload.tokenUsage.outputTokens }
        : {}),
      ...(ev.payload.tokenUsage?.cacheReadInputTokens !== undefined
        ? { cacheReadInputTokens: ev.payload.tokenUsage.cacheReadInputTokens }
        : {}),
      ...(ev.payload.tokenUsage?.cacheCreationInputTokens !== undefined
        ? { cacheCreationInputTokens: ev.payload.tokenUsage.cacheCreationInputTokens }
        : {}),
    };
  }
  if (ev.payload.type === "AgentResponseDelta" && ev.source === "runtime") {
    const { delta } = ev.payload;
    if (!delta) return null;
    return {
      id: ev.id,
      kind: "delta",
      delta,
      createdAt: ev.createdAt,
      responseId: ev.payload.responseId,
      agentId: aid,
    };
  }
  if (ev.payload.type === "ConversationReset" && ev.source === "system") {
    return { id: ev.id, kind: "reset", createdAt: ev.createdAt, agentId: aid };
  }
  if (ev.payload.type === "UserUpdateTaskStatus") {
    return {
      id: ev.id,
      kind: "task-status",
      from: ev.payload.from,
      to: ev.payload.to,
      ...(ev.payload.reason !== undefined ? { reason: ev.payload.reason } : {}),
      ...(ev.payload.originTaskId !== undefined ? { originTaskId: ev.payload.originTaskId } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  // A plan verdict splits on WHO made it. A person's is their turn (`user-act`,
  // rendered as a sentence over their bubble when they wrote something); the
  // control plane's is an outcome that happened to the agents (`rail`, and
  // foldable into the validation pass that caused it).
  if (ev.payload.type === "UserApprovePlan") {
    if (ev.payload.userId === "") {
      return {
        id: ev.id,
        kind: "rail",
        variant: "plan-approved",
        planId: ev.payload.planId,
        bySystem: true,
        createdAt: ev.createdAt,
        agentId: aid,
      };
    }
    return {
      id: ev.id,
      kind: "user-act",
      commandId: ev.payload.commandId,
      variant: "plan-approved",
      planId: ev.payload.planId,
      userId: ev.payload.userId,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserRejectPlan") {
    if (ev.payload.userId === "") {
      return {
        id: ev.id,
        kind: "rail",
        variant: "plan-rejected",
        planId: ev.payload.planId,
        bySystem: true,
        createdAt: ev.createdAt,
        agentId: aid,
      };
    }
    return {
      id: ev.id,
      kind: "user-act",
      commandId: ev.payload.commandId,
      variant: "plan-rejected",
      planId: ev.payload.planId,
      userId: ev.payload.userId,
      ...(ev.payload.feedback ? { feedback: ev.payload.feedback } : {}),
      ...(ev.payload.commentCount !== undefined ? { commentCount: ev.payload.commentCount } : {}),
      ...(ev.payload.comments?.length ? { planComments: ev.payload.comments } : {}),
      ...(ev.payload.feedbackPreview ? { feedbackPreview: ev.payload.feedbackPreview } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserPlanComments") {
    return {
      id: ev.id,
      kind: "user-act",
      commandId: ev.payload.commandId,
      variant: "plan-commented",
      planId: ev.payload.planId,
      userId: ev.payload.userId,
      commentCount: ev.payload.commentCount,
      ...(ev.payload.comments?.length ? { planComments: ev.payload.comments } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserWireframeComments") {
    return {
      id: ev.id,
      kind: "user-act",
      variant: "wireframe-commented",
      wireframeRef: ev.payload.wireframeRef,
      userId: ev.payload.userId,
      commentCount: ev.payload.commentCount,
      ...(ev.payload.comments?.length ? { wireframeComments: ev.payload.comments } : {}),
      ...(ev.payload.feedback ? { feedback: ev.payload.feedback } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserResultDecision") {
    const variants = {
      accepted: "result-accepted",
      merge_requested: "result-merging",
      merged: "result-merged",
      merge_failed: "result-merge-failed",
      acceptance_returned: "result-accept-returned",
    } as const;
    return {
      id: ev.id,
      kind: "user-act",
      variant: variants[ev.payload.decision],
      ...(ev.payload.decision === "acceptance_returned" && ev.payload.reason !== undefined
        ? { feedback: ev.payload.reason }
        : {}),
      ...(ev.payload.decision === "merge_failed" && ev.payload.reason !== undefined
        ? { reason: ev.payload.reason }
        : {}),
      userId: ev.payload.userId,
      resultId: ev.payload.resultId,
      attemptId: ev.payload.attemptId,
      commandId: ev.payload.commandId,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserDiffComments") {
    return {
      id: ev.id,
      kind: "user-act",
      commandId: ev.payload.commandId,
      variant: ev.payload.resultId ? "result-changes-requested" : "diff-commented",
      resultId: ev.payload.resultId,
      attemptId: ev.payload.attemptId,
      userId: ev.payload.userId,
      scope: ev.payload.scope,
      ...(ev.payload.sha ? { sha: ev.payload.sha } : {}),
      commentCount: ev.payload.commentCount,
      ...(ev.payload.feedback ? { feedback: ev.payload.feedback } : {}),
      ...(ev.payload.comments?.length ? { diffComments: ev.payload.comments } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "UserDocumentDiffComments") {
    return {
      id: ev.id,
      kind: "user-act",
      variant: "document-commented",
      userId: ev.payload.userId,
      documentTarget: ev.payload.target,
      ...(ev.payload.resultAttemptRef ? { resultAttemptRef: ev.payload.resultAttemptRef } : {}),
      commentCount: ev.payload.commentCount,
      ...(ev.payload.comments?.length ? { documentComments: ev.payload.comments } : {}),
      ...(ev.payload.feedback ? { feedback: ev.payload.feedback } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "WebhookPrMerged" || ev.payload.type === "WebhookPrClosed") {
    return {
      id: ev.id,
      kind: "rail",
      variant: ev.payload.type === "WebhookPrMerged" ? "pr-merged" : "pr-closed",
      prNumber: ev.payload.prNumber,
      prUrl: ev.payload.prUrl,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "WebhookMergeConflict") {
    return {
      id: ev.id,
      kind: "rail",
      variant: "merge-conflict",
      prNumber: ev.payload.prNumber,
      detail: ev.payload.targetBranch,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "SpawnFailed" && ev.source === "runtime") {
    const retry = spawnRetryLabel(ev.payload.retryAt, ev.payload.errorClass);
    return retry === null
      ? {
          id: ev.id,
          kind: "error",
          message: `Agent failed to start: ${ev.payload.error}`,
          createdAt: ev.createdAt,
          agentId: aid,
        }
      : {
          id: ev.id,
          kind: "warning",
          message: `Agent failed to start, ${retry}: ${ev.payload.error}`,
          createdAt: ev.createdAt,
          agentId: aid,
        };
  }
  if (
    ev.payload.type === "AgentStateChanged" &&
    (ev.source === "runtime" || ev.source === "system") &&
    ev.payload.newState === "errored"
  ) {
    // Build the same "token + optional formatted suffix" string the status
    // line receives, then run it through the one shared copy map. A second
    // ad-hoc translation in this file would drift away from that map.
    //
    // Normalize the permissive wire string and persisted event payload before
    // rendering it as a classified error.
    const rawErrorType = ev.payload.errorType;
    let token: string = rawErrorType ? normalizeErrorLabel(rawErrorType) : "";
    // The sign-in panel is the one surface for an auth failure, whichever
    // provider raised it.
    if (token === "auth_failure") return null;
    if (token === "quota_exceeded" && ev.payload.quotaResetTime) {
      try {
        const d = new Date(ev.payload.quotaResetTime);
        if (!isNaN(d.getTime())) {
          token += ` · resets at ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
        }
      } catch {
        /* ignore parse errors */
      }
    }
    const detail = token
      ? `: ${humanizeErrorDetail(token, undefined, ev.payload.errorMessage)}`
      : "";
    return {
      id: ev.id,
      kind: "error",
      message: `Agent error${detail}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "AgentExited" && ev.source === "runtime") {
    const reason = ev.payload.exitReason;
    if (!reason || reason === "error") {
      const sig = ev.payload.signal;
      const code = ev.payload.exitCode;
      const detail = sig ? `signal ${sig}` : code !== null ? `exit code ${code}` : "unknown reason";
      return {
        id: ev.id,
        kind: "error",
        message: `Agent exited (${detail})`,
        createdAt: ev.createdAt,
        agentId: aid,
      };
    }
    return null; // clean/stopped exits: status line is sufficient
  }
  if (ev.payload.type === "RuntimeDisconnected") {
    return {
      id: ev.id,
      kind: "error",
      message: "Runtime disconnected",
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "ArtifactCreated") {
    // Memory updates/patches and deletes surface as the clickable green MCP-call
    // bubble (the edit/delete tool row); the gray Bookmark bubble is reserved for
    // newly created memories. The artifact itself still lives in the right-sidebar
    // artifact list (where created/updated/removed are differentiated).
    if (ev.payload.artifactType === "memory-updated") return null;
    if (ev.payload.artifactType === "memory-deleted") return null;
    return {
      id: ev.id,
      kind: "artifact",
      artifactType: ev.payload.artifactType,
      title: ev.payload.title,
      subtitle: ev.payload.subtitle,
      // A stored branch URL names the repository as it was at push time, and
      // that repository may since have been replaced at the same path. Only
      // an explicit, server-verified open may produce a branch link.
      ...(ev.payload.artifactType === "branch-pushed" || ev.payload.artifactType === "commit"
        ? {}
        : { url: ev.payload.url }),
      artifactId: ev.payload.artifactId,
      taskDbId: ev.payload.taskDbId,
      ...(ev.payload.targetProjectId !== undefined
        ? { taskProjectId: ev.payload.targetProjectId }
        : {}),
      ...(ev.payload.memorySeq !== undefined ? { memorySeq: ev.payload.memorySeq } : {}),
      ...(ev.payload.artifactSeq !== undefined ? { seq: ev.payload.artifactSeq } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskAutomaticDeliverySkipped") {
    return {
      id: ev.id,
      kind: "notice",
      message: `Not posted to ${ev.payload.channelDisplayName ?? "the selected destination"} because automatic delivery is routed to the origin channel.`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskPullRequestNotAttached") {
    return {
      id: ev.id,
      kind: "notice",
      message:
        ev.payload.reason === "account_is_being_deleted"
          ? "PR not attached: account is being deleted"
          : ev.payload.reason === "project_is_being_deleted"
            ? "PR not attached: project is being deleted"
            : "PR not attached: no PR follow-up loop",
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "IntegrationDeliveryFailed") {
    const notice = ev.payload.eventType.endsWith(".ci")
      ? "CI outcome notice could not be delivered to the coordinator."
      : `An integration event (${ev.payload.provider}) could not be delivered to this task.`;
    const reason =
      ev.payload.reason === "dead_letter"
        ? "Retries were exhausted."
        : "It waited too long to become deliverable.";
    return {
      id: ev.id,
      kind: "error",
      message: `${notice} ${reason}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskChannelDeliveryFailed") {
    return {
      id: ev.id,
      kind: "error",
      message: `Channel delivery failed. ${channelDeliveryFailureReason(ev.payload.errorCode)}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskChannelClosed") {
    return {
      id: ev.id,
      kind: "notice",
      message: `Task channel ${ev.payload.channelId} closed (${ev.payload.reason}).`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskResultChannelLost") {
    return {
      id: ev.id,
      kind: "notice",
      message: `The task has no active Result channel (${ev.payload.reason}). Configure a Result channel to restore delivery.`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "TaskSummaryPosted") {
    return {
      id: ev.id,
      kind: "task-summary",
      summary: ev.payload.summary,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "DocumentUpdated") {
    return {
      id: ev.id,
      kind: "document",
      documentId: ev.payload.documentId,
      ...(ev.payload.documentProjectId !== undefined
        ? { documentProjectId: ev.payload.documentProjectId }
        : {}),
      documentSeq: ev.payload.documentSeq,
      title: ev.payload.title,
      documentKind: ev.payload.kind,
      version: ev.payload.version,
      action: ev.payload.action,
      ...(ev.payload.moveDirection !== undefined
        ? { moveDirection: ev.payload.moveDirection }
        : {}),
      ...(ev.payload.moveTaskDbId !== undefined ? { moveTaskDbId: ev.payload.moveTaskDbId } : {}),
      ...(ev.payload.moveTaskNumber !== undefined
        ? { moveTaskNumber: ev.payload.moveTaskNumber }
        : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "WebhookCheckCompleted") {
    return {
      id: ev.id,
      kind: "check",
      succeeded: ev.payload.succeeded,
      failed: ev.payload.failed,
      prNumber: ev.payload.prNumber,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "AgentDreamingStarted") {
    return {
      id: ev.id,
      kind: "dreaming",
      createdAt: ev.createdAt,
      agentId: aid,
      ...(ev.payload.prompt !== undefined ? { prompt: ev.payload.prompt } : {}),
    };
  }
  if (ev.payload.type === "AutoRespawnRefused") {
    const { attempts, windowMs, limit } = ev.payload;
    const message =
      limit === "provider_retries"
        ? "Automatic provider retries exhausted"
        : windowMs === undefined
          ? `Automatic restarts stopped after ${String(attempts)} starts without user input`
          : `Auto-restart refused after ${String(attempts)} attempts in ${String(Math.round(windowMs / 60000))} min — start the agent manually to retry`;
    return {
      id: ev.id,
      kind: "error",
      message,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "ChildTaskTransition") {
    return {
      id: ev.id,
      kind: "child-transition",
      childTaskId: ev.payload.childTaskId,
      transition: ev.payload.transition,
      relatedTaskId: ev.payload.relatedTaskId,
      attemptId: ev.payload.attemptId,
      planId: ev.payload.planId,
      createdAt: ev.createdAt,
      agentId: null,
    };
  }
  if (ev.payload.type === "GoalFindingsDelivered") {
    return {
      id: ev.id,
      kind: "goal-findings",
      findings: ev.payload.findings,
      goalTaskDbId: ev.payload.goalTaskId,
      goalTaskNumber: ev.payload.goalTaskNumber,
      createdAt: ev.createdAt,
      // Deliberately not `aid`. The event is written with no author precisely so
      // this stays null; see the kind's doc.
      agentId: null,
    };
  }
  if (ev.payload.type === "SystemInput" && ev.source === "system") {
    if (ev.payload.kind === "memory_review") return null;
    if (!isSystemInputKind(ev.payload.kind)) return null;
    if (ev.payload.kind === "integration_delivery") {
      const { integration, body, text } = ev.payload;
      if (integration?.author.kind === "machine")
        return {
          id: ev.id,
          kind: "channel-event",
          recipientAgentId: aid,
          integration,
          body: body ?? text,
          createdAt: ev.createdAt,
          agentId: null,
        };
      return {
        id: ev.id,
        kind: "channel-message",
        recipientAgentId: aid,
        ...(integration ? { integration } : { legacy: true as const }),
        body: body ?? (integration ? text : legacyIntegrationBody(text)),
        createdAt: ev.createdAt,
        agentId: null,
      };
    }
    const { senderWire, senderAgentId, senderUserId, todoSeq, body, recipientWire, peerProjectId } =
      ev.payload;
    // A directed message requires both the sender and a comms kind.
    if (senderWire && isCommsSystemInputKind(ev.payload.kind)) {
      return {
        id: ev.id,
        kind: "directed",
        inputKind: ev.payload.kind,
        ...(ev.payload.commandId ? { commandId: ev.payload.commandId } : {}),
        senderWire,
        // The wire `agentId` is the RECIPIENT (the agent whose input this was
        // written into); the transcript row belongs to its author.
        recipientAgentId: aid,
        agentId: senderAgentId ?? null,
        ...(senderUserId !== undefined ? { senderUserId } : {}),
        ...(recipientWire !== undefined ? { recipientLabel: recipientWire } : {}),
        ...(peerProjectId !== undefined ? { peerProjectId } : {}),
        ...(todoSeq !== undefined ? { todoSeq } : {}),
        body: body ?? ev.payload.text,
        createdAt: ev.createdAt,
      };
    }
    return {
      id: ev.id,
      kind: "system",
      inputKind: ev.payload.kind,
      text: ev.payload.text,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "SystemInputSuppressed")
    return {
      id: ev.id,
      kind: "error",
      agentId: aid,
      createdAt: ev.createdAt,
      message: `System input ${ev.payload.status === "not_delivered" ? "not delivered" : "cancelled — delivery unconfirmed"} (${ev.payload.reason})`,
    };
  if (ev.payload.type === "SystemPushFailed" && ev.source === "system") {
    return {
      id: ev.id,
      kind: "error",
      message: `Push failed: ${ev.payload.reason}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "SystemExternalFailed" && ev.source === "system") {
    return {
      id: ev.id,
      kind: "error",
      message:
        ev.payload.operation === "toolchain_install"
          ? ev.payload.reason
          : `${externalFailurePrefixes[ev.payload.operation]}: ${ev.payload.reason}`,
      ...(ev.payload.errorTail ? { detail: ev.payload.errorTail } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "DevServerFailed" && ev.source === "runtime") {
    const cause =
      ev.payload.phase === "post_ready" ? "dev_server_crashed" : "dev_server_boot_failed";
    return {
      id: ev.id,
      kind: "error",
      message: `Dev server failed: ${publicFailureReason(cause)}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "SystemPublicationFailed" && ev.source === "system") {
    return {
      id: ev.id,
      kind: "error",
      message: `Pull request failed: ${ev.payload.reason}`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "PrePushHookStarted" && ev.source === "system") {
    const minutes = Math.max(1, Math.round(ev.payload.timeoutSeconds / 60));
    return {
      id: ev.id,
      kind: "notice",
      message: `Running pre-push hook on ${ev.payload.branch} (timeout ${String(minutes)} min)`,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (
    ev.payload.type === "ValidationStarted" ||
    ev.payload.type === "ValidationCompleted" ||
    ev.payload.type === "ValidationErrored" ||
    ev.payload.type === "ValidationCancelled"
  ) {
    return {
      id: ev.id,
      kind: "validation",
      status:
        ev.payload.type === "ValidationStarted"
          ? "started"
          : ev.payload.type === "ValidationCompleted"
            ? "completed"
            : ev.payload.type === "ValidationErrored"
              ? "errored"
              : "cancelled",
      validationId: ev.payload.validationId,
      validationKind: ev.payload.kind,
      // Cancelled passes carry no validator wire (the validator may be gone);
      // the row that renders it only needs a stable label.
      validatorWire:
        ev.payload.type === "ValidationCancelled" ? "validator" : ev.payload.validatorWire,
      // Historical validation events predate attempt and round fields. Preserve
      // the row with a stable first-attempt fallback rather than dropping the
      // task's validation history during strict wire parsing.
      attempt: ev.payload.attempt ?? 1,
      summary: ev.payload.type === "ValidationCompleted" ? (ev.payload.summary ?? null) : null,
      findings: ev.payload.type === "ValidationCompleted" ? (ev.payload.findings ?? []) : [],
      ...(ev.payload.type === "ValidationCancelled" && ev.payload.reason
        ? { cancelReason: ev.payload.reason }
        : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "ResultAttemptSubmitted") {
    return {
      id: ev.id,
      kind: "result",
      resultId: ev.payload.resultId,
      attemptId: ev.payload.attemptId,
      summary: ev.payload.summary,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "McpStdioExited" && ev.source === "runtime") {
    const payload = ev.payload;
    const server = `MCP server ${payload.alias} (${payload.command} ${payload.package})`;
    const message =
      payload.error !== null
        ? `MCP server ${payload.alias} failed: ${payload.error}`
        : payload.signal !== null
          ? `${server} was killed by signal ${String(payload.signal)}`
          : payload.exitCode !== null
            ? `${server} exited with code ${String(payload.exitCode)}`
            : `${server} exited`;
    return {
      id: ev.id,
      kind: "warning",
      message,
      ...(payload.stderrTail ? { detail: payload.stderrTail } : {}),
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  if (ev.payload.type === "ExternalMcpCall" && (ev.source === "agent" || ev.source === "runtime")) {
    return {
      id: ev.id,
      kind: "external-mcp-call",
      server: ev.payload.server,
      method: ev.payload.method,
      ...(ev.payload.tool !== undefined ? { tool: ev.payload.tool } : {}),
      status: ev.payload.status,
      ...(ev.payload.httpStatus !== undefined ? { httpStatus: ev.payload.httpStatus } : {}),
      ...(ev.payload.error !== undefined ? { error: ev.payload.error } : {}),
      latencyMs: ev.payload.latencyMs,
      createdAt: ev.createdAt,
      agentId: aid,
    };
  }
  // WorktreeChanged is rendered as a pinned panel in TaskChatView, not a
  // transcript row — see latestWorktreeChangedFromUiEvents.
  return null;
}

/**
 * Collapse consecutive `kind: "delta"` items sharing the same `agentId` AND
 * `responseId` into one item whose `delta` is the concatenation of all members.
 *
 * Why: the opencode adapter emits one `AgentResponseDelta` per text fragment
 * (often a single word). The runtime now coalesces them on a 250 ms window
 * before they reach the wire (`opencode_protocol.rs`), but during a live
 * stream the UI still receives ~4 delta events per second per response —
 * without this fold each becomes its own bubble, producing a vertical stack
 * of small bubbles instead of one growing message. Claude's path is fine
 * either way (it emits at most one first-line preview per response).
 *
 * The merged item keeps the FIRST member's `id` as the React key so list
 * identity is stable as deltas accumulate.
 *
 * Invariant: input MUST be in chronological order (the caller sorts).
 */
export function mergeConsecutiveDeltas(events: ChatTranscriptEvent[]): ChatTranscriptEvent[] {
  type DeltaEv = Extract<ChatTranscriptEvent, { kind: "delta" }>;
  const out: ChatTranscriptEvent[] = [];
  let pending: DeltaEv | null = null;
  // Whether `pending` is already our own copy, i.e. safe to append into.
  let pendingIsCopy = false;
  for (const ev of events) {
    if (ev.kind === "delta") {
      // Require a defined responseId on both sides — opencode always sets it,
      // but the transcript-event type marks it optional, so refuse to merge
      // when either side is undefined to avoid coalescing unrelated deltas
      // from any future delta source that omits the id.
      const open: DeltaEv | null = pending;
      if (
        open?.responseId !== undefined &&
        ev.responseId !== undefined &&
        open.responseId === ev.responseId &&
        open.agentId === ev.agentId
      ) {
        // Copy on the FIRST merge, never before it. Mutating the input row
        // in place would be catastrophic now that the projection hands back
        // the same object every pass: a live stream would re-append its own
        // text on every re-render. Copying unconditionally is the other
        // extreme — it hands a `memo()`d row a new object on every pass for
        // deltas that never merge, which is most of them.
        const target: DeltaEv = pendingIsCopy ? open : { ...open };
        pendingIsCopy = true;
        target.delta = target.delta + ev.delta;
        pending = target;
        continue;
      }
      if (pending !== null) out.push(pending);
      pending = ev;
      pendingIsCopy = false;
      continue;
    }
    if (pending !== null) {
      out.push(pending);
      pending = null;
      pendingIsCopy = false;
    }
    out.push(ev);
  }
  if (pending !== null) out.push(pending);
  return out;
}

const CHANNEL_DELIVERY_FAILURE_REASONS: Record<string, string> = {
  retry_exhausted: "Delivery retries were exhausted.",
  provider_rejected: "The provider rejected the delivery.",
  destination_access_revoked: "Access to the destination is unavailable.",
  destination_deleted: "The destination is unavailable.",
};

/** Why a channel post did not land, as a sentence. */
export function channelDeliveryFailureReason(errorCode: string): string {
  return CHANNEL_DELIVERY_FAILURE_REASONS[errorCode] ?? "The message could not be delivered.";
}

/** The source line `formatIntegrationInputSource` puts above the payload. */
const LEGACY_SOURCE_LINE = /^(?:Message from |Event )/;
/** The `formatForAgent` markers around an untrusted span. */
const UNTRUSTED_FENCE_LINE = /^(?:<<<[a-z][a-z0-9-]*|[a-z][a-z0-9-]*>>>)$/;

/**
 * What a person wrote, recovered from an integration input admitted before
 * presentation facts were recorded: the framed text minus the untrusted
 * notice, the source line above the payload and the fence markers around it.
 * Display only — the stored event keeps the framed text.
 */
export function legacyIntegrationBody(text: string): string {
  const lines = withoutUntrustedNotice(text).split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first !== -1 && LEGACY_SOURCE_LINE.test(lines[first]?.trim() ?? "")) lines.splice(first, 1);
  return lines
    .filter((line) => !UNTRUSTED_FENCE_LINE.test(line.trim()))
    .join("\n")
    .trim();
}

/** The outcome line for an input removed without a delivery receipt. */
export function suppressionFailureCopy(
  suppression: Readonly<{ status: "not_delivered" | "cancellation_unconfirmed"; reason: string }>,
): string {
  return `${suppression.status === "not_delivered" ? "Not delivered" : "Cancelled — delivery unconfirmed"} (${suppression.reason})`;
}
