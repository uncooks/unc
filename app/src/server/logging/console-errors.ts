/* eslint-disable @typescript-eslint/no-restricted-types --
   This module formats arbitrary thrown values (caught errors, their `.cause`
   chain, and whatever a console call was handed) whose shape is genuinely
   unknown until narrowed below. Every read is guarded. */
/**
 * Make thrown values survive the log pipeline.
 *
 * `Error.message` and `Error.stack` are own non-enumerable properties and
 * do not survive `JSON.stringify`. For example, a `McpToolError` serializes
 * to its enumerable name without the cause that distinguishes one failure
 * from another. The wrapper renders error-like arguments before serialization.
 *
 * Installation order matters in both directions, and `server/tracing/sdk.ts`
 * documents it: this wrapper must sit OUTSIDE the HyperDX console capture
 * (installed by `initSDK`) so the capture receives the rendered string, and
 * INSIDE `wrapConsoleErrorWithErrorCapture` so that one still sees real `Error`
 * objects for OTel exception recording.
 *
 * Never throws. A logger that can throw turns a swallowed failure in a catch
 * block into a rejected operation, so every read is guarded, the walk is bounded
 * in depth, breadth and bytes, and if anything here fails the original arguments
 * are forwarded untouched.
 */

import type { ConsoleArgs } from "@/server/logging/console-args";

const MAX_OUTPUT_CHARS = 16_384;
const MAX_EXTRAS_CHARS = 4_096;
const MAX_EXTRAS_DEPTH = 4;
const MAX_EXTRAS_VALUES = 64;
const MAX_CAUSE_LINKS = 3;
const MAX_AGGREGATE_DEPTH = 2;
const MAX_AGGREGATE_ERRORS = 8;

const CIRCULAR = "[Circular]";
const TRUNCATED = "[Truncated]";
const UNREADABLE = "[unreadable]";

type JsonSafe = string | number | boolean | null | JsonSafe[] | { [key: string]: JsonSafe };

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
const METHODS: readonly ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];

/** Read a property without letting a throwing getter escape. */
function read(source: object, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return UNREADABLE;
  }
}

function ownKeys(source: object): string[] {
  try {
    return Object.keys(source);
  } catch {
    return [];
  }
}

/**
 * True for real Errors and for the shapes that quack like one: pg driver errors,
 * Next.js RSC errors, and a custom error class loaded through a second Next
 * server bundle, where `instanceof` fails against our own constructor.
 */
export function isErrorLike(value: unknown): value is object {
  if (value instanceof Error) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const message = read(value, "message");
  if (typeof message !== "string") return false;
  const name = read(value, "name");
  const stack = read(value, "stack");
  if (typeof name === "string" && typeof stack === "string") return true;
  return typeof read(value, "digest") === "string";
}

interface WalkBudget {
  values: number;
}

/** Bounded, cycle-safe projection into JSON-safe values. */
function safeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  budget: WalkBudget,
): JsonSafe {
  if (budget.values >= MAX_EXTRAS_VALUES) return TRUNCATED;
  budget.values += 1;

  if (value === null) return null;
  if (value === undefined) return "[undefined]";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "function") return "[Function]";
  if (typeof value === "symbol") return value.toString();
  if (typeof value !== "object") return TRUNCATED;

  if (seen.has(value)) return CIRCULAR;
  if (depth >= MAX_EXTRAS_DEPTH) return TRUNCATED;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: readonly unknown[] = value;
      return items
        .slice(0, MAX_EXTRAS_VALUES)
        .map((item) => safeValue(item, seen, depth + 1, budget));
    }
    if (isErrorLike(value)) {
      const name = read(value, "name");
      const message = read(value, "message");
      return `${typeof name === "string" ? name : "Error"}: ${typeof message === "string" ? message : ""}`;
    }
    const projected: Record<string, JsonSafe> = {};
    for (const key of ownKeys(value)) {
      if (budget.values >= MAX_EXTRAS_VALUES) {
        projected[TRUNCATED] = TRUNCATED;
        break;
      }
      projected[key] = safeValue(read(value, key), seen, depth + 1, budget);
    }
    return projected;
  } finally {
    seen.delete(value);
  }
}

