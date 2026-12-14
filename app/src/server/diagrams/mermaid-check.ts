import path from "node:path";
import { Worker } from "node:worker_threads";
import { mermaidFences } from "@/lib/markdown-render";
import type { ParseRequest, WorkerMessage } from "./mermaid-parse-worker.mts";

/**
 * Server-side mermaid validation for markdown writes: every ` ```mermaid `
 * fence the renderer would draw is parsed by mermaid itself, in a worker
 * thread (`mermaid-parse-worker.mts`), so a write can be refused with the
 * parser's message instead of storing a diagram that only fails on screen.
 *
 * Markdown without a mermaid fence never reaches the worker. The worker starts
 * on first use, is reused, parses one batch at a time, and never keeps the
 * process alive.
 */

/**
 * Budget for one batch of diagrams, counted from its post to a ready worker.
 * Starting the worker imports mermaid, which a loaded host can take far longer
 * to do, so that has its own budget below and never eats into this one.
 */
export const MERMAID_PARSE_TIMEOUT_MS = 10_000;

/** Budget for a new worker to import mermaid and report ready. */
export const MERMAID_WORKER_START_TIMEOUT_MS = 60_000;

/**
 * Budget for a batch to wait behind other batches. It ends when the batch
 * reaches the head of the queue, before its worker starts.
 */
export const MERMAID_QUEUE_WAIT_TIMEOUT_MS = 30_000;

/**
 * The source file, run by Node at runtime. Without `turbopackIgnore` the
 * production build resolves this path statically and starts a bundled copy of
 * the worker instead, with DOMPurify inlined where the `dompurify` resolve
 * hook cannot replace it. `scripts/check-server-workers.mjs` fails the build
 * when that happens.
 */
const WORKER_PATH = path.join(
  /* turbopackIgnore: true */ process.cwd(),
  "src/server/diagrams/mermaid-parse-worker.mts",
);

export interface DiagramError {
  /** 1-based position among the field's mermaid diagrams. */
  index: number;
  /** 1-based markdown line of the opening fence. */
  line: number;
  message: string;
}

/**
 * The check itself could not run: timeout, a busy parser or a failed worker.
 * The message completes "mermaid diagrams could not be checked".
 */
class DiagramCheckUnavailableError extends Error {
  override name = "DiagramCheckUnavailableError";
}

interface InFlightParse {
  id: number;
  resolve: (errors: (string | null)[]) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface QueuedParse {
  sources: string[];
  resolve: (errors: (string | null)[]) => void;
  reject: (error: Error) => void;
  waitTimer: NodeJS.Timeout;
}

interface ParserWorker {
  thread: Worker;
  /** Settles once the thread has imported mermaid, or fails with it. */
  ready: Promise<void>;
  failStart: (error: Error) => void;
}

/**
 * One worker parses one batch at a time; the rest wait in `queue`. A parse
 * timeout or a worker failure mid-parse retires the worker and fails only the
 * batch it was parsing, so one slow diagram never fails unrelated saves. A
 * worker that cannot start fails every waiting batch: none could be served.
 */
let worker: ParserWorker | null = null;
let nextRequestId = 0;
let inFlight: InFlightParse | null = null;
const queue: QueuedParse[] = [];
let pumping = false;

function retire(target: ParserWorker, error: Error): void {
  if (worker !== target) return;
  worker = null;
  target.failStart(error);
  if (inFlight) {
    clearTimeout(inFlight.timer);
    inFlight.reject(error);
    inFlight = null;
  }
  void target.thread.terminate();
}

function parseWorker(): ParserWorker {
  if (worker) return worker;
  const thread = new Worker(WORKER_PATH);
  let markReady!: () => void;
  let failStart!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failStart = reject;
  });
  const started: ParserWorker = { thread, ready, failStart };
  const startTimer = setTimeout(() => {
    retire(
      started,
      new DiagramCheckUnavailableError(
        `: parser did not start within ${String(MERMAID_WORKER_START_TIMEOUT_MS / 1000)}s`,
      ),
    );
  }, MERMAID_WORKER_START_TIMEOUT_MS);
  // Callers awaiting `ready` see a start failure; this chain only clears the timer.
  void ready
    .finally(() => {
      clearTimeout(startTimer);
    })
    .catch(() => undefined);
  thread.on("message", (message: WorkerMessage) => {
    if ("ready" in message) {
      markReady();
      return;
    }
    const request = inFlight;
    if (request?.id !== message.id) return;
    inFlight = null;
    clearTimeout(request.timer);
    request.resolve(message.errors);
  });
  thread.on("error", (error: Error) => {
    retire(started, new DiagramCheckUnavailableError(`: ${error.message}`));
  });
  thread.on("exit", (code) => {
    retire(started, new DiagramCheckUnavailableError(`: parser exited with code ${String(code)}`));
  });
  // After the listeners: attaching `message` refs the port again.
  thread.unref();
  worker = started;
  return started;
}

