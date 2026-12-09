import { prepareParentAgentDocumentRefsInTransaction } from "@/server/engine/parent-agent-document-refs";
import { childQuestionAnswerDocumentRefs } from "@/server/engine/todos";
import { childAdmissionMarker } from "@/server/engine/handoff-event";
import {
  childInputAdmission,
  lockLinkedChildInputParent,
  linkedChildInputAllowed,
} from "@/server/engine/linked-child-input-authority";
import { projectLinkedChildTodo } from "@/server/engine/linked-child-content";
import { acquireGoalChildEntry } from "@/server/engine/goal-child-entry";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import { and, asc, eq, inArray } from "drizzle-orm";
import * as z from "zod";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  pendingAgentInputs,
  tasks,
  todos,
  type PendingAgentInputKind,
  type TodoKind,
} from "@/server/db/schema";
import { resolveTaskAgentIdFromHandle } from "@/server/engine/agent-handles";
import { McpToolError } from "@/server/engine/delivery";
import { defaultSlackClientFactory } from "@/server/integrations/slack/client";
import {
  mcpCreateTodo,
  mcpCompleteTodo,
  mcpAnswerQuestion,
  mcpResolveBlocker,
  mcpFinishAssignment,
} from "@/server/engine/todos";
import { mcpAskAgent, mcpRaiseBlocker, todoSeqToId } from "@/server/engine/todo-create";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { loadActiveValidatorAuthority } from "@/server/mcp/validator-authority";
import { loadRuntimeMcpIoAuthoritySnapshot } from "@/server/mcp/mutation-authority";
import { withCommitClaimGate } from "@/server/mcp/commit-claim-gate";
import {
  agentFilePathInputSchema,
  hasExactlyOneInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import { terminallyRemovePendingInputsMatching } from "@/server/engine/pending-input-outbox";
import { prepareTodoFiles } from "@/server/engine/todo-files";
import { RuntimeMaterializationBuilder } from "@/server/mcp/runtime-materialization";
import { unavailableUploadsNote } from "@/server/engine/uploads";
import {
  plainText,
  type RunMutationTool,
  type RunPhasedMutationTool,
  type RunTool,
  type ToolRegistrar,
  unfencedMutationRunner,
  unfencedPhasedMutationRunner,
} from "../register-tools";

const directiveInputKind: Partial<Record<TodoKind, PendingAgentInputKind>> = {
  assignment: "assignment",
  question: "question",
  blocker: "blocker",
};

const responseInputKind: Partial<Record<TodoKind, PendingAgentInputKind>> = {
  assignment: "assignment_finished",
  question: "question_answered",
  blocker: "blocker_resolved",
};

async function acknowledgePendingTodoInput(
  db: AppDb,
  session: ResolvedMcpSession,
  todo: typeof todos.$inferSelect,
): Promise<void> {
  const kinds: PendingAgentInputKind[] = [];
  const directiveKind = directiveInputKind[todo.kind];
  if (todo.targetAgentId === session.agentId && directiveKind !== undefined) {
    kinds.push(directiveKind);
  }

  const responseKind = responseInputKind[todo.kind];
  if (todo.completed && todo.resolution !== null && responseKind !== undefined) {
    kinds.push(responseKind);
  }

  if (kinds.length === 0) return;
  await terminallyRemovePendingInputsMatching(db, {
    where: and(
      eq(pendingAgentInputs.taskId, todo.taskId),
      eq(pendingAgentInputs.targetAgentId, session.agentId),
      eq(pendingAgentInputs.refId, todo.id),
      inArray(pendingAgentInputs.kind, kinds),
    ),
    reason: "consumed",
  });
}

export function registerTodoTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runMutationTool: RunMutationTool = unfencedMutationRunner(db, runTool),
  runPhasedMutationTool: RunPhasedMutationTool = unfencedPhasedMutationRunner(db, runTool),
): void {
  const isCoordinator = session.role === "coordinator";

  const createTodoDesc = isCoordinator
    ? "Create a self-tracking todo (progress note) on yourself. To assign work use `assign`; to ask a question use `ask_agent`/`ask_user`."
    : "Create a self-tracking todo (progress note) on yourself. To ask a question use `ask_agent`; to escalate use `raise_blocker`.";

  server.registerTool(
    "create_todo",
    {
      description: createTodoDesc,
      inputSchema: {
        content: z.string().min(1).max(32768).describe("What needs to be done, in markdown format"),
      },
    },
    async (input: { content: string }) =>
      runMutationTool("create_todo", input, async (db) => {
        const { id, warning } = await mcpCreateTodo(db, session, input);
        return { id, ...(warning !== undefined ? { warning } : {}) };
      }),
  );

  server.registerTool(
    "complete_todo",
    {
      description: "Mark a todo complete",
      inputSchema: {
        id: z.number().int().positive().describe("Todo id"),
        resolution: z.string().min(1).max(32768).describe("How this todo was resolved").optional(),
        commit_sha: z
          .string()
          .max(128)
          .optional()
          .describe("Commit that resolves this todo, if applicable"),
      },
    },
    async (input: { id: number; resolution?: string; commit_sha?: string }) =>
      runPhasedMutationTool("complete_todo", input, (root, fence) =>
        withCommitClaimGate(
          root,
          session,
          fence,
          { tool: "complete_todo", commitSha: input.commit_sha },
          (toolDb, beforeWrite) => mcpCompleteTodo(toolDb, session, input, { beforeWrite }),
        ),
      ),
  );

  server.registerTool(
    "list_todos",
    {
      description:
        "List todos. With no agent_id, a worker gets its own todos under `yours` and every other agent's under `others` (each labelled with its owner) — only act on `yours`. Pass agent_id to list a specific agent's todos as a flat list. Defaults to open todos, ordered by id; status done/all includes completed work. limit defaults to 50 (maximum 200), offset to 0.",
      inputSchema: {
        status: z.enum(["open", "done", "all"]).default("open"),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        agent_id: z
          .string()
          .optional()
          .describe(
            "Filter to a specific agent's todos. Omit to get your own todos (`yours`) plus other agents' (`others`).",
          ),
      },
    },
    async (input) =>
      runTool("list_todos", input, async () => {
        if (session.isValidator) {
          if (input.agent_id !== undefined && input.agent_id !== session.agentWire) {
            throw new McpToolError(
              `Validator ${session.agentWire} cannot list todos for ${input.agent_id}; only its own active validation todo is offered`,
            );
          }
          const authority = await loadActiveValidatorAuthority(db, session);
          const active = authority?.todo;
          return {
            yours: active
              ? [{ id: active.seq, kind: active.kind, completed: active.completed }]
              : [],
            others: [],
          };
        }
        const conditions = [eq(todos.taskId, session.taskId)];
        if (input.agent_id !== undefined) {
          const numericId = await resolveTaskAgentIdFromHandle(db, session.taskId, input.agent_id);
          conditions.push(eq(todos.targetAgentId, numericId));
        }
        if (input.status !== "all") conditions.push(eq(todos.completed, input.status === "done"));
        const page = await db
          .select()
          .from(todos)
          .where(and(...conditions))
          .orderBy(asc(todos.seq))
          .limit(input.limit + 1)
          .offset(input.offset);
        const rows = page.slice(0, input.limit);
        const hasMore = page.length > input.limit;
        const paging = {
          has_more: hasMore,
          ...(hasMore ? { next_offset: input.offset + input.limit } : {}),
        };
        const parentIds = rows.flatMap((t) => (t.parentTodoId === null ? [] : [t.parentTodoId]));
        const parents =
          parentIds.length === 0
            ? []
            : await db
                .select({ id: todos.id, seq: todos.seq })
                .from(todos)
                .where(and(eq(todos.taskId, session.taskId), inArray(todos.id, parentIds)));
        const seqByInternalId = new Map(parents.map((t) => [t.id, t.seq]));
        const parentSeq = (internal: string | null): number | null =>
          internal != null ? (seqByInternalId.get(internal) ?? null) : null;

        if (isCoordinator) {
          // Build a map of agentId → wireName for the coordinator view
          const agentRows = await db
            .select({ id: agents.id, wireName: agents.wireName })
            .from(agents)
            .where(eq(agents.taskId, session.taskId));
          const wireById = new Map(agentRows.map((a) => [a.id, a.wireName]));

          return {
            ...paging,
            todos: rows.map((t) => ({
              id: t.seq,
              agent_id: t.targetAgentId !== null ? (wireById.get(t.targetAgentId) ?? null) : null,
              kind: t.kind,
              completed: t.completed,
              parent_id: parentSeq(t.parentTodoId),
              commit_sha: t.commitSha,
            })),
          };
        }

        // Workers: simplified view (no content/resolution — fetch with get_todo).
        const slim = (t: (typeof rows)[number]) => ({
          id: t.seq,
          kind: t.kind,
          completed: t.completed,
          parent_id: parentSeq(t.parentTodoId),
          commit_sha: t.commitSha,
        });

        // Explicit agent_id filter → flat list of just that agent's todos.
        if (input.agent_id !== undefined) {
          return { todos: rows.map(slim), ...paging };
        }

        // No filter → split into the caller's own todos vs other agents'
        // (each labelled with its owner) so a worker never mistakes a sibling
        // agent's todo — e.g. a fork's self-todo — for one of its own.
        const otherAgentRows = await db
          .select({ id: agents.id, wireName: agents.wireName })
          .from(agents)
          .where(eq(agents.taskId, session.taskId));
        const wireById = new Map(otherAgentRows.map((a) => [a.id, a.wireName]));

        const yours: ReturnType<typeof slim>[] = [];
        const others: (ReturnType<typeof slim> & { agent_id: string | null })[] = [];
        for (const t of rows) {
          if (t.targetAgentId === session.agentId) {
            yours.push(slim(t));
          } else {
            others.push({
              ...slim(t),
              agent_id: t.targetAgentId !== null ? (wireById.get(t.targetAgentId) ?? null) : null,
            });
          }
        }
        return { yours, others, ...paging };
      }),
  );

  server.registerTool(
    "get_todo",
    {
      description: "Fetch a todo's full content (and resolution if completed) by id.",
      inputSchema: {
        id: z.number().int().positive().describe("Todo id"),
        summary_only: z
          .boolean()
          .optional()
          .describe(
            "Cheap poll: return only id, completed, and resolution — skip the todo body. Useful for checking whether your assignment/blocker/question was resolved.",
          ),
      },
    },
    async (input: { id: number; summary_only?: boolean }) =>
      runMutationTool("get_todo", input, async (db) => {
        const authority = session.isValidator
          ? await loadActiveValidatorAuthority(db, session)
          : null;
        const taskId = authority?.validation.taskId ?? session.taskId;
        const todoId = await todoSeqToId(db, taskId, input.id);
        const rows = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
        const saved = rows[0];
        const t = saved ? await projectLinkedChildTodo(db, saved) : undefined;
        if (t?.taskId !== taskId) throw new McpToolError("todo not found");
        if (session.isValidator) {
          if (authority?.todo.id !== t.id) throw new McpToolError("todo not found");
        }

        await acknowledgePendingTodoInput(db, session, t);

        const includeContent = input.summary_only !== true;
        const builder =
          session.source === "runtime"
            ? new RuntimeMaterializationBuilder(
                await loadRuntimeMcpIoAuthoritySnapshot(db, session),
              )
            : null;
        const materialized = builder
          ? await prepareTodoFiles(db, builder, { todo: t, force: true, includeContent })
          : {
              content: t.content,
              contentPath: null,
              resolution: t.resolution,
              resolutionPath: null,
              unresolvedUploadIds: [],
            };

        // Cheap-poll variant: completion status + resolution only, dropping the
        // original body the caller already holds.
        if (input.summary_only) {
          const pollLines = [
            `id: ${String(t.seq)}`,
            `completed: ${t.completed ? "true" : "false"}`,
          ];
          if (materialized.resolutionPath !== null) {
            pollLines.push(`resolution_path: ${materialized.resolutionPath}`);
          } else if (materialized.resolution !== null) {
            pollLines.push("", `resolution:\n${materialized.resolution}`);
          }
          if (materialized.unresolvedUploadIds.length > 0) {
            pollLines.push("", unavailableUploadsNote(materialized.unresolvedUploadIds));
          }
          const inline = [`id: ${String(t.seq)}`, `completed: ${t.completed ? "true" : "false"}`];
          if (t.resolution !== null) inline.push("", `resolution:\n${t.resolution}`);
          return builder
            ? builder.plain(inline.join("\n"), pollLines.join("\n"))
            : plainText(pollLines.join("\n"));
        }

        const headerLines = [
          `id: ${String(t.seq)}`,
          `kind: ${t.kind}`,
          `completed: ${t.completed ? "true" : "false"}`,
        ];
        if (isCoordinator) {
          let agentLabel = "null";
          if (t.targetAgentId !== null) {
            const ar = await db
              .select({ wireName: agents.wireName })
              .from(agents)
              .where(eq(agents.id, t.targetAgentId))
              .limit(1);
            agentLabel = ar[0]?.wireName ?? "null";
          }
          headerLines.push(`agent_id: ${agentLabel}`);
        }

        const parts: string[] = [headerLines.join("\n")];
        if (materialized.contentPath !== null) {
          parts.push(`path: ${materialized.contentPath}`);
        } else if (materialized.content !== null) {
          parts.push(`content:\n${materialized.content}`);
        }
        if (materialized.resolutionPath !== null) {
          parts.push(`resolution_path: ${materialized.resolutionPath}`);
        } else if (materialized.resolution !== null) {
          parts.push(`resolution:\n${materialized.resolution}`);
        }
        if (materialized.unresolvedUploadIds.length > 0) {
          parts.push(unavailableUploadsNote(materialized.unresolvedUploadIds));
        }
        // Return as plain text so the markdown bodies (content, resolution)
        // keep real newlines for round-trip use.
        const inline = [headerLines.join("\n"), `content:\n${t.content}`];
        if (t.resolution !== null) inline.push(`resolution:\n${t.resolution}`);
        return builder
          ? builder.plain(inline.join("\n\n"), parts.join("\n\n"))
          : plainText(parts.join("\n\n"));
      }),
  );

  const answerQuestionInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            id: z.number().int().positive().describe("Todo id of the question"),
            answer: z.string().min(1).max(32768).optional(),
            answer_path: agentFilePathInputSchema.optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.answer, input.answer_path),
            "Exactly one of answer or answer_path is required",
          )
      : z.strictObject({
          id: z.number().int().positive().describe("Todo id of the question"),
          answer: z
            .string()
            .min(1)
            .max(32768)
            .describe("Full answer — the only text the asker will see"),
        });
  server.registerTool(
    "answer_question",
    {
      description:
        "Answer a question addressed to you. The `answer` field is the only thing the asker receives — write the FULL answer there. Do NOT output answer in PTY",
      inputSchema: answerQuestionInputSchema,
    },
    async (rawInput: { id: number; answer?: string; answer_path?: string }) => {
      const input = {
        id: rawInput.id,
        answer: requireInlineInput(
          rawInput.answer,
          "answer_path" in rawInput ? rawInput.answer_path : undefined,
          "answer_path",
        ),
      };
      return runMutationTool(
        "answer_question",
        input,
        async (db) =>
          // The tool boundary grants Slack egress: `mcpAnswerQuestion` posts the
          // answer into the thread and retires the ask card through this factory.
          mcpAnswerQuestion(db, session, input, defaultSlackClientFactory),
        {
          beforeTaskLock: async (tx) => {
            const [question] = await tx
              .select({ id: todos.id, childAdmissionId: todos.childAdmissionId })
              .from(todos)
              .where(and(eq(todos.taskId, session.taskId), eq(todos.seq, input.id)))
              .limit(1);
            if (question)
              await prepareParentAgentDocumentRefsInTransaction(
                tx,
                await childQuestionAnswerDocumentRefs(tx, session, question.id, input.answer),
              );
            const permission = await childInputAdmission(tx, {
              taskId: session.taskId,
              notificationId: question?.childAdmissionId
                ? childAdmissionMarker(question.childAdmissionId, "answer").dedupeKey
                : null,
            });
            await lockLinkedChildInputParent(tx, permission);
            if (!(await linkedChildInputAllowed(tx, permission)))
              throw new McpToolError("linked child unavailable");

            const [child] = await tx
              .select({ parentTaskId: tasks.parentTaskId })
              .from(tasks)
              .where(eq(tasks.id, session.taskId));
            await acquireGoalChildEntry(tx, session.taskId, child?.parentTaskId ?? null);
          },
        },
      );
    },
  );

  if (isCoordinator) {
    const resolveBlockerInputSchema =
      session.source === "runtime"
        ? z
            .strictObject({
              id: z.number().int().positive().describe("id of the blocker"),
              resolution: z.string().min(1).max(32768).optional(),
              resolution_path: agentFilePathInputSchema.optional(),
              commit_sha: z.string().max(128).optional(),
            })
            .refine(
              (input) => hasExactlyOneInput(input.resolution, input.resolution_path),
              "Exactly one of resolution or resolution_path is required",
            )
        : z.strictObject({
            id: z.number().int().positive().describe("id of the blocker"),
            resolution: z
              .string()
              .min(1)
              .max(32768)
              .describe("your resolution — the only text the assigner will see"),
            commit_sha: z.string().max(128).optional(),
          });
    server.registerTool(
      "resolve_blocker",
      {
        description:
          "Resolve a blocker todo raised by a worker. The `resolution` field is what the blocked sender receives verbatim. Do NOT output answer in PTY",
        inputSchema: resolveBlockerInputSchema,
      },
      async (rawInput: {
        id: number;
        resolution?: string;
        resolution_path?: string;
        commit_sha?: string;
      }) => {
        const input = {
          id: rawInput.id,
          resolution: requireInlineInput(
            rawInput.resolution,
            "resolution_path" in rawInput ? rawInput.resolution_path : undefined,
            "resolution_path",
          ),
          commit_sha: rawInput.commit_sha,
        };
        return runPhasedMutationTool("resolve_blocker", input, (root, fence) =>
          withCommitClaimGate(
            root,
            session,
            fence,
            { tool: "resolve_blocker", commitSha: input.commit_sha },
            (toolDb, beforeWrite) => mcpResolveBlocker(toolDb, session, input, { beforeWrite }),
          ),
        );
      },
    );
  }

  const finishAssignmentInputSchema =
    session.source === "runtime"
      ? z
          .strictObject({
            id: z.number().int().positive().describe("id of the assignment"),
            outcome: z.string().min(1).max(32768).optional(),
            outcome_path: agentFilePathInputSchema.optional(),
            commit_sha: z.string().max(128).optional(),
          })
          .refine(
            (input) => hasExactlyOneInput(input.outcome, input.outcome_path),
            "Exactly one of outcome or outcome_path is required",
          )
      : z.strictObject({
          id: z.number().int().positive().describe("id of the assignment"),
          outcome: z
            .string()
            .min(1)
            .max(32768)
            .describe("Full outcome — the only text the assigner will see"),
          commit_sha: z.string().max(128).optional(),
        });
  server.registerTool(
    "finish_assignment",
    {
      description:
        "Mark an assignment finished. The `outcome` field is what the assigner receives verbatim. Do NOT output answer in PTY",
      inputSchema: finishAssignmentInputSchema,
    },
    async (rawInput: {
      id: number;
      outcome?: string;
      outcome_path?: string;
      commit_sha?: string;
    }) => {
      const input = {
        id: rawInput.id,
        outcome: requireInlineInput(
          rawInput.outcome,
          "outcome_path" in rawInput ? rawInput.outcome_path : undefined,
          "outcome_path",
        ),
        commit_sha: rawInput.commit_sha,
      };
      return runPhasedMutationTool("finish_assignment", input, (root, fence) =>
        withCommitClaimGate(
          root,
          session,
          fence,
          { tool: "finish_assignment", commitSha: input.commit_sha },
          (toolDb, beforeWrite) => mcpFinishAssignment(toolDb, session, input, { beforeWrite }),
        ),
      );
    },
  );

  server.registerTool(
    "ask_agent",
    {
      description:
        "Ask another agent on this task a question. Creates a question todo on them. You need to be idle in order to recieve the answer.",
      inputSchema: {
        agent_id: z.string().min(1).describe("Target agent id"),
        content: z.string().min(1).max(32768),
        parent_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional: id of a blocker todo you hold, for cascade context"),
      },
    },
    async (input: { agent_id: string; content: string; parent_id?: number }, extra) =>
      runMutationTool(
        "ask_agent",
        input,
        async (db) => {
          const { id, queued } = await mcpAskAgent(db, session, input);
          return { id, ...(queued !== undefined ? { queued } : {}) };
        },
        { invocationId: mcpToolCommandId(session, "ask_agent", extra.requestId) },
      ),
  );

  if (!isCoordinator) {
    server.registerTool(
      "raise_blocker",
      {
        description:
          "Escalate something only the coordinator can decide. The resolution arrives as your next input once you end your turn.",
        inputSchema: {
          content: z.string().min(1).max(32768).describe("issue description"),
        },
      },
      async (input: { content: string }) =>
        runMutationTool("raise_blocker", input, async (db) => {
          const { id, queued } = await mcpRaiseBlocker(db, session, input);
          return { id, ...(queued !== undefined ? { queued } : {}) };
        }),
    );
  }
}
