import type { RuntimeAdapterType } from "@/lib/adapter-types";

/**
 * Whether an adapter exposes an attachable PTY, and so an `Open terminal`
 * affordance. Session export is deliberately NOT part of this predicate: it is
 * produced server-side for every adapter, so it needs no per-adapter branch.
 */
export function agentSupportsTerminal(adapter: RuntimeAdapterType): boolean {
  return adapter === "claude";
}
