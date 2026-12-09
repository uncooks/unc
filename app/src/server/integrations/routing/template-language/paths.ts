import type { JsonValue } from "@/lib/json-value";

export const MAX_PATH_DEPTH = 16;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export interface TemplateEnvironment {
  event: JsonValue;
  payload: JsonValue;
  task?: JsonValue;
}

export interface ParsedPath {
  root: "event" | "payload" | "task";
  segments: (string | number)[];
}

/** Parse paths without evaluating expressions or traversing prototypes. */
export function parsePath(path: string): ParsedPath {
  const rootMatch = /^(event|payload|task)(?=\.|\[|$)/.exec(path);
  if (!rootMatch) throw new Error(`Invalid template path: ${path}`);
  const root = rootMatch[0] === "event" ? "event" : rootMatch[0] === "payload" ? "payload" : "task";
  const segments: (string | number)[] = [];
  let rest = path.slice(root.length);
  while (rest) {
    const match = /^(?:\.([A-Za-z_$][A-Za-z0-9_$]*|\d+)|\[(\d+)\])/.exec(rest);
    if (!match) throw new Error(`Invalid template path: ${path}`);
    const segment = match[1] ?? match[2] ?? "";
    if (FORBIDDEN_SEGMENTS.has(segment)) throw new Error(`Forbidden template path: ${path}`);
    if (/^\d+$/.test(segment)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index)) throw new Error(`Invalid template index: ${path}`);
      segments.push(index);
    } else {
      segments.push(segment);
    }
    if (segments.length > MAX_PATH_DEPTH)
      throw new Error(`Template path exceeds depth 16: ${path}`);
    rest = rest.slice(match[0].length);
  }
  return { root, segments };
}

export function resolvePath(path: string, env: TemplateEnvironment): JsonValue | undefined {
  const { root, segments } = parsePath(path);
  if (root === "task" && segments.length !== 1) return undefined;
  let value: JsonValue | undefined = Object.hasOwn(env, root) ? env[root] : undefined;
  for (const segment of segments) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, segment))
      return undefined;
    if (Array.isArray(value)) {
      if (typeof segment !== "number") return undefined;
      value = value[segment];
    } else {
      value = value[String(segment)];
    }
  }
  return value;
}
