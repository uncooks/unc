import { RESULT_ACCEPT_PENDING_MESSAGE } from "@/server/engine/messages";
import { askChildPrelock, mcpAskChild } from "@/server/engine/ask-child";
import {
  mcpAcceptCollabChild,
  mcpCancelCollabChild,
  mcpRequestCollabChildChanges,
  mcpSetCollabProgress,
  collabChildToolPrelock,
  mcpCreateCollabChild,
  mcpUpdateCollabChild,
  updateCollabChildPrelock,
  prelockCollabChildCreation,
} from "@/server/engine/collab-child-tools";
import { lockNormalTaskCreation } from "@/server/db/normal-work-authority";
import {
  cancellationCanvasPrelock,
  collabCancellationCanvasPrelock,
  collabDraftPromotionPrelock,
  goalDraftPromotionPrelock,
} from "../cancellation-prelock";
import * as z from "zod";
import { taskContentSchema, taskTitleSchema } from "@/lib/task-schemas";
import { parseUncRef } from "@/lib/unc-ref";
import {
  mcpAccept,
  mcpCancelGoalChild,
  mcpCreateGoalChild,
  mcpFindingDecision,
  mcpPromoteTaskToBacklog,
  mcpPromoteCollabDraftToBacklog,
  mcpRequestChanges,
  mcpRequestValidation,
  mcpSetTaskProgress,
  mcpUpdateChild,
} from "@/server/engine/goal-tools";
import {
  FINDING_DECISION_OPTIONS_MAX,
  FINDING_DECISION_OPTIONS_MIN,
} from "@/server/engine/findings";
import { publishPostCommitTaskMutation } from "@/server/engine/user-signals";
import { submissionValidatorPrelock } from "@/server/engine/validator-selection";
import { mcpNullableInput } from "@/server/mcp/input-schemas";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import type { EntityRefJson } from "@/server/db/json-types";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  agentFilePathInputSchema,
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import {
  withEntityRef,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type ToolCallExtra,
  type ToolRegistrar,
} from "../register-tools";

const taskRefInputSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "task", "Expected a canonical task ref");
const reviewTargetRefSchema = z.string().refine((value) => {
  const kind = parseUncRef(value)?.kind;
  return kind === "resultAttempt" || kind === "planRevision";
}, "Expected a Result attempt or Plan revision ref");
const changeTargetRefSchema = z.string().refine((value) => {
  const kind = parseUncRef(value)?.kind;
  return kind === "resultAttempt" || kind === "planRevision" || kind === "task";
}, "Expected a Result attempt, Plan revision or task ref");
const resultAttemptRefSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "resultAttempt", "Expected a Result attempt ref");
const findingRefSchema = z
  .string()
  .refine((value) => parseUncRef(value)?.kind === "validationFinding", "Expected a finding ref");
const mcpExpectedGoalRelationSchema = mcpNullableInput(taskRefInputSchema).describe(
  "Exact parent goal task ref returned by `read` or `list_tasks`; null is not a wildcard.",
);

/** A child task's entity ref, carrying its project when that is a linked one. */
function childTaskRef(
  session: ResolvedMcpSession,
  child: { taskDbId: string; projectId?: string },
): EntityRefJson {
  return {
    kind: "task",
    taskDbId: child.taskDbId,
    ...(child.projectId !== undefined && child.projectId !== session.projectId
      ? { projectId: child.projectId }
      : {}),
  };
}

function childAcceptanceReceipt(
  session: ResolvedMcpSession,
  result: { taskDbId: string; projectId?: string; pending: boolean },
) {
  return withEntityRef(
    result.pending
      ? { acceptance: "pending", message: RESULT_ACCEPT_PENDING_MESSAGE }
      : { ok: true },
    childTaskRef(session, result),
  );
}

const PLAN_APPROVAL_DESCRIPTION =
  "Require a Plan approval gate before execution. Defaults to true; pass false to skip it.";

