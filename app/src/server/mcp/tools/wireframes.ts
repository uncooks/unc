import { WIREFRAME_RATIONALE_MAX } from "@/server/engine/wireframe-rationale-limit";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { ulid } from "ulid";
import * as z from "zod";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { McpToolError } from "@/server/engine/delivery";
import { materializeWireframeBundleToRuntime } from "@/server/engine/wireframe-bundle";
import {
  associateWireframeWithTask,
  findAgentWireframeCommandRevision,
  WireframeValidationError,
  WireframeConflictError,
  WireframeNotFoundError,
  type WireframeRevisionView,
} from "@/server/engine/wireframes";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { presentWireframeCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { isRuntimeConnected } from "@/server/runtime/connection";
import {
  registerWireframeHint,
  reserveWireframePresentationRequest,
  releaseUndispatchedWireframePresentation,
  PRESENT_WIREFRAME_TIMEOUT_MS,
  waitForWireframePresentation,
} from "@/server/runtime/wireframe-waiter";
import {
  type RunRuntimeIoMutationTool,
  type RunTool,
  type ToolRegistrar,
  unfencedRuntimeIoMutationRunner,
} from "../register-tools";

const exactWireframeRef = z.string().refine((value) => {
  return parseUncRef(value)?.kind === "wireframeRevision";
}, "Expected an exact wireframe revision ref");

async function associateCallingTask(
  db: AppDb,
  session: ResolvedMcpSession,
  revision: WireframeRevisionView,
): Promise<void> {
  await db.transaction((tx) =>
    associateWireframeWithTask(tx, {
      projectId: session.projectId,
      taskId: session.taskId,
      ref: revision.ref,
    }),
  );
}

export function registerWireframeTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runRuntimeIoMutationTool: RunRuntimeIoMutationTool = unfencedRuntimeIoMutationRunner(
    db,
    session,
    runTool,
  ),
): void {
  server.registerTool(
    "present_wireframe",
    {
      description:
        "Create a wireframe or revise one from a validated `.wireframe.json` file under `$UNC_AGENT_DIR`. Omit `base_ref` to create a new identity. To revise, pass the exact current `unc://<project>/wireframe/<number>-<revision>` ref; bare refs are refused. Writes always stay in this session's host project, including when the agent is working in a linked repository. The first agent-authored revision must supply complete app-derived appearance tokens and component styles. Returns `{ ref, title, path, preview_path }`, with JSON and a PNG of that exact committed revision. A timeout is ambiguous and the revision may finish later; retry the same invocation before starting a fresh one.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe("Absolute path to a `.wireframe.json` file under $UNC_AGENT_DIR"),
        base_ref: exactWireframeRef
          .optional()
          .describe("Exact current revision ref to revise; omit when creating a wireframe"),
        rationale: z
          .string()
          .min(1)
          .max(WIREFRAME_RATIONALE_MAX)
          .describe("Why this wireframe is being created or revised"),
      },
    },
    async (input: { path: string; base_ref?: string; rationale: string }, extra) =>
      runRuntimeIoMutationTool("present_wireframe", input, async (ioDb, authority) => {
        if (!isRuntimeConnected(authority.runtimeId)) {
          throw new McpToolError(
            await runtimeUnavailableMessage(
              ioDb,
              authority.runtimeId,
              `Runtime ${authority.runtimeId} is not connected for agent ${authority.agentId}`,
            ),
          );
        }
        if (!authority.worktreePath)
          throw new McpToolError(
            `Agent ${authority.agentId} has no worktree assigned (generation: ${authority.executionGeneration})`,
          );

        const commandId = mcpToolCommandId(session, "present_wireframe", extra.requestId);
        const deadline = Date.now() + PRESENT_WIREFRAME_TIMEOUT_MS;
        let revision = await findAgentWireframeCommandRevision(ioDb, {
          projectId: session.projectId,
          agentId: session.agentId,
          commandId,
        });
        if (revision) {
          await associateCallingTask(ioDb, session, revision);
        } else {
          const request = await reserveWireframePresentationRequest(ioDb, {
            id: ulid(),
            projectId: session.projectId,
            taskId: session.taskId,
            agentId: session.agentId,
            runtimeId: authority.runtimeId,
            executionGeneration: authority.executionGeneration,
            spawnIncarnationId: authority.spawnIncarnationId,
            commandId,
            path: input.path,
            baseRef: input.base_ref ?? null,
            rationale: input.rationale,
          }).catch((error: Error) => {
            if (error instanceof WireframeConflictError)
              throw new McpToolError(error.message, { cause: error });
            throw error;
          });
          const hint = registerWireframeHint(request.id);
          try {
            if (request.dispatch) {
              await sendRuntimeCommand(
                authority.runtimeId,
                presentWireframeCommand(String(session.agentId), input.path, request.id, {
                  executionGeneration: authority.executionGeneration,
                  spawnIncarnationId: authority.spawnIncarnationId,
                }),
              ).catch(async (error: Error) => {
                if (
                  !(error instanceof CommandAckLostError) &&
                  (error instanceof CommandNotDispatchedError ||
                    error instanceof SessionSupersededError)
                )
                  await releaseUndispatchedWireframePresentation(request.id);
                throw error;
              });
            }
            revision = await waitForWireframePresentation(ioDb, request, hint.settled, deadline);
          } catch (error) {
            if (error instanceof Error && error.message === "wireframe presentation timed out") {
              throw new McpToolError(
                "timed out waiting for the wireframe; it may still commit, so retry this same invocation before creating another revision",
              );
            }
            if (error instanceof Error && session.presentation !== "machine") {
              // Durable presentation requests retain validation text, so decode
              // the issue shape as well as an in-memory ZodError.
              let issues: { path: (string | number)[]; message: string }[] = [];
              if (error instanceof z.ZodError) {
                issues = error.issues.map((issue) => ({
                  path: issue.path.map(String),
                  message: issue.message,
                }));
              } else if (error.message.startsWith("[")) {
                try {
                  const parsed = z
                    .array(
                      z.object({
                        path: z.array(z.union([z.string(), z.number()])),
                        message: z.string(),
                      }),
                    )
                    .safeParse(JSON.parse(error.message));
                  if (parsed.success) issues = parsed.data;
                } catch {
                  /* A non-issue message retains its ordinary error rendering. */
                }
              }
              if (issues.length)
                throw new McpToolError(
                  `invalid wireframe\n${issues.map((issue) => `${issue.path.map(String).join(".") || "wireframe"}: ${issue.message}`).join("\n")}`,
                  { cause: error },
                );
            }
            if (
              error instanceof WireframeValidationError ||
              error instanceof WireframeConflictError ||
              error instanceof WireframeNotFoundError ||
              error instanceof z.ZodError
            )
              throw new McpToolError(error.message, { cause: error });
            throw error;
          } finally {
            hint.release();
          }
        }

        const paths = await materializeWireframeBundleToRuntime(ioDb, {
          readScope: {
            branch: "host",
            managerAuthority: hasManagerAuthority(session),
            userId: session.userId,
          },
          accountId: session.accountId,
          hostProjectId: session.projectId,
          targetProjectId: session.projectId,
          agentId: authority.agentId,
          taskId: authority.taskId,
          runtimeId: authority.runtimeId,
          executionGeneration: authority.executionGeneration,
          revision,
        });
        return { ref: revision.ref, title: revision.title, ...paths };
      }),
  );
}
