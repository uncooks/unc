import { pruneOldTaskJournals } from "@/lib/client-db/db";

/**
 * The once-per-app-start journal and slice prune, run at idle by
 * `AppProviders`. Task warm-up waits on `whenStartupPruneSettled()` so it
 * never writes rows that the prune is about to evict.
 */
let settle: (() => void) | null = null;
const settled = new Promise<void>((resolve) => {
  settle = resolve;
});
let started = false;

export function runStartupPrune(): Promise<void> {
  if (!started) {
    started = true;
    void pruneOldTaskJournals()
      .catch(() => {
        /* best-effort */
      })
      .finally(() => settle?.());
  }
  return settled;
}

export function whenStartupPruneSettled(): Promise<void> {
  return settled;
}
