import { z } from "zod";
import { mcpRequestChannelAttachment } from "@/server/engine/todo-create";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { RunPhasedMutationTool, ToolRegistrar } from "../register-tools";

const inputSchema = z.strictObject({
  user: z.string().min(1).describe("User handle (user_<name>)"),
  refs: z
    .array(z.string().min(1).max(4096))
    .min(1)
    .max(20)
    .describe("Project forge item refs (issue/123, pr/123, mr/123) or native URLs"),
  message: z.string().min(1).max(32768),
  replace: z.boolean().optional(),
});

export function registerRequestChannelAttachmentTool(
  server: ToolRegistrar,
  session: ResolvedMcpSession,
  runPhasedMutationTool: RunPhasedMutationTool,
) {
  server.registerTool(
    "request_channel_attachment",
    {
      description:
        "Ask a user to attach this project's forge issues and PRs/MRs to the task. The user can select which channels to attach. Attached channels can be read and posted to, but manual attachments don't route replies to the task. A new request merges into your open request to the same user unless replace is true.",
      inputSchema,
    },
    (input: z.infer<typeof inputSchema>) =>
      runPhasedMutationTool("request_channel_attachment", input, async (db, fence) => {
        const result = await mcpRequestChannelAttachment(db, session, input, fence);
        return { ...(result.id === undefined ? {} : { id: result.id }), note: result.note };
      }),
  );
}
