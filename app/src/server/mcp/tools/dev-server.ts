import { serverEnv } from "@/env/server";
import { runtimeArtifactUploadUrl } from "@/server/engine/artifact-upload";
import { presentFileResultSchema } from "@/server/runtime/protocol";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { ulid } from "ulid";
import * as z from "zod";
import { formatArtifactRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { McpToolError } from "@/server/engine/delivery";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  sendRuntimeCommand,
  runDevServerCommand,
  stopDevServerCommand,
  presentFileCommand,
} from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import {
  waitForDevServer,
  reserveDevServerRequest,
  registerDevServerHint,
  DEV_SERVER_START_TIMEOUT_MS,
} from "@/server/runtime/dev-server-waiter";
import { registerArtifactHint } from "@/server/runtime/artifact-waiter";
import {
  PRESENT_FILE_TIMEOUT_MS,
  presentFileTimeoutMs,
  waitForPresentedArtifact,
} from "@/server/engine/presented-artifact-wait";
import {
  withMcpMeta,
  type RunRuntimeIoMutationTool,
  type RunTool,
  type ToolRegistrar,
  unfencedRuntimeIoMutationRunner,
} from "../register-tools";

interface DevServerToolDeps {
  sendCommand?: typeof sendRuntimeCommand;
  runtimeConnected?: typeof isRuntimeConnected;
  afterRuntimeIo?: (
    toolName: "run_dev_server" | "stop_dev_server" | "present_file",
  ) => Promise<void>;
}

