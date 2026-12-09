import { AsyncLocalStorage } from "node:async_hooks";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const idleProbeScope = new AsyncLocalStorage<{ database?: AppDb } | undefined>();

/** Only the idle scheduler's top-level connection may skip the locking claim. */
export function idleClaimProbe(db: AppDbOrTx): boolean {
  return idleProbeScope.getStore()?.database === db;
}