/** Own enumerable extras — the `details`/`code`/`status` an error carries. */
function renderExtras(error: object, seen: WeakSet<object>): string {
  const extras: Record<string, JsonSafe> = {};
  const budget: WalkBudget = { values: 0 };
  let any = false;
  for (const key of ownKeys(error)) {
    if (key === "name" || key === "message" || key === "stack" || key === "cause") continue;
    extras[key] = safeValue(read(error, key), seen, 1, budget);
    any = true;
  }
  if (!any) return "";
  try {
    return JSON.stringify(extras).slice(0, MAX_EXTRAS_CHARS);
  } catch {
    return "";
  }
}

function renderOne(error: object, seen: WeakSet<object>): string {
  const name = read(error, "name");
  const message = read(error, "message");
  const stack = read(error, "stack");
  const label = typeof name === "string" && name !== "" ? name : "Error";
  const head = typeof message === "string" && message !== "" ? `${label}: ${message}` : label;
  const parts: string[] = [head];
  // A stack's first line repeats `name: message`; keep only the frames so the
  // head above stays the one authoritative statement of what failed.
  if (typeof stack === "string" && stack !== "") {
    const frames = stack.startsWith(head) ? stack.slice(head.length).replace(/^\n/, "") : stack;
    if (frames !== "") parts.push(frames);
  }
  const extras = renderExtras(error, seen);
  if (extras !== "" && extras !== "{}") parts.push(extras);
  return parts.join("\n");
}

/**
 * A bounded `.cause` chain, followed by each chain node's `AggregateError.errors`
 * children (non-enumerable, so extras never show them) not already rendered.
 */
function renderChain(value: object, seen: WeakSet<object>, aggregateDepth: number): string {
  const nodes: object[] = [];
  const chain: string[] = [];
  let current: unknown = value;
  for (let link = 0; link < MAX_CAUSE_LINKS && isErrorLike(current); link += 1) {
    const error: object = current;
    if (seen.has(error)) break;
    seen.add(error);
    nodes.push(error);
    chain.push(link === 0 ? renderOne(error, seen) : `caused by: ${renderOne(error, seen)}`);
    current = read(error, "cause");
  }
  if (aggregateDepth >= MAX_AGGREGATE_DEPTH) return chain.join("\n");
  for (const node of nodes) {
    const errors = read(node, "errors");
    if (!Array.isArray(errors)) continue;
    const children: readonly unknown[] = errors;
    children.slice(0, MAX_AGGREGATE_ERRORS).forEach((child, index) => {
      if (!isErrorLike(child) || seen.has(child)) return;
      chain.push(
        `aggregated error ${String(index + 1)}: ${renderChain(child, seen, aggregateDepth + 1)}`,
      );
    });
  }
  return chain.join("\n");
}

/**
 * Render an error-like value as text that survives `JSON.stringify`. Anything
 * else is returned untouched — a string, a number and a plain object all already
 * log fine, and rewriting them would change unrelated output.
 */
export function describeErrorForLog(value: unknown): unknown {
  try {
    if (!isErrorLike(value)) return value;
    const text = renderChain(value, new WeakSet<object>(), 0);
    return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}${TRUNCATED}` : text;
  } catch {
    return "[unserializable error]";
  }
}

let patched = false;

/**
 * Wrap every console method so error-like arguments are rendered before any
 * downstream serializer sees them. Idempotent.
 */
export function patchConsoleErrorSerialization(): void {
  if (patched) return;
  patched = true;

  for (const method of METHODS) {
    const previous = console[method].bind(console);
    console[method] = (...args: ConsoleArgs): void => {
      let rendered: unknown[];
      try {
        rendered = args.map((arg) => describeErrorForLog(arg));
      } catch {
        // A log must never be lost to the thing that formats it.
        previous(...args);
        return;
      }
      previous(...rendered);
    };
  }
}

/** Test-only: allow a spec to re-install the wrapper over its own stubs. */
export function __resetConsoleErrorSerializationForTests(): void {
  patched = false;
}