export function registerGoalieTools(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
  runRuntimeIoMutationTool?: RunRuntimeIoMutationTool,
): void {
  if (session.isGoalie || session.childParent === "collab")
    registerAskChildTool(server, session, runMutationTool);
  if (!session.isGoalie) {
    if (session.childParent === "collab")
      registerCollabChildTools(server, session, runMutationTool);
    return;
  }

  const createChildInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            title: taskTitleSchema,
            assignment: taskContentSchema.optional(),
            assignment_path: agentFilePathInputSchema.optional(),
            workflow: z.string().min(1),
            user_managed: z.boolean(),
            require_plan_approval: z.boolean().optional().describe(PLAN_APPROVAL_DESCRIPTION),
            from_result: resultAttemptRefSchema
              .optional()
              .describe(
                "Capped direct-child Result attempt whose frozen branch this child replaces.",
              ),
          })
          .refine(
            (input) => hasExactlyOneInput(input.assignment, input.assignment_path),
            "Exactly one of assignment or assignment_path is required",
          )
      : z.strictObject({
          title: taskTitleSchema,
          assignment: taskContentSchema,
          workflow: z.string().min(1),
          user_managed: z.boolean(),
          require_plan_approval: z.boolean().optional().describe(PLAN_APPROVAL_DESCRIPTION),
          from_result: resultAttemptRefSchema
            .optional()
            .describe(
              "Capped direct-child Result attempt whose frozen branch this child replaces.",
            ),
        });
  server.registerTool(
    "create_child",
    {
      taskListPublication: "committed_creation",
      description:
        "Create a child task on this goal's runtime. A parent-managed child starts immediately; a user-managed child waits in setup until a member starts it. A from_result replacement keeps its source's management mode.",
      inputSchema: createChildInputSchema,
    },
    async (
      rawInput: {
        title: string;
        assignment?: string;
        assignment_path?: string;
        workflow: string;
        user_managed: boolean;
        require_plan_approval?: boolean;
        from_result?: string;
      },
      extra: ToolCallExtra,
    ) => {
      const input = {
        ...rawInput,
        assignment: requireInlineInput(
          rawInput.assignment,
          "assignment_path" in rawInput ? rawInput.assignment_path : undefined,
          "assignment_path",
        ),
      };
      return runMutationTool(
        "create_child",
        input,
        async (db) => {
          const { task_id, taskDbId } = await mcpCreateGoalChild(db, session, input, undefined, {
            commandId: mcpToolCommandId(session, "create_child", extra.requestId),
          });
          return withEntityRef({ id: task_id }, { kind: "task", taskDbId });
        },
        // Account and project precede the session task the fence locks.
        { beforeTaskLock: (tx) => lockNormalTaskCreation(tx, session.projectId) },
      );
    },
  );

  const updateChildInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            task_id: taskRefInputSchema.describe("Canonical child task ref"),
            user_managed: z.boolean().optional(),
            title: taskTitleSchema.optional(),
            content: taskContentSchema.optional(),
            content_path: agentFilePathInputSchema.optional(),
            brief: z.string().max(65535).optional(),
          })
          .refine(
            (input) => hasAtMostOneInput(input.content, input.content_path),
            "content and content_path are mutually exclusive",
          )
      : z.strictObject({
          task_id: taskRefInputSchema.describe("Canonical child task ref"),
          user_managed: z.boolean().optional(),
          title: taskTitleSchema.optional(),
          content: taskContentSchema.optional(),
          brief: z.string().max(65535).optional(),
        });
  server.registerTool(
    "update_child",
    {
      description: "Update title/content/brief of a goal child that is still in the `setup` phase.",
      inputSchema: updateChildInputSchema,
    },
    async (rawInput: {
      task_id: string;
      user_managed?: boolean;
      title?: string;
      content?: string;
      content_path?: string;
      brief?: string;
    }) => {
      const input = {
        task_id: rawInput.task_id,
        user_managed: rawInput.user_managed,
        title: rawInput.title,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput ? rawInput.content_path : undefined,
          "content_path",
        ),
        brief: rawInput.brief,
      };
      return runMutationTool("update_child", input, async (db) => {
        const { taskDbId } = await mcpUpdateChild(db, session, input);
        return withEntityRef({ ok: true as const }, { kind: "task", taskDbId });
      });
    },
  );

  server.registerTool(
    "cancel_child",
    {
      description:
        "Cancel a direct child in any non-terminal state, or retire a closed failed child. Closed successful or cancelled children are refused.",
      inputSchema: { ref: taskRefInputSchema },
    },
    async (input, extra) =>
      runMutationTool(
        "cancel_child",
        input,
        async (db) => {
          const goalRef = `unc://${session.projectSlug}/task/${String(session.taskNumber)}`;
          const { taskDbId } = await mcpCancelGoalChild(
            db,
            session,
            { task_id: input.ref, expected_goal_task_id: goalRef },
            { commandId: mcpToolCommandId(session, "cancel_child", extra.requestId) },
          );
          return withEntityRef({ ok: true as const }, { kind: "task", taskDbId });
        },
        cancellationCanvasPrelock(session, input.ref),
      ),
  );

  server.registerTool(
    "promote_task_to_backlog",
    {
      description: "Hand a created task under this goal to the user's backlog.",
      inputSchema: {
        task_id: taskRefInputSchema,
        expected_goal_task_id: mcpExpectedGoalRelationSchema.optional(),
        reason: z.string().min(1).max(2048).optional(),
      },
    },
    async (input, extra) =>
      runMutationTool(
        "promote_task_to_backlog",
        input,
        async (db) => {
          const { taskDbId } = await mcpPromoteTaskToBacklog(db, session, input, {
            commandId: mcpToolCommandId(session, "promote_task_to_backlog", extra.requestId),
          });
          return withEntityRef({ ok: true as const }, { kind: "task", taskDbId });
        },
        goalDraftPromotionPrelock(session, input.task_id),
      ),
  );

  const goalieValidationEntrySchema =
    session.source === "runtime"
      ? z
          .strictObject({
            role: z.string().min(1).optional(),
            assignment: z.string().min(1).max(32768).optional(),
            assignment_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.assignment, input.assignment_path),
            "Exactly one of assignment or assignment_path is required",
          )
      : z.strictObject({
          role: z.string().min(1).optional(),
          assignment: z.string().min(1).max(32768),
        });
  const goalieRequestValidationInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            ref: reviewTargetRefSchema,
            assignment: z.string().min(1).max(32768).optional(),
            assignment_path: agentFilePathInputSchema.optional(),
            validations: z.array(goalieValidationEntrySchema).min(1).max(16).optional(),
          })
          .refine(
            (input) => hasAtMostOneInput(input.assignment, input.assignment_path),
            "assignment and assignment_path are mutually exclusive",
          )
      : z.strictObject({
          ref: reviewTargetRefSchema,
          assignment: z.string().min(1).max(32768).optional(),
          validations: z.array(goalieValidationEntrySchema).min(1).max(16).optional(),
        });
  server.registerTool(
    "request_validation",
    {
      description:
        "Open one atomic validation round for your own current pending Plan, or a direct child Result attempt or Plan revision. Each fresh pass runs on a new validator of its role, counted against the goal's cap of 4 live agents; a repair goes back to its original reviewer and waits queued while that reviewer is busy. Returns round_id and validations[{ref, role, validator, status}], where validator is the wire name of the agent running the pass.",
      inputSchema: goalieRequestValidationInputSchema,
    },
    async (
      rawInput: {
        ref: string;
        assignment?: string;
        assignment_path?: string;
        validations?: { role?: string; assignment?: string; assignment_path?: string }[];
      },
      extra,
    ) => {
      const input = {
        ref: rawInput.ref,
        assignment: optionalInlineInput(
          rawInput.assignment,
          "assignment_path" in rawInput ? rawInput.assignment_path : undefined,
          "assignment_path",
        ),
        validations: rawInput.validations?.map((entry) => ({
          role: entry.role,
          assignment: requireInlineInput(
            entry.assignment,
            "assignment_path" in entry ? entry.assignment_path : undefined,
            "assignment_path",
          ),
        })),
      };
      return runMutationTool(
        "request_validation",
        input,
        (db) =>
          mcpRequestValidation(db, session, input, {
            commandId: mcpToolCommandId(session, "request_validation", extra.requestId),
          }),
        // `openRound` locks the goal's validator runtimes; the fence takes them
        // before the goal task row.
        submissionValidatorPrelock(session.taskId),
      );
    },
  );

  const requestChangesInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            ref: changeTargetRefSchema,
            assignment: z.string().min(1).max(32768).optional(),
            assignment_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.assignment, input.assignment_path),
            "Exactly one of assignment or assignment_path is required",
          )
      : z.strictObject({
          ref: changeTargetRefSchema,
          assignment: z.string().min(1).max(32768),
        });
  server.registerTool(
    "request_changes",
    {
      description:
        "Send a child a new assignment through its current ref: the Plan revision or Result attempt under review (returned to the child), the Result attempt already returned to an executing child, or the task ref of an executing child with nothing submitted. Any other ref is refused with the current one. A Result permits changes below five distinct reviewed attempts, or when every round on its current attempt is cancelled. A completed result-validation pass consumes one review slot per attempt. Pending finding decisions and undecided findings refuse. An admitted request cancels a live validation round on the target and closes the findings that round reported.",
      inputSchema: requestChangesInputSchema,
    },
    async (
      rawInput: { ref: string; assignment?: string; assignment_path?: string },
      extra: ToolCallExtra,
    ) => {
      const input = {
        ref: rawInput.ref,
        assignment: requireInlineInput(
          rawInput.assignment,
          "assignment_path" in rawInput ? rawInput.assignment_path : undefined,
          "assignment_path",
        ),
      };
      return runMutationTool("request_changes", input, async (db) => {
        const result = await mcpRequestChanges(db, session, input, {
          commandId: mcpToolCommandId(session, "request_changes", extra.requestId),
        });
        return withEntityRef(
          {
            ok: true as const,
            ...(result.queued ? { queued: true as const } : {}),
            ...(result.dropped ? { dropped: result.dropped } : {}),
          },
          { kind: "task", taskDbId: result.taskDbId },
        );
      });
    },
  );

  server.registerTool(
    "accept",
    {
      description:
        "Accept a child Result attempt or Plan revision. Accept cancels a live validation round on the target. On a Result it also resolves the child's pending finding decisions and closes the attempt's open findings. When documents or memories must apply before acceptance, the response is {acceptance: \"pending\", message}; wait for the outcome notice.",
      inputSchema: { ref: reviewTargetRefSchema },
    },
    async (input, extra) => {
      const identity = { commandId: mcpToolCommandId(session, "accept", extra.requestId) };
      // Result acceptance stops the child coordinator and waits for its exit,
      // then probes git through the runtime. None of that may run under the
      // mutation fence: the held rows stall the runtime socket that has to
      // deliver the exit. The phase-1 authority binds the exact goalie.
      if (runRuntimeIoMutationTool && parseUncRef(input.ref)?.kind === "resultAttempt") {
        return runRuntimeIoMutationTool("accept", input, async (ioDb, authority) => {
          const result = await mcpAccept(ioDb, session, input, identity, {
            runtimeId: authority.runtimeId,
            executionGeneration: authority.executionGeneration,
            spawnIncarnationId: authority.spawnIncarnationId,
          });
          return childAcceptanceReceipt(session, result);
        });
      }
      return runMutationTool("accept", input, async (db) => {
        const result = await mcpAccept(db, session, input, identity);
        return childAcceptanceReceipt(session, result);
      });
    },
  );

  server.registerTool(
    "finding_decision",
    {
      description:
        "Record one independently replayable goalie decision on a finding. On a child finding escalated to you: answer with option (the number of the choice you pick, as listed in the owner-review notice or read(ref)) or answer (your own instruction), or reject with a reason in comment to close the finding; comment on an answer is an optional note. For a pending child decision beyond the approved goal, ask the user through ask_user first and record their answer here. On a finding of your own pending goal Plan: fixed when the revision addresses it, wont_fix with your rationale in comment, or needs_decision with the question in comment and 2-4 options when the user must decide. Every open finding of your own Plan needs one before you submit_plan again.",
      inputSchema: {
        ref: findingRefSchema,
        decision: z.enum(["answer", "reject", "fixed", "wont_fix", "needs_decision"]),
        option: z.number().int().min(1).max(4).optional(),
        answer: z.string().trim().min(1).max(32768).optional(),
        comment: z.string().min(1).max(32768).optional(),
        options: z
          .array(z.string().trim().min(1).max(512))
          .min(FINDING_DECISION_OPTIONS_MIN)
          .max(FINDING_DECISION_OPTIONS_MAX)
          .optional()
          .describe(
            "needs_decision on your own goal Plan only: the user's choices, each a complete instruction you will follow as written if picked.",
          ),
      },
    },
    async (input, extra) => {
      // The child path publishes its own recipients after commit; a decision
      // on the goal's own Plan publishes the goal's validations here.
      let ownGoalFinding = false;
      return runMutationTool(
        "finding_decision",
        input,
        async (db) => {
          const decided = await mcpFindingDecision(db, session, input, {
            commandId: mcpToolCommandId(session, "finding_decision", extra.requestId),
          });
          ownGoalFinding = decided.ownGoalFinding;
          return withEntityRef(
            { ok: true as const },
            { kind: "validation", validationId: decided.validationId },
          );
        },
        {
          postCommit: async (rootDb) => {
            if (!ownGoalFinding) return;
            await publishPostCommitTaskMutation(rootDb, {
              taskId: session.taskId,
              projectId: session.projectId,
              signals: [{ tag: "validationChanged" }, { tag: "taskChanged" }],
              entitySources: ["validations"],
            });
          },
        },
      );
    },
  );

  server.registerTool(
    "set_task_progress",
    {
      description:
        "Report goal progress. pct=100 moves the goal to review when no child is active; a lower pct while the goal is in review reopens it (an unsubmitted reach returns to execution, a submitted goal Result is invalidated).",
      inputSchema: {
        pct: z.number().int().min(0).max(100),
        note: z.string().min(1).max(32768),
      },
    },
    async (input, extra) =>
      runMutationTool("set_task_progress", input, (db) =>
        mcpSetTaskProgress(db, session, input, {
          commandId: mcpToolCommandId(session, "set_task_progress", extra.requestId),
        }),
      ),
  );
}

