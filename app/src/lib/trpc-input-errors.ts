import { TRPCClientError } from "@trpc/client";
import type { AppRouter } from "@/server/trpc/router";

/**
 * Input path → message for a tRPC BAD_REQUEST that refuses specific inputs
 * (`data.inputErrors`), e.g. `name`, `repoUrl`, `draft.slug`. Empty for any
 * other failure, which keeps its form-level placement.
 */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- reads caught values.
export function inputErrors(error: unknown): Partial<Record<string, string>> {
  if (!(error instanceof TRPCClientError)) return {};
  const { data } = error as TRPCClientError<AppRouter>;
  return data?.inputErrors ?? {};
}
