import * as z from "zod";
import { mcpAskUser } from "@/server/engine/todo-create";
import { formatAskUserReply } from "@/server/engine/messages";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunMutationTool, ToolRegistrar } from "../register-tools";
import { mayRequestDocumentAccess } from "./document-access";

const DOCUMENT_ACCESS_POINTER = " To ask for access to documents, use request_document_access.";

const ASK_USER_DESCRIPTION =
  "Ask the user one or more questions not already represented by a pending validation finding. For those finding decisions, direct the user to the finding decision panel and wait for the recorded decision notification. Unrelated questions remain allowed while findings are pending. While your previous question to the same user is still open, a new call adds its questions to that todo so the user answers them together. Pass replace: true to close that open question and ask only the new list instead.";

/**
 * A goalie owns child findings escalated to it. One beyond the approved goal
 * goes to the user through this tool, and the goalie records the answer with
 * `finding_decision`.
 */
const GOALIE_ASK_USER_DESCRIPTION =
  "Ask the user one or more questions. A child finding escalated to you whose decision goes beyond the approved goal belongs here: link the finding, list its options and your recommendation, then record the user's answer with finding_decision. Ask about your own goal's pending validation findings through the finding decision panel instead. Unrelated questions remain allowed while findings are pending. While your previous question to the same user is still open, a new call adds its questions to that todo so the user answers them together. Pass replace: true to close that open question and ask only the new list instead.";

/**
 * `ask_user` for the agents that own a conversation with the user: the
 * coordinator, and the runtime manager. Asking through a non-blocking MCP tool
 * (rather than Claude's native `AskUserQuestion` dialog) lets the turn reach
 * the provider transcript before the user is asked, so the prose leading up to
 * the question is in the chat in full.
 */
export function registerAskUserTool(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  server.registerTool(
    "ask_user",
    {
      description:
        (session.isGoalie ? GOALIE_ASK_USER_DESCRIPTION : ASK_USER_DESCRIPTION) +
        (mayRequestDocumentAccess(session) ? DOCUMENT_ACCESS_POINTER : ""),
      inputSchema: {
        user: z.string().min(1).describe("User handle (user_<name>)"),
        questions: z
          .array(
            // Strict like every tool input: closing the outer object does not
            // reach a nested one, and `options` for `choices` would otherwise
            // drop the buttons and ship a free-text question instead.
            z.strictObject({
              content: z.string().min(1).max(32768).describe("Question text (markdown)"),
              choices: z
                .array(z.string().min(1).max(512))
                .max(20)
                .optional()
                .describe("Selectable options — rendered as buttons, do not add free-text option"),
            }),
          )
          .min(1)
          .max(20)
          .describe("Your questions"),
        parent_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional: id of dependent todo for cascade context"),
        replace: z
          .boolean()
          .optional()
          .describe(
            "Optional: close your open question to this user and ask only these questions instead of adding to it",
          ),
      },
    },
    async (input: {
      user: string;
      questions: { content: string; choices?: string[] }[];
      parent_id?: number;
      replace?: boolean;
    }) =>
      runMutationTool("ask_user", input, async (db) => {
        const result = await mcpAskUser(db, session, input);
        return {
          id: result.id,
          note: formatAskUserReply({
            id: result.id,
            outcome: result.outcome,
          }),
        };
      }),
  );
}