/** Collab creation derives user-managed routing from product, never caller input. */
export function collabCreateChildInputSchema(source: ResolvedMcpSession["source"]) {
  const shape = {
    title: taskTitleSchema,
    assignment: taskContentSchema,
    workflow: z.string().min(1),
    project: z.string().min(1).optional(),
    product: z.enum(["code", "other"]).optional(),
    branch: z.string().min(1).optional(),
    require_plan_approval: z.boolean().optional().describe(PLAN_APPROVAL_DESCRIPTION),
    from_result: resultAttemptRefSchema.optional(),
  };
  return source === "runtime"
    ? z
        .strictObject({
          ...shape,
          assignment: taskContentSchema.optional(),
          assignment_path: agentFilePathInputSchema.optional(),
        })
        .refine(
          (input) => hasExactlyOneInput(input.assignment, input.assignment_path),
          "Exactly one of assignment or assignment_path is required",
        )
    : z.strictObject(shape);
}

export function collabUpdateChildInputSchema(source: ResolvedMcpSession["source"]) {
  const shape = {
    expected_card_change_seq: z.number().int().nonnegative().optional(),
    task_id: taskRefInputSchema,
    title: taskTitleSchema.optional(),
    content: taskContentSchema.optional(),
    brief: z.string().max(65535).optional(),
    product: z.enum(["code", "other"]).optional(),
    branch: z.string().min(1).optional(),
  };
  return source === "runtime"
    ? z
        .strictObject({ ...shape, content_path: agentFilePathInputSchema.optional() })
        .refine(
          (input) => hasAtMostOneInput(input.content, input.content_path),
          "content and content_path are mutually exclusive",
        )
    : z.strictObject(shape);
}

