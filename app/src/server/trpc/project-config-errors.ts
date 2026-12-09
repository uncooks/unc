import { TRPCError } from "@trpc/server";

import { isProjectConfigError } from "@/server/engine/project-config-error";

const TRPC_CODES = {
  not_found: "NOT_FOUND",
  conflict: "CONFLICT",
  invalid: "BAD_REQUEST",
  precondition: "PRECONDITION_FAILED",
} as const;

/** A project-configuration refusal as its `TRPCError`; any other error unchanged. */
export function projectConfigTrpcError<E>(error: E): E | TRPCError {
  return error instanceof Error && isProjectConfigError(error)
    ? new TRPCError({ code: TRPC_CODES[error.code], message: error.message })
    : error;
}

/** Runs a project-configuration helper, translating its refusals to `TRPCError`. */
export async function withProjectConfigErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw projectConfigTrpcError(error);
  }
}
