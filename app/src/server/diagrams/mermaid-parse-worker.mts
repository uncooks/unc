/**
 * Worker thread behind `mermaid-check.ts`: parses mermaid sources with the
 * same mermaid package the browser draws them with.
 *
 * Node runs this file directly (type stripping), so it holds erasable
 * TypeScript only and imports nothing through the `@/` alias.
 *
 * Mermaid sanitizes labels through the DOMPurify singleton, which has no
 * `window` in Node and so exposes neither `addHook` nor `sanitize`; most
 * diagram types then throw before parsing. Parsing needs no sanitized output,
 * so this thread resolves `dompurify` to an inert stand-in. Module hooks are
 * per-thread: the server process never sees the stand-in.
 */
import { registerHooks } from "node:module";
import { parentPort } from "node:worker_threads";

export interface ParseRequest {
  id: number;
  sources: string[];
}

export interface ParseReply {
  id: number;
  /** Per source: mermaid's message, or null when it parsed. */
  errors: (string | null)[];
}

/** Posted once mermaid is imported; parse budgets start from here. */
export interface ReadyMessage {
  ready: true;
}

export type WorkerMessage = ParseReply | ReadyMessage;

const PURIFY_STUB = `data:text/javascript,${encodeURIComponent(
  [
    "const noop = () => {};",
    "export default {",
    "  isSupported: true,",
    "  addHook: noop, removeHook: noop, removeHooks: noop, removeAllHooks: noop,",
    "  setConfig: noop, clearConfig: noop,",
    "  sanitize: (value) => String(value),",
    "};",
  ].join("\n"),
)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "dompurify") return { url: PURIFY_STUB, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// oxlint-disable-next-line unc/no-runtime-dynamic-import -- Install the worker's DOMPurify hook before evaluating Mermaid.
const { default: mermaid } = await import("mermaid");
mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true });

async function parseAll(sources: readonly string[]): Promise<(string | null)[]> {
  const errors: (string | null)[] = [];
  for (const source of sources) {
    try {
      await mermaid.parse(source);
      errors.push(null);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return errors;
}

const port = parentPort;
if (!port) throw new Error("mermaid-parse-worker must run as a worker thread");

port.on("message", (request: ParseRequest) => {
  void parseAll(request.sources).then((errors) => {
    const reply: ParseReply = { id: request.id, errors };
    port.postMessage(reply);
  });
});
const ready: ReadyMessage = { ready: true };
port.postMessage(ready);
