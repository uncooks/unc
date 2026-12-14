import { McpToolError } from "@/server/engine/mcp-tool-error";
import {
  commitSetupTaskEdit,
  SetupTaskMutationRejectedError,
} from "@/server/task-state/setup-owner-mutation";

/** Preserve authored setup refusals while unexpected failures reach the MCP boundary. */
export async function commitSetupTaskEditForMcp(...args: Parameters<typeof commitSetupTaskEdit>) {
  try {
    return await commitSetupTaskEdit(...args);
  } catch (error) {
    if (error instanceof SetupTaskMutationRejectedError) {
      throw new McpToolError(error.message, { cause: error });
    }
    throw error;
  }
}