/** Registration seam; collab handlers are supplied by the child-operation implementation. */
function registerAskChildTool(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  server.registerTool(
    "ask_child",
    {
      description:
        "Ask a live direct child's coordinator a question. Opens a question todo on you and one on the child's coordinator; the answer is delivered to you when the child answers. End your turn to receive it. With return_to_planning: true the same call also returns the child to planning, as a member's Return to planning does: its executing Plan is rejected, a submitted Result retired and live validation cancelled, and the child answers your question and submits a replacement Plan. It is refused, with no question sent, unless the child is executing or in Result review with a planning phase in its workflow.",
      inputSchema: {
        ref: taskRefInputSchema,
        content: z.string().min(1).max(32768),
        return_to_planning: z
          .boolean()
          .optional()
          .describe(
            "Also return the child to planning; the question should say what the replacement Plan must change.",
          ),
      },
    },
    async (input: { ref: string; content: string; return_to_planning?: boolean }, extra) =>
      runMutationTool(
        "ask_child",
        input,
        async (db) => {
          const { id } = await mcpAskChild(db, session, input);
          return { id };
        },
        {
          ...askChildPrelock(session, input),
          invocationId: mcpToolCommandId(session, "ask_child", extra.requestId),
        },
      ),
  );
}

function registerCollabChildTools(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  server.registerTool(
    "create_child",
    {
      taskListPublication: "committed_creation",
      description:
        "Create a child in this project or a directly linked project. Other children start immediately; Code children wait in setup until a member starts them, and update_child edits them meanwhile.",
      inputSchema: collabCreateChildInputSchema(session.source),
    },
    async (
      rawInput: z.infer<ReturnType<typeof collabCreateChildInputSchema>>,
      extra: ToolCallExtra,
    ) => {
      const input = {
        ...rawInput,
        assignment: requireInlineInput(
          rawInput.assignment,
          "assignment_path" in rawInput ? rawInput.assignment_path : undefined,
          "assignment_path",
        ),
      };
      const commandId = mcpToolCommandId(session, "create_child", extra.requestId);
      return runMutationTool(
        "create_child",
        input,
        async (db) => {
          const created = await mcpCreateCollabChild(db, session, input, { commandId });
          return withEntityRef({ id: created.task_id }, childTaskRef(session, created));
        },
        {
          beforeTaskLock: async (tx) => {
            await prelockCollabChildCreation(tx, session, input, commandId);
          },
        },
      );
    },
  );
  server.registerTool(
    "update_child",
    {
      description: "Update a direct child during setup.",
      inputSchema: collabUpdateChildInputSchema(session.source),
    },
    async (rawInput: z.infer<ReturnType<typeof collabUpdateChildInputSchema>>) => {
      const input = {
        ...rawInput,
        content: optionalInlineInput(
          rawInput.content,
          "content_path" in rawInput && typeof rawInput.content_path === "string"
            ? rawInput.content_path
            : undefined,
          "content_path",
        ),
      };
      return runMutationTool(
        "update_child",
        input,
        async (db) => {
          const updated = await mcpUpdateCollabChild(db, session, input);
          return withEntityRef({ ok: true as const }, childTaskRef(session, updated));
        },
        updateCollabChildPrelock(session, input),
      );
    },
  );
  server.registerTool(
    "promote_task_to_backlog",
    {
      description:
        "Hand an untriaged draft (a task your collab's work created with create_task) to the user's backlog.",
      inputSchema: { task_id: taskRefInputSchema },
    },
    async (input) =>
      runMutationTool(
        "promote_task_to_backlog",
        input,
        async (db) => {
          const promoted = await mcpPromoteCollabDraftToBacklog(db, session, input);
          return withEntityRef({ ok: true as const }, childTaskRef(session, promoted));
        },
        collabDraftPromotionPrelock(session, input.task_id),
      ),
  );
  server.registerTool(
    "cancel_child",
    { inputSchema: { ref: taskRefInputSchema } },
    async (input, extra) =>
      runMutationTool(
        "cancel_child",
        input,
        async (db) => {
          const result = await mcpCancelCollabChild(
            db,
            session,
            { task_id: input.ref },
            { commandId: mcpToolCommandId(session, "cancel_child", extra.requestId) },
          );
          return withEntityRef({ ok: true }, childTaskRef(session, result));
        },
        {
          ...collabChildToolPrelock(session, input.ref),
          ...collabCancellationCanvasPrelock(session, input.ref),
        },
      ),
  );
  const changes =
    session.source === "runtime"
      ? z
          .strictObject({
            ref: changeTargetRefSchema,
            assignment: z.string().min(1).max(32768).optional(),
            assignment_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.assignment, input.assignment_path),
            "Exactly one of assignment or assignment_path is required",
          )
      : z.strictObject({ ref: changeTargetRefSchema, assignment: z.string().min(1).max(32768) });
  server.registerTool(
    "request_changes",
    { inputSchema: changes },
    async (
      input: { ref: string; assignment?: string; assignment_path?: string },
      extra: ToolCallExtra,
    ) =>
      runMutationTool(
        "request_changes",
        input,
        async (db) => {
          const result = await mcpRequestCollabChildChanges(
            db,
            session,
            {
              ref: input.ref,
              assignment: requireInlineInput(
                input.assignment,
                input.assignment_path,
                "assignment_path",
              ),
            },
            { commandId: mcpToolCommandId(session, "request_changes", extra.requestId) },
          );
          return withEntityRef({ ok: true }, childTaskRef(session, result));
        },
        collabChildToolPrelock(session, input.ref, "changes_requested", {
          text: { kind: "text", text: input.assignment ?? "" },
          commandId: mcpToolCommandId(session, "request_changes", extra.requestId),
        }),
      ),
  );
  server.registerTool(
    "accept",
    {
      description:
        'Accept a child Result attempt or Plan revision. When documents or memories must apply before acceptance, the response is {acceptance: "pending", message}; wait for the outcome notice.',
      inputSchema: { ref: reviewTargetRefSchema },
    },
    async (input, extra) =>
      runMutationTool(
        "accept",
        input,
        async (db) => {
          const result = await mcpAcceptCollabChild(db, session, input, {
            commandId: mcpToolCommandId(session, "accept", extra.requestId),
          });
          return childAcceptanceReceipt(session, result);
        },
        collabChildToolPrelock(session, input.ref),
      ),
  );
  // finding_decision is composed in coordinator.ts with its own-task decision path.
  server.registerTool(
    "set_task_progress",
    {
      inputSchema: {
        pct: z.number().int().min(0).max(100),
        note: z.string().min(1).max(32768),
      },
    },
    async (input, extra) =>
      runMutationTool("set_task_progress", input, (db) =>
        mcpSetCollabProgress(db, session, input, {
          commandId: mcpToolCommandId(session, "set_task_progress", extra.requestId),
        }),
      ),
  );
}
