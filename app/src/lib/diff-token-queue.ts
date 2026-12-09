import type { HunkData, HunkTokens } from "react-diff-view";

import type { DiffTokenWork } from "@/lib/diff-tokenize";

/**
 * Off-main-thread tokenization: what goes to the worker, in what order, and
 * which answer is allowed to reach the screen. Pure — the worker is injected —
 * so the scheduling rules are testable without a browser.
 */

/** Past any of these, tokenizing goes to the worker. */
export const SYNC_TOKENIZE_LINES = 300;
export const SYNC_TOKENIZE_CHARS = 8_000;
/** Token rows, both sides together: ~1.3 µs each, so ~25 ms at the limit. */
export const SYNC_TOKENIZE_ROWS = 20_000;

/**
 * Whether these hunks are cheap enough to tokenize inside render.
 *
 * Small diffs stay synchronous so they paint highlighted on the first frame
 * instead of flashing plain text. Characters count as much as lines: a
 * minified bundle is two changed lines and hundreds of KB. Rows count too: a
 * small edit near the end of a long file still builds a row for every line
 * above it. An `oldSource`
 * means highlighting the whole file on both sides, so it always goes to the
 * worker.
 */
export function tokenizeSynchronously(work: DiffTokenWork, oldSource: string | null): boolean {
  return (
    oldSource === null &&
    work.changedLines <= SYNC_TOKENIZE_LINES &&
    work.textChars <= SYNC_TOKENIZE_CHARS &&
    work.rows <= SYNC_TOKENIZE_ROWS
  );
}

export interface TokenizeRequest {
  hunks: HunkData[];
  path: string;
  oldSource: string | null;
}

/** Tokens together with the exact input they were computed from. */
export interface TokenizedInput extends TokenizeRequest {
  tokens: HunkTokens | null;
}

/**
 * The tokens for `input`, or null when the ones held were computed from
 * anything else.
 *
 * Tokens are indexed by line number, so tokens of another hunk list paint the
 * wrong text onto the right line numbers: an expansion, a refetched body, a
 * different file. Identity, not equality: `DiffPane` memoizes hunks by patch
 * text, so an unchanged body keeps its identity and its tokens.
 */
export function tokensForInput(
  held: TokenizedInput | null,
  input: TokenizeRequest,
): HunkTokens | null {
  if (!held) return null;
  if (held.hunks !== input.hunks || held.path !== input.path) return null;
  if (held.oldSource !== input.oldSource) return null;
  return held.tokens;
}

export interface WorkerRequest {
  id: number;
  request: TokenizeRequest;
}

export interface WorkerReply {
  id: number;
  tokens: HunkTokens | null;
}

/** The slice of `Worker` the queue uses. */
export interface TokenWorkerLike {
  postMessage(message: WorkerRequest): void;
  onmessage: ((event: MessageEvent<WorkerReply>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

interface Job {
  id: number;
  request: TokenizeRequest;
  onResult: (tokens: HunkTokens | null) => void;
  cancelled: boolean;
}

/**
 * One job in the worker at a time, oldest first.
 *
 * A worker cannot drop a message it has already been handed, so jobs are held
 * here until the previous one answers. That is what lets a reviewer clicking
 * through ten big files cost one tokenization, not ten: every job withdrawn
 * while it waits (its file deselected, its pane unmounted) is never sent.
 */
export class DiffTokenQueue {
  private readonly waiting: Job[] = [];
  private inFlight: Job | null = null;
  private nextId = 1;

  constructor(private readonly worker: TokenWorkerLike) {
    worker.onmessage = (event) => {
      this.settle(event.data.id, event.data.tokens);
    };
    // A worker that threw (or never loaded) answers the job in hand with no
    // tokens. The text still renders, unhighlighted, and the next job goes.
    worker.onerror = () => {
      if (this.inFlight) this.settle(this.inFlight.id, null);
    };
  }

  /** Queue a tokenization. Returns the cancel function. */
  enqueue(request: TokenizeRequest, onResult: (tokens: HunkTokens | null) => void): () => void {
    const job: Job = { id: this.nextId++, request, onResult, cancelled: false };
    this.waiting.push(job);
    this.pump();
    return () => {
      job.cancelled = true;
      const at = this.waiting.indexOf(job);
      if (at >= 0) this.waiting.splice(at, 1);
    };
  }

  private settle(id: number, tokens: HunkTokens | null) {
    const job = this.inFlight;
    // A reply for anything but the job in hand is a straggler: drop it.
    if (job?.id !== id) return;
    this.inFlight = null;
    if (!job.cancelled) job.onResult(tokens);
    this.pump();
  }

  private pump() {
    if (this.inFlight) return;
    const job = this.waiting.shift();
    if (!job) return;
    this.inFlight = job;
    this.worker.postMessage({ id: job.id, request: job.request });
  }
}
