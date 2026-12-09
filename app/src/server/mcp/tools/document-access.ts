import * as z from "zod";
import { mcpRequestDocumentAccess } from "@/server/engine/todo-create";
import { formatDocumentAccessReply } from "@/server/engine/messages";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunMutationTool, ToolRegistrar } from "../register-tools";

const REQUEST_DOCUMENT_ACCESS_DESCRIPTION =
  "Ask a user to grant this task access to documents: edit access to a document, or any access to a directly linked project's document. The user sees the documents and your message and grants all, some or none of them; a granted document is attached to this task with edit access. While your previous access request to the same user is still open, a new call adds its documents and message to it. Pass replace: true to close that request and ask only for the new list instead.";

/** Whether this coordinator may request documents itself; a goal child asks its goalie. */
export function mayRequestDocumentAccess(session: ResolvedMcpSession): boolean {
  return (
    session.role === "coordinator" && (session.isGoalie || session.goalEscalationTaskId == null)
  );
}

export function registerRequestDocumentAccessTool(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runMutationTool: RunMutationTool,
): void {
  server.registerTool(
    "request_document_access",
    {
      description: REQUEST_DOCUMENT_ACCESS_DESCRIPTION,
      inputSchema: {
        user: z.string().min(1).describe("User handle (user_<name>)"),
        refs: z
          .array(z.string().min(1).max(512))
          .min(1)
          .max(20)
          .describe(
            "Document refs: unc://<project>/document/<n> (a revision ref names its document)",
          ),
        message: z
          .string()
          .min(1)
          .max(32768)
          .describe("Why you need these documents and what you will do with them (markdown)"),
        replace: z
          .boolean()
          .optional()
          .describe(
            "Optional: close your open access request to this user and ask only for these documents instead of adding to it",
          ),
      },
    },
    async (input: { user: string; refs: string[]; message: string; replace?: boolean }) =>
      runMutationTool("request_document_access", input, async (db) => {
        const result = await mcpRequestDocumentAccess(db, session, input);
        return {
          id: result.id,
          note: formatDocumentAccessReply({ id: result.id, outcome: result.outcome }),
        };
      }),
  );
}
