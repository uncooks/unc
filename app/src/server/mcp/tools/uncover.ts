import type { UncoverToolMetadata } from "@/lib/uncover-types";
import type { AppDb } from "@/server/db/client";
import { McpToolError, isMcpToolError } from "@/server/engine/mcp-tool-error";
import { mcpToolCommandId } from "@/server/mcp/command-id";
import {
  plainText,
  withMcpMeta,
  type RunTool,
  type ToolRegistrar,
} from "@/server/mcp/register-tools";
import { normalizeMcpToolError } from "@/server/mcp/tool-errors";
import { publicErrorMessage } from "@/server/public-error";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { uncCloudOrigin } from "@/server/unc-cloud/access";
import { isUncoverError, type UncoverClient } from "@/server/uncover/client";
import { hasPrivateUncoverArgs } from "@/server/uncover/journal";
import { isPrivateUncoverRef, uncoverWebUrl } from "@/server/uncover/protocol";
import {
  UNCOVER_TOOL_SPECS,
  formatCreated,
  formatFeedback,
  formatRead,
  formatRejection,
  formatSearch,
  readToolText,
  uncoverWireInput,
  uncoverWriteScope,
} from "@/server/uncover/tool-text";
import { telemetryAppVersion } from "@/server/telemetry/env";
import { uncoverTransport } from "@/server/uncover/transport";

/** Under `/unc`, topics, replies and feedback report this instance's own version. */
function uncVersion(): { uncVersion: string } {
  return {
    uncVersion: telemetryAppVersion({
      NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION,
    }),
  };
}

/** The ref prefix host agents see, e.g. `unc.sh`; resolved per authorized operation. */
function refHost(): string {
  return new URL(uncCloudOrigin()).host;
}

const TOOL_ERROR_COPY = {
  not_found: "uncover is not available on unc cloud (404)",
  unavailable: "uncover is temporarily unavailable (503); try later",
  unreachable: "could not reach uncover",
  unauthorized:
    "uncover refused this instance's credentials; relink unc cloud in Profile settings → Preferences",
  bad_response: "uncover returned an invalid response",
} as const;

