import type { CommandOverlayEntry } from "@/lib/command-contract";
import { formatTaskRef } from "@/lib/unc-ref";

/**
 * The chat message a fold-in posts to the parent task as the user. The server
 * closes the follow-up in the same commit (`server/engine/fold-in.ts`), so by
 * the time the coordinator reads this, the follow-up is archived.
 */
export function foldInMessage(projectSlug: string, taskNumber: number, label: string): string {
  return `Fold ${formatTaskRef(projectSlug, taskNumber)} ("${label}") into your current work. I archived it, so it will not run separately.`;
}

/**
 * Follow-ups whose fold-in command is still the browser's: queued (offline
 * included), sending, or accepted and not yet settled. Their rows hide until
 * the follow-up's close lands. A refused fold-in wrote nothing, so its row
 * shows again.
 */
export function pendingFoldInIds(entries: readonly CommandOverlayEntry[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "sendCoordinatorInput" || entry.state === "refused") continue;
    const id = entry.payload.foldInTaskId;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}
