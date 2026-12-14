import type { AgentCommandEvidence, CommandOverlayEntry } from "@/lib/command-contract";
import {
  commandOverlay,
  type ChatCommandEvidence,
  type CommandOverlayStore,
  type SliceCommandEvidence,
} from "@/lib/command-overlay";

export type CommandEvidence = SliceCommandEvidence | ChatCommandEvidence | AgentCommandEvidence;
export interface CommandReconciliation {
  refetch(
    entry: CommandOverlayEntry,
    startedAt: number,
  ): Promise<CommandEvidence | CommandEvidence[] | undefined>;
  healEntity(entry: CommandOverlayEntry): Promise<void>;
}

export function observeCommandEvidence(
  store: CommandOverlayStore,
  evidence: CommandEvidence,
): void {
  if ("attemptId" in evidence) store.observeAttempt(evidence);
  else if ("viewVersion" in evidence) store.observeSlice(evidence);
  else store.observeChat(evidence);
}

/** Only mounted owners poll. Slice observations from frames also stop these timers. */
export function mountCommandReconciliation(
  ownerRef: string,
  reconciliation: CommandReconciliation,
  store = commandOverlay,
): () => void {
  const rounds = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const running = new Set<string>();
  let mounted = true;
  const schedule = () => {
    const entries = store
      .getSnapshot()
      .filter(
        (entry) =>
          entry.ownerRef === ownerRef && entry.state === "accepted" && entry.outcome !== null,
      );
    const ids = new Set(entries.map((entry) => entry.commandId));
    for (const [id, timer] of timers) {
      if (!ids.has(id)) {
        clearTimeout(timer);
        timers.delete(id);
        rounds.delete(id);
      }
    }
    for (const entry of entries) {
      if (timers.has(entry.commandId) || running.has(entry.commandId)) continue;
      const round = rounds.get(entry.commandId) ?? 0;
      const delay = round < 5 ? 1000 * 2 ** round : 30_000;
      timers.set(
        entry.commandId,
        setTimeout(() => {
          timers.delete(entry.commandId);
          running.add(entry.commandId);
          const startedAt = Date.now();
          void reconciliation
            .refetch(entry, startedAt)
            .catch(() => undefined)
            .then(async (evidence) => {
              if (!mounted || !store.get(entry.commandId)) return;
              if (evidence) {
                for (const item of Array.isArray(evidence) ? evidence : [evidence]) {
                  observeCommandEvidence(store, item);
                }
              }
              if (round === 0 && store.get(entry.commandId)) await reconciliation.healEntity(entry);
            })
            .catch(() => {
              /* Keep reconciling while evidence is unavailable. */
            })
            .finally(() => {
              running.delete(entry.commandId);
              rounds.set(entry.commandId, round + 1);
              if (mounted) schedule();
            });
        }, delay),
      );
    }
  };
  const unsubscribe = store.subscribe(schedule);
  schedule();
  return () => {
    mounted = false;
    unsubscribe();
    for (const timer of timers.values()) clearTimeout(timer);
  };
}
