/**
 * Refusal raised by the project-configuration helpers (prompt rules, task
 * labels, document kinds, model policy). Transport-neutral: tRPC maps `code` to a
 * `TRPCError` code, MCP to an `McpToolError`. The explicit `name` keeps the
 * error recognisable across Next server bundles (see `isProjectConfigError`).
 */
export type ProjectConfigErrorCode = "not_found" | "conflict" | "invalid" | "precondition";

export class ProjectConfigError extends Error {
  override readonly name = "ProjectConfigError";
  constructor(
    readonly code: ProjectConfigErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function isProjectConfigError(error: Error): error is ProjectConfigError {
  return error instanceof ProjectConfigError || error.name === "ProjectConfigError";
}
