import type { Page, Request } from "@playwright/test";

/**
 * Captures `/api/trpc` GET (query) requests for one procedure name
 * and reports, per request, whether the batched `input` for that procedure
 * carried a given top-level key (e.g. `throughCursor` on a reconnect page). httpBatchLink
 * batches multiple procedure calls into one comma-joined path
 * (`/api/trpc/task.list,project.list?batch=1&input={"0":{"json":...},"1":...}`),
 * so this locates each of the procedure's indexes in the path to pick out
 * its slice of `input` rather than assuming it's the only call in the batch;
 * every occurrence is recorded.
 *
 * Best-effort: a request whose `input` doesn't parse as expected is recorded
 * with `hasKey: false` rather than throwing, so a batching-shape change
 * degrades the assertion instead of crashing the whole spec.
 */
export interface CapturedTrpcCall {
  url: string;
  hasKey: boolean;
  /** The procedure's own `topLevelInputKey` value when it is a string. */
  value: string | null;
}

export function captureTrpcProcedureCalls(
  page: Page,
  procedureName: string,
  topLevelInputKey: string,
): { calls: CapturedTrpcCall[]; dispose: () => void } {
  const calls: CapturedTrpcCall[] = [];

  const onRequest = (req: Request) => {
    const url = req.url();
    if (!url.includes("/api/trpc/")) return;
    if (req.method() !== "GET") return; // queries only; mutations are POST
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    const pathSegment = parsed.pathname.split("/api/trpc/")[1] ?? "";
    const procedures = decodeURIComponent(pathSegment).split(",");
    const batched = parsed.searchParams.has("batch");
    let inputObj: Record<string, { json?: object }> | null = null;
    try {
      const inputRaw = parsed.searchParams.get("input");
      if (inputRaw) inputObj = JSON.parse(inputRaw) as Record<string, { json?: object }>;
    } catch {
      inputObj = null;
    }
    procedures.forEach((procedure, index) => {
      if (procedure !== procedureName) return;
      // Unbatched requests (`search.*`, see `createAppTrpcLinks`) carry one
      // bare `{json}` input instead of index-keyed entries.
      const entry = batched ? inputObj?.[String(index)] : (inputObj as { json?: object } | null);
      const json = entry?.json as Record<string, string | object> | undefined;
      const hasKey = Boolean(json && Object.prototype.hasOwnProperty.call(json, topLevelInputKey));
      const raw = json?.[topLevelInputKey];
      calls.push({ url, hasKey, value: typeof raw === "string" ? raw : null });
    });
  };

  page.on("request", onRequest);
  return {
    calls,
    dispose: () => page.off("request", onRequest),
  };
}
