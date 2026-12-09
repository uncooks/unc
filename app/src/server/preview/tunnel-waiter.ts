import { createCompletionHints } from "@/server/runtime/completion-hints";

/** Readiness lives in the coordinator record; these instance-local hints only shorten a poll. */
export const createTunnelWaiter = createCompletionHints;