export function registerDevServerTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
  runRuntimeIoMutationTool: RunRuntimeIoMutationTool = unfencedRuntimeIoMutationRunner(
    db,
    session,
    runTool,
  ),
  deps: DevServerToolDeps = {},
): void {
  const sendCommand = deps.sendCommand ?? sendRuntimeCommand;
  const runtimeConnected = deps.runtimeConnected ?? isRuntimeConnected;
  server.registerTool(
    "run_dev_server",
    {
      description:
        "Start a dev server in the agent's worktree and return its URL once it is ready. " +
        "Blocks until the server reports a listening URL. Fails if it is not listening within 30 seconds. " +
        "Only one dev server can run per agent at a time; starting another replaces the running one.",
      inputSchema: {
        command: z
          .string()
          .min(1)
          .max(65_535)
          .describe("Shell command to start the dev server (e.g. 'npm run dev')"),
        cwd: z
          .string()
          .min(1)
          .max(4096)
          .describe("Working directory for the command (absolute path in the agent worktree)"),
        title: z
          .string()
          .max(256)
          .optional()
          .describe("Human-readable label for this dev server (optional)"),
      },
    },
    async (input) =>
      runRuntimeIoMutationTool(
        "run_dev_server",
        input,
        async (ioDb, authority, setPhase2Expectation) => {
          if (!runtimeConnected(authority.runtimeId)) {
            throw new McpToolError(
              await runtimeUnavailableMessage(
                ioDb,
                authority.runtimeId,
                `Runtime ${authority.runtimeId} is not connected for agent ${authority.agentId}`,
              ),
            );
          }
          if (!authority.worktreePath) {
            throw new McpToolError(
              `Agent ${authority.agentId} has no worktree assigned (generation: ${authority.executionGeneration})`,
            );
          }

          const devServerId = ulid();
          setPhase2Expectation({ startedDevServerId: devServerId });

          const deadline = Date.now() + DEV_SERVER_START_TIMEOUT_MS;
          const owner = {
            id: devServerId,
            taskId: authority.taskId,
            agentId: authority.agentId,
            runtimeId: authority.runtimeId,
            executionGeneration: authority.executionGeneration,
            spawnIncarnationId: authority.spawnIncarnationId,
          };
          await reserveDevServerRequest(owner);
          const hint = registerDevServerHint(devServerId);
          let url: string;
          try {
            await sendCommand(
              authority.runtimeId,
              runDevServerCommand(String(session.agentId), devServerId, input.command, input.cwd, {
                executionGeneration: authority.executionGeneration,
                spawnIncarnationId: authority.spawnIncarnationId,
              }),
            );
            url = await waitForDevServer(ioDb, owner, hint.settled, deadline);
          } finally {
            hint.release();
          }

          await deps.afterRuntimeIo?.("run_dev_server");
          return { url, devServerId };
        },
      ),
  );

  server.registerTool(
    "stop_dev_server",
    {
      description: "Stop the dev server currently running for this agent.",
      inputSchema: {},
    },
    async (input) =>
      runRuntimeIoMutationTool("stop_dev_server", input, async (ioDb, authority) => {
        if (!runtimeConnected(authority.runtimeId)) {
          throw new McpToolError(
            await runtimeUnavailableMessage(
              ioDb,
              authority.runtimeId,
              `Runtime ${authority.runtimeId} is not connected for agent ${authority.agentId}`,
            ),
          );
        }
        if (!authority.devServerUrl) {
          throw new McpToolError(
            `Agent ${authority.agentId} has no running dev-server URL (server id: ${authority.devServerId ?? "none"})`,
          );
        }
        if (!authority.devServerId) {
          throw new McpToolError(
            `Agent ${authority.agentId} has no dev-server identity (server id: none)`,
          );
        }

        await sendCommand(
          authority.runtimeId,
          stopDevServerCommand(String(session.agentId), {
            devServerId: authority.devServerId,
            executionGeneration: authority.executionGeneration,
            spawnIncarnationId: authority.spawnIncarnationId,
          }),
        );
        await deps.afterRuntimeIo?.("stop_dev_server");
        return { stopped: true };
      }),
  );

  server.registerTool(
    "present_file",
    {
      description:
        "Present a file under $UNC_AGENT_DIR as an artifact in the task transcript. " +
        "Works for screenshots, PDFs, generated JSON, etc. A self-contained `.html` file (inline CSS/JS, NO external " +
        "network) is rendered as an interactive sandboxed snippet; a `.diff` or `.patch` file is rendered as a diff, " +
        "file by file, with syntax highlighting; `.md` renders as Markdown; any other UTF-8 text file (logs, JSON, CSV, " +
        "source code) renders as a code block; PDF, video and audio play in the browser. The user cannot see your filesystem, so use this " +
        "to show them anything. Returns `{ id, url }` where `url` is `unc://<project>/artifact/<id>`; embed it as `[title](<url>)` " +
        "in a plan or chat message to reference the artifact — it appears as a chip that expands in a dialog " +
        "(html sandboxed, images in a lightbox, patches as rendered diffs, text as code, binary files download). " +
        "Each call creates a new artifact.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .max(4096)
          .describe("Absolute path to the file under $UNC_AGENT_DIR"),
        title: z.string().min(1).max(65_535).describe("Human-readable title for the artifact"),
      },
    },
    async (input) =>
      runRuntimeIoMutationTool("present_file", input, async (ioDb, authority) => {
        if (!runtimeConnected(authority.runtimeId)) {
          throw new McpToolError(
            await runtimeUnavailableMessage(
              ioDb,
              authority.runtimeId,
              `Runtime ${authority.runtimeId} is not connected for agent ${authority.agentId}`,
            ),
          );
        }
        if (!authority.worktreePath) {
          throw new McpToolError(
            `Agent ${authority.agentId} has no worktree assigned (generation: ${authority.executionGeneration})`,
          );
        }

        const presentId = ulid();
        // One budget from before dispatch: a slow ACK spends it, never extends it.
        const maxBytes = serverEnv().UNC_MAX_AGENT_FILE_BYTES;
        const uploadUrl = await runtimeArtifactUploadUrl(presentId, {
          agentId: session.agentId,
          taskId: authority.taskId,
          title: input.title,
          executionGeneration: authority.executionGeneration,
          spawnIncarnationId: authority.spawnIncarnationId,
          maxBytes,
        });
        const dispatchedAt = Date.now();

        // Register the hint BEFORE sending the command so a local AgentArtifact
        // signal can never resolve it before registration.
        const hint = registerArtifactHint(presentId, PRESENT_FILE_TIMEOUT_MS);
        // Releasing the hint rejects it; the durable wait swallows that, and this
        // no-op catch covers the send-failure path where nothing awaits it.
        hint.settled.catch(() => undefined);

        let payload;
        try {
          const ack = await sendCommand(
            authority.runtimeId,
            presentFileCommand(String(session.agentId), input.path, input.title, presentId, {
              uploadUrl,
              maxBytes,
              executionGeneration: authority.executionGeneration,
              spawnIncarnationId: authority.spawnIncarnationId,
            }),
          );
          const result = presentFileResultSchema.safeParse(ack.result);
          if (!result.success)
            throw new McpToolError("runtime returned a malformed PresentFile result");
          if (result.data.sizeBytes > maxBytes)
            throw new McpToolError(
              `Artifact size ${result.data.sizeBytes} bytes exceeds the configured cap of ${maxBytes} bytes`,
            );
          const deadline = dispatchedAt + presentFileTimeoutMs(result.data.sizeBytes);
          hint.setDeadline(deadline);
          payload = await waitForPresentedArtifact(
            ioDb,
            { presentId, taskId: authority.taskId, agentId: session.agentId },
            hint.settled,
            deadline,
          );
        } finally {
          hint.release();
        }
        if (!payload) {
          throw new McpToolError(
            `Artifact ${presentId} has no committed payload before the presentation deadline; it may still appear in the transcript shortly`,
          );
        }
        await deps.afterRuntimeIo?.("present_file");
        const url = formatArtifactRef(session.projectSlug, payload.seq);
        return withMcpMeta({ id: payload.seq, url }, { rowTarget: { ref: url } });
      }),
  );
}
