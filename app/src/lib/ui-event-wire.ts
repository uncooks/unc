import { uncoverToolMetadataSchema } from "@/lib/uncover-types";
import { toolchainsErrorTailSchema } from "@/lib/toolchains-error-tail";
import { childTaskTransitionPayloadSchema } from "@/lib/child-task-transition";
import {
  externalFailurePrefixes,
  type ExternalFailureOperation,
} from "@/lib/chat-failure-operation";
import type { JsonValue } from "@/lib/json-value";
import { isJsonObject, jsonStringField } from "@/lib/json-value";
import { taskEntityChangeFrameSchema, type TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import { taskStateTransitionEventSchema } from "@/lib/task-state/events";
import { regionCommentLineFields } from "@/lib/region-comment-lines";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import * as z from "zod";

export const chatRouteRecipientWireSchema = z
  .object({
    agentId: z.number().int().positive().nullable(),
    roleId: z.string().min(1),
    wire: z.string().min(1),
  })
  .strict();
export const chatDeliveryFailureCauseWireSchema = z.enum([
  "retired",
  "needs_manual_start",
  "stopped",
  "loop_breaker",
  "suppressed",
  "refused",
  "ttl",
  "deliberate_stop",
]);
export const routeFailureCauseWireSchema = z.enum([
  "retired",
  "needs_manual_start",
  "stopped",
  "loop_breaker",
  "suppressed",
  "refused",
  "ttl",
  "plan_replaced",
  "result_superseded",
  "not_joinable",
  "validation_refused",
  "witness_missing",
]);
export const routeFailureWireSchema = z
  .object({
    recipient: chatRouteRecipientWireSchema,
    cause: routeFailureCauseWireSchema,
    message: z.string().optional(),
  })
  .strict();
const chatRetryCommandWireSchema = z
  .object({ actorId: z.string(), requestHash: z.string() })
  .strict();

const eventSourceEnum = ["user", "system", "runtime", "agent"] as const;

const uiManifestChangedFileSchema = z.object({
  path: z.string(),
  kind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]).optional(),
  oldPath: z.string().optional(),
  binary: z.boolean().optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
});

// Mirrors TaskStatusChangeReason in server/db/json-types.ts. `lib/` cannot
// import server modules because this schema also runs in the browser.
export const taskStatusChangeReasonWireSchema = z.enum([
  "goal_child_failed",
  "goal_cancelled",
  "goal_completed",
  "goal_failed",
]);

export const systemInputKindEnum = z.enum([
  "blocker_resolved",
  "worker_errored",
  "worker_exited",
  "worker_spawn_failed",
  "assignment",
  "question",
  "blocker",
  "assignment_finished",
  "question_answered",
  "blocker_cascade_ready",
  "goal_child_notice",
  "child_status_notice",
  "resume_continue_nudge",
  "memory_review",
  "incomplete_todos_nudge",
  "pre_plan_changes_nudge",
  "unsubmitted_result_nudge",
  "ci_failure_unfixed_nudge",
  "long_idle_workers_nudge",
  "stale_blocker_nudge",
  "worker_work_unintegrated_nudge",
  "workers_idle_unstopped_nudge",
  "result_accept_workers_unstopped_nudge",
  "result_accept_work_unintegrated_nudge",
  "result_accept_goal_children_nudge",
  "goal_idle_nudge",
  "goal_pending_decision_nudge",
  "run_dev_server_nudge",
  "validation_settlement",
  "plan_verdict",
  "task_assignment",
  "integration_delivery",
  "result_invalidated_notice",
  "chat_mention_notice",
  "colleague_joined_notice",
  "todo_cancelled_notice",
  "goal_replacement_notice",
  "goal_relation_notice",
  "goal_feedback_notice",
  "review_notice",
  "document_repair_notice",
  "replanning_notice",
  "user_chat",
  "handoff_return_notice",
  "memory_repair_notice",
  "document_attachment_notice",
  "document_comments",
  "plan_comments",
  "wireframe_comments",
  "code_comments",
  "git_sync_request",
  "finding_notice",
  "validation_notice",
  "git_push_request",
  "fork_failure_notice",
  "merge_conflict_notice",
  "channel_routing_notice",
  "channel_attached_notice",
  "plan_validation_findings_nudge",
  "result_validation_findings_nudge",
  "task_notice",
  "finish_task_nudge",
  "validation_assignment",
  "cross_task_question",
  "cross_task_answer",
]);
const taskStatusEnum = [
  "created",
  "planning",
  "running",
  "review",
  "completed",
  "cancelled",
  "failed",
] as const;

const taskStatusWireSchema = z.enum(taskStatusEnum);