function postParse(target: ParserWorker, sources: string[]): Promise<(string | null)[]> {
  const id = ++nextRequestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new DiagramCheckUnavailableError(
        ` within ${String(MERMAID_PARSE_TIMEOUT_MS / 1000)}s`,
      );
      if (worker === target) retire(target, error);
      else if (inFlight?.id === id) {
        inFlight = null;
        reject(error);
      }
    }, MERMAID_PARSE_TIMEOUT_MS);
    inFlight = { id, resolve, reject, timer };
    const request: ParseRequest = { id, sources };
    target.thread.postMessage(request);
  });
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (let head = queue.shift(); head; head = queue.shift()) {
      // Promotion to the head ends the queue wait; start and parse have their own budgets.
      clearTimeout(head.waitTimer);
      let target: ParserWorker;
      try {
        // A thread that cannot be created throws here; one that cannot load mermaid rejects `ready`.
        target = parseWorker();
        await target.ready;
      } catch (error) {
        const failure =
          error instanceof DiagramCheckUnavailableError
            ? error
            : new DiagramCheckUnavailableError(
                `: ${error instanceof Error ? error.message : String(error)}`,
              );
        head.reject(failure);
        for (const waiting of queue.splice(0)) {
          clearTimeout(waiting.waitTimer);
          waiting.reject(failure);
        }
        return;
      }
      if (worker !== target) {
        // Retired between ready and post: the head starts the next worker.
        queue.unshift(head);
        continue;
      }
      try {
        head.resolve(await postParse(target, head.sources));
      } catch (error) {
        head.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
  } finally {
    pumping = false;
  }
}

function parseSources(sources: string[]): Promise<(string | null)[]> {
  return new Promise((resolve, reject) => {
    const waiting: QueuedParse = {
      sources,
      resolve,
      reject,
      waitTimer: setTimeout(() => {
        const index = queue.indexOf(waiting);
        if (index === -1) return;
        queue.splice(index, 1);
        reject(
          new DiagramCheckUnavailableError(
            `: parser busy for ${String(MERMAID_QUEUE_WAIT_TIMEOUT_MS / 1000)}s`,
          ),
        );
      }, MERMAID_QUEUE_WAIT_TIMEOUT_MS),
    };
    queue.push(waiting);
    void pump();
  });
}

/** Every mermaid diagram in `markdown` that mermaid refuses to parse. */
export async function findDiagramErrors(markdown: string): Promise<DiagramError[]> {
  const fences = mermaidFences(markdown);
  if (fences.length === 0) return [];
  const errors = await parseSources(fences.map((fence) => fence.source));
  return fences.flatMap((fence, i) => {
    const message = errors[i];
    return message == null ? [] : [{ index: i + 1, line: fence.line, message }];
  });
}

/** The refusal for one field, every failing diagram listed. */
export function diagramErrorMessage(field: string, errors: readonly DiagramError[]): string {
  const items = errors.map(
    (error) =>
      `- diagram ${String(error.index)} (line ${String(error.line)}): ${error.message.trim().replace(/\n/g, "\n  ")}`,
  );
  return [`\`${field}\` has mermaid diagrams that do not parse:`, ...items].join("\n");
}

export interface MarkdownField {
  field: string;
  markdown: string | null | undefined;
}

/**
 * Throw `toError(message)` when any field holds a mermaid diagram that does
 * not parse, or when the diagrams could not be checked. Every failing field is
 * named in the one message.
 */
export async function assertMarkdownDiagrams(
  fields: readonly MarkdownField[],
  toError: (message: string) => Error,
): Promise<void> {
  const messages: string[] = [];
  for (const { field, markdown } of fields) {
    if (!markdown) continue;
    try {
      const errors = await findDiagramErrors(markdown);
      if (errors.length > 0) messages.push(diagramErrorMessage(field, errors));
    } catch (error) {
      if (!(error instanceof DiagramCheckUnavailableError)) throw error;
      messages.push(`\`${field}\`: mermaid diagrams could not be checked${error.message}`);
    }
  }
  if (messages.length > 0) throw toError(messages.join("\n\n"));
}
