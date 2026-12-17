/**
 * Explicit opens of a historical branch or commit on its original repository.
 *
 * History never carries a usable branch URL: a stored, cached or rebuilt one
 * can point at a repository that has since been replaced at the same path, or
 * at today's default instead of the one the branch was pushed to. Each open
 * therefore asks the server for fresh proof on each explicit click
 * and uses the answer once.
 *
 * The click reserves a blank tab synchronously, while the browser still counts
 * it as a user gesture, detaches the tab's opener and captures its blank
 * document. The tab is navigated only if the reply is still current when it
 * arrives; otherwise it is closed, so no open leaves an orphaned blank tab
 * behind. A tab the user took elsewhere is no longer the open's: it is never
 * navigated or closed, and a new click may start a fresh open. Every open in this document is
 * owned by one registry, which page unload, sign-out, auth loss and observed
 * access or project changes cancel synchronously.
 *
 * Each click also has its own deadline. A reply that stalls in transit would
 * otherwise hold the blank tab and the row's busy state with no way to retry:
 * when the deadline passes the tab closes, the open reports a denial, and a
 * late reply is dropped. The next click sends a fresh request.
 */

/**
 * One budget for the forge proof and any local eligibility read after denial.
 */
export const HISTORICAL_BRANCH_OPEN_DEADLINE_MS = 30_000;

/** The task that owns the history plus the exact artifact or transcript event. */
export type HistoricalBranchItem =
  | { projectId: string; taskId: string; remoteId: string; artifactId: string; sha: string }
  | { taskId: string; artifactId: string }
  | { taskId: string; eventId: string };

export function historicalBranchItemKey(item: HistoricalBranchItem): string {
  if ("sha" in item)
    return JSON.stringify([item.projectId, item.taskId, item.remoteId, item.artifactId, item.sha]);
  return "artifactId" in item
    ? `${item.taskId}:artifact:${item.artifactId}`
    : `${item.taskId}:event:${item.eventId}`;
}

export function isWebUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/** The part of a reserved `Window` this module touches. */
export interface ReservedTab {
  opener: object | null;
  readonly closed: boolean;
  close(): void;
  readonly document: Document;
}

/**
 * Navigate the reserved tab from inside its own blank document: the request's
 * referrer then comes from that document and the link's `no-referrer` policy,
 * never from the app page. Assigning `location` from the app would send the
 * app's origin as `Referer`.
 */
export function navigateReservedTab(tab: ReservedTab, url: string): void {
  const doc = tab.document;
  const policy = doc.createElement("meta");
  policy.name = "referrer";
  policy.content = "no-referrer";
  doc.head.append(policy);
  const link = doc.createElement("a");
  link.href = url;
  link.rel = "noreferrer";
  link.referrerPolicy = "no-referrer";
  doc.body.append(link);
  link.click();
}

/**
 * - `navigated`: the reserved tab is on its way to the verified branch.
 * - `denied`: the server returned no link, failed, or missed the click's
 *   deadline; the tab is closed and any later reply is dropped.
 * - `ineligible`: the denied commit no longer has local evidence for Open.
 * - `blocked`: the browser refused the tab; nothing was sent.
 * - `stale`: cancelled or no longer current; the tab is closed, the reply ignored.
 * - `ignored`: the same item is already opening in a tab that is still open, or
 *   opens are closed for this session.
 */
export type HistoricalBranchOutcome =
  | "navigated"
  | "denied"
  | "ineligible"
  | "blocked"
  | "stale"
  | "ignored";

export interface HistoricalBranchOpenDeps {
  /** Must run synchronously inside the click so the browser allows the tab. */
  reserve: () => ReservedTab | null;
  /** One server call; never retried. */
  resolve: (item: HistoricalBranchItem, signal: AbortSignal) => Promise<string | null>;
  /** Read only: a late answer must not update shared drawer state. */
  recheckCommit?: (signal: AbortSignal) => Promise<boolean>;
  /** Reply-time check of the opener's committed identity (row, task, viewer). */
  isCurrent: () => boolean;
  navigate?: (tab: ReservedTab, url: string) => void;
}

export interface HistoricalBranchOpenHandle {
  readonly outcome: Promise<HistoricalBranchOutcome>;
  /** Close the tab and drop the reply. A no-op once the open has settled. */
  cancel: () => void;
  /**
   * Waiting on a reserved tab or rechecking a denial after closing it.
   * If the user closes the tab during proof, a fresh click can start.
   */
  isWaiting: () => boolean;
}

interface Flight {
  readonly key: string;
  readonly projectId: string;
  readonly tab: ReservedTab;
  /** The blank document the tab held once its opener was detached. */
  readonly document: Document;
  readonly controller: AbortController;
  refreshing: boolean;
}

const CANCELLED = Symbol("cancelled");
const EXPIRED = Symbol("expired");
const flights = new Set<Flight>();
/** Latched by sign-out and auth loss; the next authenticated mount reopens. */
let closed = false;
let pagehideInstalled = false;