const uiEventBaseSchema = z.object({
  channelId: z.uuid().nullable().optional(),
  id: z.string(),
  taskId: z.string(),
  agentId: z.number().nullable(),
  source: z.enum(eventSourceEnum),
  createdAt: z.string(),
});

const entityRefWireSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workflow"), workflowId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("role"), roleId: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal("memory"),
      memoryId: z.number().int().positive(),
      projectId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("task"),
      taskDbId: z.string().min(1),
      projectId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("plan"), planId: z.string().min(1), taskDbId: z.string().min(1) })
    .strict(),
  z.object({ kind: z.literal("todo"), todoSeq: z.number().int().positive() }).strict(),
  z
    .object({
      kind: z.literal("validation"),
      validationId: z.string().min(1),
      ref: z
        .string()
        .refine((value) => {
          const parsed = parseUncRef(value);
          return parsed?.kind === "validation" || parsed?.kind === "validationFinding";
        })
        .optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("document"),
      documentSeq: z.number().int().positive(),
      sourceRef: z
        .string()
        .refine((value) => parseDocumentTaskRefSource(value) !== null)
        .optional(),
      projectId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("wireframe"),
      wireframeSeq: z.number().int().positive(),
      sourceRef: z.string().refine((value) => {
        const parsed = parseUncRef(value);
        return parsed?.kind === "wireframe" || parsed?.kind === "wireframeRevision";
      }),
      projectId: z.string().min(1).optional(),
    })
    .strict(),
]);

const memorySearchResultHitWireSchema = z
  .object({
    projectId: z.string().min(1),
    seq: z.number().int().positive(),
    description: z.string(),
    staged: z.boolean(),
    /** The staged hit's `memory_stages.id`. */
    stageId: z.string().min(1).optional(),
  })
  .strict();

/** Region comments on a plan, at the limits `rejectPlan`/`commentOnPlan` accept. */
const planCommentsWireSchema = z
  .array(
    z
      .object({
        quote: z.string().max(8192),
        body: z.string().max(8192),
        ...regionCommentLineFields,
      })
      .strict(),
  )
  .max(50);

const integrationInputPresentationWireSchema = z.strictObject({
  provider: z.string(),
  eventType: z.string(),
  channel: z
    .strictObject({
      id: z.string(),
      provider: z.string(),
      kind: z.string(),
      closed: z.literal(true).optional(),
    })
    .optional(),
  author: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("member"),
      userId: z.string(),
      providerUserId: z.string().optional(),
      login: z.string().optional(),
    }),
    z.strictObject({
      kind: z.literal("external"),
      providerUserId: z.string(),
      login: z.string().optional(),
    }),
    z.strictObject({
      kind: z.literal("bot"),
      providerUserId: z.string().optional(),
      login: z.string().optional(),
    }),
    z.strictObject({ kind: z.literal("machine") }),
  ]),
});

const channelPostWireSchema = z.strictObject({
  channelId: z.string(),
  provider: z.string(),
  kind: z.string(),
  text: z.string(),
  fileCount: z.number().int().nonnegative(),
  opIds: z.array(z.string()),
});

