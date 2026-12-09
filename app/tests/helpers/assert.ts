export function must<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

/**
 * Poll `fn` until it returns a truthy value. Throws if timeout is reached.
 * Use instead of `delay()` + raw assertion for deterministic async testing.
 */
export async function waitFor<T>(
  fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  opts?: { timeout?: number; interval?: number; message?: string },
): Promise<T> {
  const timeout = opts?.timeout ?? 2000;
  const interval = opts?.interval ?? 20;
  const start = Date.now();
  for (;;) {
    const result = await fn();
    if (result) return result;
    if (Date.now() - start >= timeout) {
      throw new Error(opts?.message ?? `waitFor timed out after ${String(timeout)}ms`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Durable assertion text for a settled writer, without enumerating its payload or parameters. */
export function formatSettledOperation<T>(
  operation: string,
  result: PromiseSettledResult<T>,
): string {
  if (result.status === "fulfilled") return `${operation}: fulfilled`;
  const seen = new WeakSet<object>();
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- arbitrary rejection/cause inputs are narrowed here without restricting callers.
  const project = <V>(value: V, depth: number): object => {
    if (typeof value !== "object" || value === null)
      return {
        message: typeof value === "string" ? value : `non-object rejection (${typeof value})`,
      };
    if (seen.has(value)) return { message: "[cyclic cause]" };
    if (depth >= 6) return { message: "[cause depth limit]" };
    seen.add(value);
    return {
      ...("name" in value && typeof value.name === "string" ? { name: value.name } : {}),
      ...("message" in value && typeof value.message === "string"
        ? { message: value.message }
        : {}),
      ...("stack" in value && typeof value.stack === "string" ? { stack: value.stack } : {}),
      ...("code" in value && typeof value.code === "string" ? { code: value.code } : {}),
      ...("sqlState" in value && typeof value.sqlState === "string"
        ? { sqlState: value.sqlState }
        : {}),
      ...("schema" in value && typeof value.schema === "string" ? { schema: value.schema } : {}),
      ...("table" in value && typeof value.table === "string" ? { table: value.table } : {}),
      ...("constraint" in value && typeof value.constraint === "string"
        ? { constraint: value.constraint }
        : {}),
      ...("cause" in value ? { cause: project(value.cause, depth + 1) } : {}),
    };
  };
  try {
    return JSON.stringify({ operation, status: result.status, reason: project(result.reason, 0) });
  } catch {
    return `${operation}: rejected (error details unavailable)`;
  }
}