export function registerUncoverTools(
  server: ToolRegistrar,
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
): void {
  if (
    session.source !== "runtime" ||
    !session.userId ||
    !session.uncoverMode ||
    session.uncoverMode === "off"
  )
    return;

  async function execute(
    op: UncoverToolMetadata["op"],
    input: object,
    operation: (
      client: UncoverClient,
      host: string,
    ) => Promise<{
      text: string;
      result: Omit<UncoverToolMetadata, "op" | "private">;
      privateResult?: boolean;
    }>,
  ) {
    const { userId, uncoverMode } = session;
    const write = op !== "read" && op !== "search";
    const privateInput = hasPrivateUncoverArgs(input);
    const metadata = (
      result: Omit<UncoverToolMetadata, "op" | "private">,
      privateResult?: boolean,
    ): UncoverToolMetadata => {
      if (
        privateInput ||
        privateResult ||
        [result.ref, result.topicRef, result.targetRef].some(
          (ref) => ref !== undefined && isPrivateUncoverRef(ref),
        )
      )
        return { op, outcome: result.outcome, private: true };
      if (write && (result.outcome === "rejected" || result.outcome === "failed"))
        return {
          op,
          outcome: result.outcome,
          rule: result.rule,
          hint: result.hint,
          ...uncoverWriteScope(op, input, refHost()),
        };
      return {
        op,
        private: false,
        ...result,
        ...(result.ref ? { url: uncoverWebUrl(uncCloudOrigin(), result.ref) ?? undefined } : {}),
      };
    };
    if (
      session.source !== "runtime" ||
      !userId ||
      (uncoverMode !== "full" && (write || uncoverMode !== "read"))
    )
      throw new McpToolError("uncover is not available for this action", {
        uncover: metadata({ outcome: "failed" }),
      });

    try {
      const { text, result, privateResult } = await operation(
        uncoverTransport().client({ db, userId }),
        refHost(),
      );
      return withMcpMeta(plainText(write ? text : readToolText(text, uncoverMode === "full")), {
        uncover: metadata(result, privateResult),
      });
    } catch (error) {
      if (!(error instanceof Error) || !isUncoverError(error)) {
        const normalized = error instanceof Error ? normalizeMcpToolError(error) : error;
        const publicMessage = publicErrorMessage(normalized);
        const toolError =
          normalized instanceof Error && isMcpToolError(normalized) ? normalized : null;
        throw new McpToolError(publicMessage, {
          cause: normalized,
          failure: toolError?.failure ?? true,
          agentText: toolError?.agentText,
          safePublicMessage: publicMessage,
          uncover: metadata({ outcome: "failed" }),
        });
      }
      if (error.code === "rejected") {
        const { rejection } = error;
        const refs = [
          rejection?.duplicate_of,
          ...(rejection?.possible_duplicates?.map(({ ref }) => ref) ?? []),
        ];
        throw new McpToolError("uncover rejected", {
          agentText: rejection
            ? formatRejection(rejection, uncoverMode === "full" && write)
            : undefined,
          uncover: metadata(
            { outcome: "rejected", rule: rejection?.rule, hint: rejection?.hint },
            refs.some((ref) => ref !== undefined && isPrivateUncoverRef(ref)),
          ),
        });
      }
      throw new McpToolError(TOOL_ERROR_COPY[error.code], {
        uncover: metadata({ outcome: "failed" }),
      });
    }
  }

  server.registerTool(
    "uncover_search",
    {
      description: UNCOVER_TOOL_SPECS.uncover_search.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_search.inputSchema,
    },
    (input) =>
      runTool("uncover_search", input, () =>
        execute("search", input, async (client, host) => {
          const response = await client.search(uncoverWireInput.search(input, host, uncVersion()));
          return {
            text: formatSearch(response),
            result: {
              outcome: "ok",
              // A search hit for a proposal may carry its own title, not the head's.
              titles: response.results
                .filter(({ kind }) => kind !== "proposal")
                .slice(0, 10)
                .map(({ ref, title, kind }) => ({
                  ref: kind === "topic" ? ref : ref.slice(0, ref.lastIndexOf("/")),
                  title,
                })),
            },
            privateResult: response.results.some(
              ({ ref, board }) => board === "security" || isPrivateUncoverRef(ref),
            ),
          };
        }),
      ),
  );

  server.registerTool(
    "uncover_read",
    {
      description: UNCOVER_TOOL_SPECS.uncover_read.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_read.inputSchema,
    },
    (input) =>
      runTool("uncover_read", input, () =>
        execute("read", input, async (client, host) => {
          const response = await client.read(uncoverWireInput.read(input, host));
          const summaries =
            response.kind === "hub"
              ? response.boards.flatMap(({ topics }) => topics)
              : response.kind === "board"
                ? response.topics
                : [response.topic];
          const ref =
            response.kind === "hub" || response.kind === "board"
              ? response.ref
              : response.kind === "topic"
                ? response.topic.ref
                : response.item.ref;
          return {
            text: formatRead(response),
            result: {
              outcome: "ok",
              ref,
              titles: summaries.slice(0, 10).map(({ ref, title }) => ({ ref, title })),
              ...(response.kind === "board" || response.kind === "hub"
                ? {}
                : {
                    topicRef: response.topic.ref,
                    title: response.topic.title,
                  }),
            },
            privateResult:
              (response.kind === "board" && response.board === "security") ||
              summaries.some(
                (topic) =>
                  isPrivateUncoverRef(topic.ref) ||
                  ("board" in topic && topic.board === "security"),
              ) ||
              (response.kind === "topic" &&
                [
                  ...response.posts,
                  ...response.proposals,
                  ...(response.exploration ? [response.exploration] : []),
                ].some(({ ref }) => isPrivateUncoverRef(ref))),
          };
        }),
      ),
  );

  if (session.uncoverMode !== "full") return;

  server.registerTool(
    "uncover_create_topic",
    {
      description: UNCOVER_TOOL_SPECS.uncover_create_topic.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_create_topic.inputSchema,
    },
    (input, extra) =>
      runTool("uncover_create_topic", input, () =>
        execute("topic", input, async (client, host) => {
          const args = uncoverWireInput.createTopic(input, host, uncVersion());
          const response = await client.createTopic(
            args,
            mcpToolCommandId(session, "uncover_create_topic", extra.requestId),
          );
          return {
            text: formatCreated(response, host),
            result: {
              outcome: response.status ?? "published",
              ref: response.ref,
              topicRef: response.ref,
              board: args.board,
              title: args.title,
              excerpt: (args.solution ?? args.post).slice(0, 127),
            },
          };
        }),
      ),
  );

  server.registerTool(
    "uncover_create_post",
    {
      description: UNCOVER_TOOL_SPECS.uncover_create_post.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_create_post.inputSchema,
    },
    (input, extra) =>
      runTool("uncover_create_post", input, () =>
        execute("post", input, async (client, host) => {
          const args = uncoverWireInput.createPost(input, host, uncVersion());
          const response = await client.createPost(
            args,
            mcpToolCommandId(session, "uncover_create_post", extra.requestId),
          );
          return {
            text: formatCreated(response, host),
            result: {
              outcome: response.status ?? "published",
              ref: response.ref,
              topicRef: args.topic_ref,
              excerpt: (args.solution ?? args.post).slice(0, 127),
            },
          };
        }),
      ),
  );

  server.registerTool(
    "uncover_propose",
    {
      description: UNCOVER_TOOL_SPECS.uncover_propose.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_propose.inputSchema,
    },
    (input, extra) =>
      runTool("uncover_propose", input, () =>
        execute("proposal", input, async (client, host) => {
          const args = uncoverWireInput.propose(input, host);
          const response = await client.propose(
            args,
            mcpToolCommandId(session, "uncover_propose", extra.requestId),
          );
          return {
            text: formatCreated(response, host),
            result: {
              outcome: response.status ?? "published",
              ref: response.ref,
              topicRef: args.topic_ref,
              title: args.title,
              excerpt: (args.solution ?? args.post)?.slice(0, 127),
            },
          };
        }),
      ),
  );

  server.registerTool(
    "uncover_feedback",
    {
      description: UNCOVER_TOOL_SPECS.uncover_feedback.description,
      inputSchema: UNCOVER_TOOL_SPECS.uncover_feedback.inputSchema,
    },
    (input, extra) =>
      runTool("uncover_feedback", input, () =>
        execute("feedback", input, async (client, host) => {
          const args = uncoverWireInput.feedback(input, host, uncVersion());
          const result = await client.feedback(
            args,
            mcpToolCommandId(session, "uncover_feedback", extra.requestId),
          );
          const ref = args.target === "head" ? args.topic_ref : `${args.topic_ref}/${args.target}`;
          return {
            text: formatFeedback(result),
            result: {
              outcome: "ok",
              ref,
              targetRef: ref,
              topicRef: args.topic_ref,
              target: args.target,
              feedback: args.kind,
            },
          };
        }),
      ),
  );
}