// Only an authenticated user frame confirms subscription. OPEN alone includes
// the server's admission checks. Silent loss can go undetected until the
// channel watchdog fires, so also check readyState before using any reply.
let subscribedSocket: Pick<WebSocket, "readyState"> | null = null;

export function setHistoricalCommitSocket(socket: Pick<WebSocket, "readyState"> | null): void {
  subscribedSocket = socket;
  if (!socket) cancelAllHistoricalBranchOpens();
}

function closeTab(tab: ReservedTab): void {
  try {
    if (!tab.closed) tab.close();
  } catch {
    /* A tab the browser already tore down needs nothing more. */
  }
}

/**
 * Whether the tab is still open on the blank document reserved for it. A tab
 * navigated elsewhere, or one whose document can no longer be read, is not.
 */
function reservedBlank(flight: Flight): boolean {
  try {
    const { tab } = flight;
    return !tab.closed && tab.document === flight.document && tab.document.URL === "about:blank";
  } catch {
    return false;
  }
}

function discard(flight: Flight): void {
  if (!flights.delete(flight)) return;
  flight.controller.abort();
  if (reservedBlank(flight)) closeTab(flight.tab);
}

function installPagehide(): void {
  if (pagehideInstalled || typeof window === "undefined") return;
  pagehideInstalled = true;
  // Reload, close and full-page navigation skip React cleanup; pagehide does not.
  window.addEventListener("pagehide", cancelAllHistoricalBranchOpens);
}

const settled = (outcome: HistoricalBranchOutcome): HistoricalBranchOpenHandle => ({
  outcome: Promise.resolve(outcome),
  cancel: () => undefined,
  isWaiting: () => false,
});

export function startHistoricalBranchOpen(
  item: HistoricalBranchItem,
  projectId: string,
  deps: HistoricalBranchOpenDeps,
): HistoricalBranchOpenHandle {
  const key = historicalBranchItemKey(item);
  if (closed) return settled("ignored");
  const connected = () => !("sha" in item) || subscribedSocket?.readyState === WebSocket.OPEN;
  if (!connected()) return settled("stale");
  for (const flight of flights) {
    if (flight.key === key && (flight.refreshing || reservedBlank(flight)))
      return settled("ignored");
  }
  // A newer open supersedes any other in flight, including one whose tab the
  // user closed.
  cancelAllHistoricalBranchOpens();
  const tab = deps.reserve();
  if (!tab) return settled("blocked");
  let document: Document;
  try {
    tab.opener = null;
    document = tab.document;
  } catch {
    closeTab(tab);
    return settled("blocked");
  }
  const flight: Flight = {
    key,
    projectId,
    tab,
    document,
    controller: new AbortController(),
    refreshing: false,
  };
  flights.add(flight);
  installPagehide();

  const waiting = () => flights.has(flight) && (flight.refreshing || reservedBlank(flight));
  const current = () => !closed && connected() && waiting() && deps.isCurrent();
  const { signal } = flight.controller;
  // Cancellation settles the open at once, whether or not the call honours the signal.
  const cancelled = new Promise<typeof CANCELLED>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve(CANCELLED);
      },
      { once: true },
    );
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof EXPIRED>((resolve) => {
    deadline = setTimeout(() => {
      resolve(EXPIRED);
    }, HISTORICAL_BRANCH_OPEN_DEADLINE_MS);
  });
  const outcome = (async (): Promise<HistoricalBranchOutcome> => {
    try {
      const url = await Promise.race([
        deps.resolve(item, signal).catch(() => null),
        cancelled,
        expired,
      ]);
      if (url === CANCELLED || !current()) return "stale";
      if (url === EXPIRED) return "denied";
      if (url === null || !isWebUrl(url)) {
        if ("sha" in item && deps.recheckCommit) {
          // Release the tab now, but keep the same cancellation and deadline.
          flight.refreshing = true;
          closeTab(tab);
          const eligible = await Promise.race([deps.recheckCommit(signal), cancelled, expired]);
          if (eligible === CANCELLED || !current()) return "stale";
          if (eligible === false) return "ineligible";
        }
        return "denied";
      }
      flights.delete(flight);
      (deps.navigate ?? navigateReservedTab)(tab, url);
      return "navigated";
    } catch {
      return current() ? "denied" : "stale";
    } finally {
      clearTimeout(deadline);
      discard(flight);
    }
  })();
  return {
    outcome,
    cancel: () => {
      discard(flight);
    },
    isWaiting: waiting,
  };
}

export function cancelAllHistoricalBranchOpens(): void {
  for (const flight of [...flights]) discard(flight);
}

export function cancelHistoricalBranchOpensForProject(projectId: string): void {
  for (const flight of [...flights]) if (flight.projectId === projectId) discard(flight);
}

/** Sign-out and auth loss: cancel everything and refuse new opens until reopened. */
export function closeHistoricalBranchOpens(): void {
  closed = true;
  cancelAllHistoricalBranchOpens();
}

/** A confirmed authenticated session mounted: opens work again. */
export function reopenHistoricalBranchOpens(): void {
  closed = false;
}