/** An agent's MCP tool audit as the transcript reads it. */
const toolRowTargetWireSchema = z
  .object({
    name: z.string().optional(),
    ref: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
    memory: z
      .object({ seq: z.number().int().positive(), stageId: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();

export const mcpToolCallWireSchema = z
  .object({
    type: z.literal("McpToolCall"),
    uncover: uncoverToolMetadataSchema.optional(),
    tool: z.string(),
    args: z.string(),
    client: z.literal("mem").optional(),
    entityRef: entityRefWireSchema.optional(),
    resultSeqs: z.array(z.number().int().positive()).optional(),
    resultHits: z.array(memorySearchResultHitWireSchema).optional(),
    targetProjectId: z.string().min(1).optional(),
    rowTarget: toolRowTargetWireSchema.optional(),
    channelPost: channelPostWireSchema.optional(),
  })
  .strict();

export const controlEventShortSchema = z.discriminatedUnion("type", [
  taskStateTransitionEventSchema,
  mcpToolCallWireSchema,
  z
    .object({
      type: z.literal("UserCreateTask"),
      userId: z.string(),
      number: z.string(),
      status: taskStatusWireSchema,
      requirePlanApproval: z.enum(["true", "false"]),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserUpdateTaskStatus"),
      userId: z.string(),
      from: taskStatusWireSchema,
      to: taskStatusWireSchema,
      reason: taskStatusChangeReasonWireSchema.optional(),
      originTaskId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserApprovePlan"),
      commandId: z.string().min(1).optional(),
      userId: z.string(),
      planId: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserRejectPlan"),
      commandId: z.string().min(1).optional(),
      userId: z.string(),
      planId: z.string(),
      feedbackPreview: z.string(),
      // The freeform rejection text in FULL, which `feedbackPreview` is not:
      // that one is capped at 200 chars and flattens comment bodies into the
      // same string, which is right for a truncated detail and wrong for the
      // bubble this now renders as. Absent on rows written before it existed,
      // and on a comment-only rejection.
      feedback: z.string().max(8192).optional(),
      // How many region comments came with the rejection.
      commentCount: z.number().int().nonnegative().optional(),
      // The comments themselves. Absent on rows written before they were stored.
      comments: planCommentsWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserPlanComments"),
      userId: z.string(),
      planId: z.string(),
      commandId: z.string(),
      requestHash: z.string(),
      commentCount: z.number().int().nonnegative(),
      // Absent on rows written before the comments were stored.
      comments: planCommentsWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserWireframeComments"),
      userId: z.string(),
      commandId: z.string(),
      requestHash: z.string(),
      wireframeRef: z.string(),
      commentCount: z.number().int().nonnegative(),
      feedback: z.string().max(4096).optional(),
      // Absent on rows written before the comments were stored.
      comments: z
        .array(
          z
            .object({
              elementId: z.string(),
              elementName: z.string(),
              body: z.string().max(4096),
            })
            .strict(),
        )
        .max(32)
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserDiffComments"),
      resultId: z.string().min(1).optional(),
      attemptId: z.string().min(1).optional(),
      commandId: z.string().min(1).optional(),
      userId: z.string(),
      scope: z.enum(["commit", "uncommitted", "task"]),
      sha: z.string().optional(),
      commentCount: z.number().int().nonnegative(),
      feedback: z.string().max(8192).optional(),
      // Absent on rows written before the comments were stored.
      comments: z
        .array(
          z
            .object({
              file: z.string().max(4096),
              line: z.number().int().positive(),
              side: z.enum(["old", "new"]),
              body: z.string().max(8192),
            })
            .strict(),
        )
        .max(200)
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserDocumentDiffComments"),
      userId: z.string(),
      target: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("proposal_diff"), proposalRef: z.string().min(1) }).strict(),
        z
          .object({
            kind: z.literal("revision_diff"),
            documentRef: z.string().min(1),
            fromRef: z.string().min(1).nullable(),
            toRef: z.string().min(1),
          })
          .strict(),
      ]),
      commentCount: z.number().int().nonnegative(),
      resultAttemptRef: z.string().min(1).optional(),
      feedback: z.string().max(8192).optional(),
      // Absent on rows that stored only the count.
      comments: z
        .array(
          z
            .object({
              field: z.enum(["title", "kind", "body"]),
              side: z.enum(["before", "after"]),
              line: z.number().int().positive().optional(),
              quote: z.string().max(8192),
              body: z.string().max(8192),
            })
            .strict(),
        )
        .max(200)
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChat"),
      commandId: z.string().min(1).optional(),
      userId: z.string(),
      text: z.string(),
      audience: z.literal("people").optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatCancelled"),
      userId: z.string(),
      triggeringEventId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("FeedbackResolved"),
      agentId: z.string(),
      requestEventId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatDeliveryFailed"),
      triggeringEventId: z.string().min(1),
      reason: z.enum(["dropped", "ttl"]),
      cause: chatDeliveryFailureCauseWireSchema.optional(),
      attemptId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatRouted"),
      triggeringEventId: z.string().min(1),
      attemptId: z.string().min(1),
      recipients: z.array(chatRouteRecipientWireSchema),
      pendingRecipients: z.array(chatRouteRecipientWireSchema),
      failures: z.array(routeFailureWireSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatDeliveryRetried"),
      triggeringEventId: z.string().min(1),
      attemptId: z.string().min(1),
      command: chatRetryCommandWireSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatRouteRetried"),
      triggeringEventId: z.string().min(1),
      attemptId: z.string().min(1),
      recipients: z.array(chatRouteRecipientWireSchema),
      command: chatRetryCommandWireSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatRouteFailed"),
      triggeringEventId: z.string().min(1),
      attemptId: z.string().min(1),
      recipient: chatRouteRecipientWireSchema,
      cause: routeFailureCauseWireSchema,
      message: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserChatAttemptDelivered"),
      triggeringEventId: z.string().min(1),
      attemptId: z.string().min(1),
      recipient: chatRouteRecipientWireSchema.nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserResultDecision"),
      userId: z.string(),
      commandId: z.string().min(1),
      resultId: z.string().min(1),
      attemptId: z.string().min(1),
      decision: z.enum([
        "accepted",
        "merge_requested",
        "merged",
        "merge_failed",
        "acceptance_returned",
      ]),
      reason: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("RuntimeDisconnected"),
      runtimeId: z.string(),
      agentId: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ConversationReset"),
    })
    .strict(),
  z
    .object({
      type: z.literal("SystemAutoReview"),
    })
    .strict(),
  z
    .object({
      type: z.literal("WebhookPrMerged"),
      prNumber: z.number(),
      prUrl: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WebhookPrClosed"),
      prNumber: z.number(),
      prUrl: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WebhookCheckCompleted"),
      prNumber: z.number(),
      succeeded: z.array(z.string()),
      failed: z.array(z.string()),
      headSha: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WebhookMergeConflict"),
      headSha: z.string().optional(),
      prNumber: z.number(),
      targetBranch: z.string(),
      pipelineId: z.number().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WebhookMergeabilityChanged"),
      prNumber: z.number(),
      status: z.enum(["checking", "mergeable"]),
    })
    .strict(),
  z
    .object({
      type: z.literal("ArtifactCreated"),
      artifactType: z.string(),
      title: z.string(),
      subtitle: z.string().optional(),
      url: z.string().optional(),
      /**
       * ULID of the underlying `artifacts` row. Lets the chat transcript open
       * the commit snapshot drawer. Optional because
       * legacy events emitted before this field was added do not carry it.
       */
      artifactId: z.string().optional(),
      /** Task DB id for task lifecycle artifacts — opens the canonical task drawer. */
      taskDbId: z.string().optional(),
      /** Target project DB id for cross-project dev-task artifacts. */
      targetProjectId: z.string().optional(),
      /** Memory seq for `memory-created` artifacts — lets the chat bubble open the memory drawer. */
      memorySeq: z.number().optional(),
      /** Project artifact sequence, shown as `#seq` on the chip. */
      artifactSeq: z.number().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("StopAllAgents"),
      userId: z.string(),
      stoppedCount: z.number(),
    })
    .strict(),
  z
    .object({
      type: z.literal("StopAgent"),
      userId: z.string(),
      agentId: z.string(),
      stopped: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentDreamingStarted"),
      agentId: z.string(),
      prompt: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AutoRespawnRefused"),
      agentId: z.string(),
      attempts: z.number(),
      windowMs: z.number().optional(),
      limit: z.enum(["auto_start_cap", "provider_retries"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserRespawnAgent"),
      userId: z.string(),
      agentId: z.string(),
      taskStateSource: z
        .object({ cycle: z.number().int().positive(), revision: z.number().int().positive() })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("UserDormantWakeRequested"),
      commandId: z.string(),
      requestHash: z.string(),
      userId: z.string(),
      dormantEventId: z.string(),
    })
    .strict(),
  childTaskTransitionPayloadSchema,
  z
    .object({
      type: z.literal("GoalFindingsDelivered"),
      findings: z.string(),
      goalTaskId: z.string(),
      goalTaskNumber: z.number().int(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SystemInput"),
      data: z
        .object({ childAdmissionId: z.string().min(1) })
        .strict()
        .optional(),
      pendingInputId: z.string().optional(),
      commandId: z.string().min(1).optional(),
      // Persisted inputs can carry kinds this build does not render.
      kind: z.string(),
      text: z.string(),
      // Structured form of the same delivery — see the `SystemInput` payload
      // doc in `json-types.ts`. Non-comms kinds omit these fields.
      senderAgentId: z.number().int().optional(),
      senderWire: z.string().optional(),
      senderUserId: z.string().optional(),
      todoSeq: z.number().int().optional(),
      body: z.string().optional(),
      // Cross-task kinds only, which a client receives only after negotiating
      // them (`UI_CROSS_TASK_KINDS_PARAM`).
      recipientWire: z.string().optional(),
      peerProjectId: z.string().optional(),
      integration: integrationInputPresentationWireSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SystemInputSuppressed"),
      pendingInputId: z.string(),
      systemInputEventIds: z.array(z.string()),
      status: z.enum(["not_delivered", "cancellation_unconfirmed"]),
      reason: z.string(),
    })
    .strict(),
  z.object({ type: z.literal("SystemPushFailed"), reason: z.string() }).strict(),
  z.object({ type: z.literal("SystemPublicationFailed"), reason: z.string() }).strict(),
  z
    .object({
      type: z.literal("SystemExternalFailed"),
      operation: z.enum(Object.keys(externalFailurePrefixes) as ExternalFailureOperation[]),
      reason: z.string(),
      errorTail: toolchainsErrorTailSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PrePushHookStarted"),
      branch: z.string(),
      timeoutSeconds: z.number().int(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ValidationStarted"),
      validationId: z.string(),
      kind: z.enum(["plan", "result"]),
      validatorWire: z.string(),
      // Pre-refactor rows predate attempt ordinals.
      attempt: z.number().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ResultAttemptSubmitted"),
      resultId: z.string(),
      attemptId: z.string(),
      summary: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ValidationCompleted"),
      validationId: z.string(),
      kind: z.enum(["plan", "result"]),
      validatorWire: z.string(),
      // Rows written before the report rode the event carry neither.
      summary: z.string().nullable().optional(),
      findings: z
        .array(
          z
            .object({
              ref: z.string(),
              severity: z.enum(["BLOCKER", "MAJOR", "MINOR"]),
              title: z.string(),
              detail: z.string().nullable(),
              path: z.string().nullable(),
            })
            .strict(),
        )
        .optional(),
      // Pre-refactor rows predate attempt ordinals.
      attempt: z.number().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ValidationErrored"),
      validationId: z.string(),
      kind: z.enum(["plan", "result"]),
      validatorWire: z.string(),
      attempt: z.number(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ValidationCancelled"),
      validationId: z.string(),
      kind: z.enum(["plan", "result"]),
      attempt: z.number(),
      reason: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("McpStdioExited"),
      agentId: z.string(),
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.string().min(1),
      alias: z.string(),
      integrationId: z.string().min(1).max(256),
      launchId: z.uuid(),
      command: z.enum(["npx", "uvx"]),
      package: z.string(),
      exitCode: z.number().int().nullable(),
      signal: z.number().int().nullable(),
      error: z
        .enum([
          "launcher not found",
          "spawn failed",
          "initialize timed out",
          "stdout message exceeded limit",
          "malformed stdout",
        ])
        .nullable(),
      stderrTail: z
        .string()
        .refine(
          (value) => new TextEncoder().encode(value).byteLength <= 4096,
          "stderrTail exceeds 4096 UTF-8 bytes",
        ),
    })
    .strict(),
  z
    .object({
      type: z.literal("ExternalMcpCall"),
      server: z.string(),
      method: z.string(),
      tool: z.string().optional(),
      status: z.enum(["ok", "error"]),
      httpStatus: z.number().optional(),
      latencyMs: z.number(),
      error: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("TaskAutomaticDeliverySkipped"),
      channelId: z.string(),
      channelDisplayName: z.string().optional(),
      reason: z.literal("origin_channel_only"),
    })
    .strict(),
  z
    .object({
      type: z.literal("TaskChannelDeliveryFailed"),
      outboxId: z.string(),
      channelId: z.string().nullable(),
      operation: z.string(),
      errorCode: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("IntegrationDeliveryFailed"),
      deliveryId: z.string(),
      provider: z.string(),
      eventType: z.string(),
      reason: z.enum(["dead_letter", "deferred_exhausted"]),
    })
    .strict(),
  z
    .object({ type: z.literal("TaskChannelClosed"), channelId: z.string(), reason: z.string() })
    .strict(),
  z
    .object({
      type: z.literal("TaskPullRequestNotAttached"),
      prNumber: z.number().int().positive(),
      reason: z.enum([
        "no_pr_follow_up_loop",
        "account_is_being_deleted",
        "project_is_being_deleted",
      ]),
    })
    .strict(),
  z
    .object({
      type: z.literal("TaskResultChannelLost"),
      channelId: z.string(),
      reason: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("TaskSummaryPosted"),
      summary: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("DocumentUpdated"),
      documentId: z.string(),
      documentProjectId: z.string().optional(),
      documentSeq: z.number(),
      title: z.string(),
      kind: z.string(),
      version: z.number(),
      action: z.enum(["created", "updated", "patched", "moved"]),
      operation: z.string().optional(),
      moveDirection: z.enum(["out", "in"]).optional(),
      moveTaskDbId: z.string().optional(),
      moveTaskNumber: z.number().optional(),
      text: z.string(),
    })
    .strict(),
]);

export type ControlEventShort = z.infer<typeof controlEventShortSchema>;

export const wireSignalShortSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("Handshake"),
      runtimeId: z.string(),
      version: z.string(),
      adapterCount: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentSpawned"),
      agentId: z.string(),
      pid: z.string(),
      worktreePath: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SpawnFailed"),
      agentId: z.string(),
      error: z.string(),
      /** When the control plane's automatic retry of this spawn becomes due. */
      retryAt: z.string().optional(),
      /** The runtime's failure class (`transient`, `shutdown_cancelled`, ...). */
      errorClass: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentStateChanged"),
      agentId: z.string(),
      executionGeneration: z.number().int().nonnegative().optional(),
      newState: z.string(),
      errorType: z.string().optional(),
      quotaResetTime: z.string().optional(),
      // The provider's own sentence for an errored state, as the runtime sent
      // it. Only `humanizeErrorDetail`'s `policy_refusal` arm prints it.
      errorMessage: z.string().optional(),
      activityType: z.string().optional(),
      activityDetail: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("InputSent"),
      agentId: z.string(),
      text: z.string(),
      timestamp: z.string(),
      triggeringEventId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentExited"),
      agentId: z.string(),
      exitCode: z.string().nullable(),
      signal: z.string().nullable(),
      exitReason: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("HeartbeatTimeout"),
      agentId: z.string(),
      lastActivity: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentInactivityObserved"),
      agentId: z.string(),
      lastActivity: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ContextLength"),
      agentId: z.string(),
      tokensUsed: z.string(),
      tokensMax: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentMessage"),
      agentId: z.string(),
      responseId: z.string(),
      text: z.string(),
      inputTokens: z.string().optional(),
      outputTokens: z.string().optional(),
      cacheReadInputTokens: z.string().optional(),
      cacheCreationInputTokens: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SubagentMessage"),
      agentId: z.string(),
      subagentId: z.string(),
      agentType: z.string(),
      description: z.string(),
      inputTokens: z.string().optional(),
      outputTokens: z.string().optional(),
      cacheReadInputTokens: z.string().optional(),
      cacheCreationInputTokens: z.string().optional(),
      prompt: z.string().optional(),
      response: z.string().optional(),
      tokenUsage: z
        .object({
          inputTokens: z.string().optional(),
          outputTokens: z.string().optional(),
          cacheReadInputTokens: z.string().optional(),
          cacheCreationInputTokens: z.string().optional(),
        })
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentResponseDelta"),
      agentId: z.string(),
      responseId: z.string(),
      delta: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("WorktreeChanged"),
      agentId: z.string(),
      dirty: z.boolean(),
      changedFiles: z.array(uiManifestChangedFileSchema),
      uncommittedOnly: z.literal(true),
      summaryOnly: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("CommitDetected"),
      agentId: z.string(),
      sha: z.string(),
      branch: z.string(),
      message: z.string(),
      changedFiles: z.array(uiManifestChangedFileSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthRequired"),
      adapterType: z.string(),
      url: z.string().nullable(),
      needsCode: z.boolean(),
      code: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthComplete"),
      adapterType: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AuthFailed"),
      adapterType: z.string(),
      error: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ActiveAgents"),
      count: z.string(),
      agentIds: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("SessionStarted"),
      agentId: z.string(),
      executionGeneration: z.number().int().nonnegative().optional(),
      sessionId: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PtyOutput"),
      agentId: z.string(),
      data: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("FeedbackRequested"),
      executionGeneration: z.number().int().nonnegative().optional(),
      spawnIncarnationId: z.uuid().optional(),
      agentId: z.string(),
      question: z.string(),
      options: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("TokenUsage"),
      agentId: z.string(),
      inputTokens: z.string(),
      outputTokens: z.string(),
      cacheReadInputTokens: z.string(),
      cacheCreationInputTokens: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("ClaudeUsageReport"),
    })
    .strict(),
  z
    .object({
      type: z.literal("CodexUsageReport"),
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerStarted"),
      agentId: z.string(),
      devServerId: z.string(),
      url: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerStopped"),
      agentId: z.string(),
      devServerId: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("DevServerFailed"),
      phase: z.enum(["boot", "post_ready"]).optional(),
      agentId: z.string(),
      devServerId: z.string(),
      error: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("AgentArtifact"),
      agentId: z.string(),
      mimeType: z.string(),
      filename: z.string(),
      title: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("PlaywrightSessionsChanged"),
      agentId: z.string(),
      sessions: z.array(
        z.object({
          name: z.string(),
          browser: z.string(),
          startedAt: z.number(),
        }),
      ),
    })
    .strict(),
  z
    .object({
      type: z.literal("BranchStatus"),
      agentId: z.string(),
      branch: z.string(),
      baseBranch: z.string(),
      ahead: z.string(),
      behind: z.string(),
    })
    .strict(),
]);

export type WireSignalShort = z.infer<typeof wireSignalShortSchema>;

export const uiEventPayloadShortSchema = z.union([wireSignalShortSchema, controlEventShortSchema]);

export const uiEventWireSchema = uiEventBaseSchema
  .extend({
    eventType: z.string(),
    payload: uiEventPayloadShortSchema,
  })
  .strict()
  .superRefine((e, ctx) => {
    if (e.eventType !== e.payload.type) {
      ctx.addIssue({
        code: "custom",
        message: `eventType (${e.eventType}) must match payload.type (${e.payload.type})`,
      });
    }
  });

export type UiEventWire = z.infer<typeof uiEventWireSchema>;

// ---------------------------------------------------------------------------
// UI → server WebSocket messages (browser sends these)
// ---------------------------------------------------------------------------

const uiWsQuestionAnswerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("selectOption"), option: z.number() }).strict(),
  z.object({ type: z.literal("selectOptions"), options: z.array(z.number()).min(1) }).strict(),
  z.object({ type: z.literal("freeText"), text: z.string() }).strict(),
]);

const EVENT_CURSOR_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const feedbackRequestIdSchema = z.string().min(1).max(64);
const feedbackEventIdSchema = z.string().regex(EVENT_CURSOR_RE);

export const uiWsMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ptyInput"), agentId: z.string(), data: z.string() }).strict(),
  z
    .object({
      type: z.literal("ptyResize"),
      agentId: z.string(),
      rows: z.number(),
      cols: z.number(),
    })
    .strict(),
  z.object({ type: z.literal("ptyStreamStart"), agentId: z.string() }).strict(),
  z.object({ type: z.literal("ptyStreamStop"), agentId: z.string() }).strict(),
  z.object({ type: z.literal("interruptAgent"), agentId: z.string() }).strict(),
  z
    .object({
      type: z.literal("provideAnswers"),
      requestId: z.uuid(),
      agentId: z.string(),
      answers: z.array(uiWsQuestionAnswerSchema),
    })
    .strict(),
  z
    .object({
      type: z.literal("provideFeedback"),
      requestId: feedbackRequestIdSchema,
      agentId: z.string().regex(/^[1-9]\d*$/),
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
      option: z.string().min(1).max(8),
      /** The `FeedbackRequested` row answered; lets the server record the resolution. */
      eventId: feedbackEventIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("dismissFeedback"),
      requestId: feedbackRequestIdSchema,
      agentId: z.string().regex(/^[1-9]\d*$/),
      executionGeneration: z.number().int().nonnegative(),
      spawnIncarnationId: z.uuid(),
      eventId: feedbackEventIdSchema,
    })
    .strict(),
]);

export type UiWsMessage = z.infer<typeof uiWsMessageSchema>;

export const feedbackAckSchema = z.object({
  type: z.literal("ProvideFeedbackAck"),
  requestId: feedbackRequestIdSchema,
  outcome: z.enum(["submitted", "cancelled", "retry"]),
});
export type FeedbackOutcome = z.infer<typeof feedbackAckSchema>["outcome"];

export const uiProvideAnswersAckSchema = z
  .object({
    type: z.literal("ProvideAnswersAck"),
    requestId: z.uuid(),
    ok: z.boolean(),
    error: z.string().optional(),
  })
  .strict();

export type UiProvideAnswersAck = z.infer<typeof uiProvideAnswersAckSchema>;

export function parseUiProvideAnswersAck(raw: JsonValue): UiProvideAnswersAck | null {
  const result = uiProvideAnswersAckSchema.safeParse(raw);
  return result.success ? result.data : null;
}

export function serializeUiWsMessage(msg: UiWsMessage): string {
  return JSON.stringify(msg);
}

export function parseUiEventWireJson(text: string): UiEventWire | null {
  try {
    const raw = JSON.parse(text) as JsonValue;
    const r = uiEventWireSchema.safeParse(raw);
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Catch-up batching envelope.
//
// The `/ws/ui` connect replay and `/api/task-events` carry runs of events in
// `EventBatch` frames, so a long backlog costs the browser a few `onmessage`
// dispatches and `JSON.parse` calls instead of one per event. The replay ends
// with a `replayComplete` marker. Live pushes are always one event per frame.
// ---------------------------------------------------------------------------

export const UI_REPLAY_COMPLETE = { type: "replayComplete" } as const;

export function isUiReplayComplete(frame: JsonValue): boolean {
  return isJsonObject(frame) && frame.type === UI_REPLAY_COMPLETE.type;
}

/**
 * `tail=1` on `/api/task-events`: `after` is an explicit lower bound for a
 * bounded evidence read (command reconciliation), not a resume cursor, so the
 * response certifies no horizon.
 */
export const UI_WIRE_EVENT_TAIL_PARAM = "tail";

/** Opt in on both journal transports. Strict legacy parsers reject an entire
 * batch if a survey carries execution fields they do not recognize. */
export const UI_BOUND_FEEDBACK_PARAM = "boundFeedback";

/** Opt in on both journal transports to the cross-task `SystemInput` kinds. */
export const UI_CROSS_TASK_KINDS_PARAM = "crossTaskKinds";

/** Opt in on both journal transports to `rowTarget` on MCP tool rows. */
export const UI_ROW_TARGETS_PARAM = "rowTargets";

/** Every wire capability this client requests, as query params. */
export const UI_WIRE_CAPABILITY_PARAMS = {
  [UI_BOUND_FEEDBACK_PARAM]: "1",
  [UI_CROSS_TASK_KINDS_PARAM]: "1",
  [UI_ROW_TARGETS_PARAM]: "1",
} as const;

/** The capability params the warm-up response applied, comma-separated. */
export const UI_WIRE_CAPABILITIES_HEADER = "X-Unc-Wire-Capabilities";

export const UI_RESUME_HORIZON_HEADER = "X-Unc-Resume-Horizon";

/** Capability names from the warm-up header; empty when absent. */
export function parseWireCapabilities(value: string | null): string[] {
  return value ? value.split(",").filter(Boolean) : [];
}

/**
 * A server that applied fewer capabilities than requested omitted rows, so its
 * horizon does not cover this client's journal: resume from the old cursor.
 */
export function certifiedHorizon(
  horizon: string | null,
  applied: readonly string[],
): string | null {
  return Object.keys(UI_WIRE_CAPABILITY_PARAMS).every((name) => applied.includes(name))
    ? horizon
    : null;
}

/**
 * The replay marker's fields.
 * - `horizon`: every visible row with an id at or below it was in the replay
 *   (null when the server cannot certify one).
 * - `head`: the task's newest event id when the replay read began.
 * - `resync`: the server dropped task entity frames while the replay ran.
 * - `version`: the task version read after the socket was registered. A write
 *   above it sends its frame to this socket; one at or below it may have sent
 *   it earlier (null when the server states none).
 */
export interface UiReplayCompleteFields {
  horizon: string | null;
  head: string | null;
  resync: boolean;
  version: number | null;
  /** The capability params the replay applied. */
  capabilities: string[];
}

export function parseUiReplayComplete(frame: JsonValue): UiReplayCompleteFields | null {
  if (!isJsonObject(frame) || frame.type !== UI_REPLAY_COMPLETE.type) return null;
  const cursor = (value: JsonValue | undefined): string | null =>
    typeof value === "string" && EVENT_CURSOR_RE.test(value) ? value : null;
  return {
    horizon: cursor(frame.horizon),
    head: cursor(frame.head),
    resync: frame.resync === true,
    version:
      typeof frame.version === "number" && Number.isSafeInteger(frame.version)
        ? frame.version
        : null,
    capabilities: Array.isArray(frame.capabilities)
      ? frame.capabilities.filter((name): name is string => typeof name === "string")
      : [],
  };
}

/** A resume cursor read from the warm-up header; null when absent or malformed. */
export function parseResumeHorizon(value: string | null): string | null {
  return value !== null && EVENT_CURSOR_RE.test(value) ? value : null;
}

export const uiEventBatchMessageSchema = z
  .object({
    type: z.literal("EventBatch"),
    events: z.array(uiEventWireSchema),
  })
  .strict();

/**
 * Parse an already-JSON-parsed frame as an `EventBatch`, returning its events;
 * null if it isn't one. The caller has already parsed the frame as JSON.
 */
export function parseUiEventBatchMessage(raw: JsonValue): UiEventWire[] | null {
  const r = uiEventBatchMessageSchema.safeParse(raw);
  return r.success ? r.data.events : null;
}

// ---------------------------------------------------------------------------
// Non-persisted task entity frames. These are control frames, not journal rows.
// ---------------------------------------------------------------------------

/**
 * An incomplete frame asks for a fresh entity. Without its ids `onIncomplete`
 * gets no scope and refreshes the socket's own task: the server sends such a
 * frame when it could not build the one for a committed change.
 */
export function routeTaskEntityChangeFrame(
  raw: JsonValue,
  onMessage: (message: TaskEntityChangeFrame) => void,
  onIncomplete: (scope?: { projectId: string; taskId: string }) => void,
): boolean {
  if (!isJsonObject(raw) || raw.type !== "TaskEntityChanged") {
    return false;
  }
  const message = taskEntityChangeFrameSchema.safeParse(raw);
  if (message.success) {
    onMessage(message.data);
  } else {
    const projectId = jsonStringField(raw, "projectId");
    const taskId = jsonStringField(raw, "taskId");
    onIncomplete(projectId && taskId ? { projectId, taskId } : undefined);
  }
  return true;
}
