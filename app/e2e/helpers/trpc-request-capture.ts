import type { Page, Request, Route } from "@playwright/test";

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

type QueryEntry = Record<string, object>;
type QueryRewrite = (entry: QueryEntry) => QueryEntry;
interface InputMatch {
  name: string;
  value: string;
}

export function rewriteQuery(
  route: Route,
  procedure: string,
  rewrite: QueryRewrite,
  inputKey?: InputMatch,
): Promise<void> {
  return rewriteQueries(route, { [procedure]: rewrite }, inputKey);
}

/** Rewrite the named queries together; sibling entries of a shared batch stay intact. */
export async function rewriteQueries(
  route: Route,
  rewrites: Record<string, QueryRewrite>,
  inputKey?: InputMatch,
): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const paths = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
  if (request.method() !== "GET") return route.fallback();
  const batch = url.searchParams.has("batch");
  const input = JSON.parse(url.searchParams.get("input") ?? "{}") as {
    json?: Record<string, string>;
  } & Record<string, { json?: Record<string, string> }>;
  const matched = paths.map((procedure, index) => {
    const entry = batch ? input[String(index)] : input;
    return !inputKey || entry?.json?.[inputKey.name] === inputKey.value
      ? rewrites[procedure]
      : undefined;
  });
  if (!matched.some(Boolean)) return route.fallback();
  const response = await route.fetch();
  const payload = (await response.json()) as QueryEntry | QueryEntry[];
  const rewriteEntry = (entry: QueryEntry, index: number) => matched[index]?.(entry) ?? entry;
  await route.fulfill({
    response,
    json: Array.isArray(payload) ? payload.map(rewriteEntry) : rewriteEntry(payload, 0),
  });
}

export function actionReadFailure() {
  return {
    error: {
      json: {
        message: "Fixture action read failure",
        code: -32603,
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      },
    },
  };
}

/** Fail one explicit Reload latest read, leaving sibling queries in its batch intact. */
export function failNextDocumentReload(page: Page, documentId: string, hold = false) {
  return gateDocumentReload(page, documentId, hold, "fail");
}

/** Hold one explicit Reload latest read, then let its real response through. */
export function holdNextDocumentReload(page: Page, documentId: string) {
  return gateDocumentReload(page, documentId, true, "pass");
}

async function gateDocumentReload(
  page: Page,
  documentId: string,
  hold: boolean,
  outcome: "fail" | "pass",
) {
  const arrived = Promise.withResolvers<Request>();
  const release = Promise.withResolvers<undefined>();
  let consumed = false;
  let disposed = false;
  const isDisposed = () => disposed;
  if (!hold) release.resolve(undefined);
  interface Entry {
    json?: { documentId?: string; actingTaskId?: string };
  }
  const match = (url: URL) => {
    const procedures = decodeURIComponent(url.pathname.split("/api/trpc/")[1] ?? "").split(",");
    const index = procedures.indexOf("document.get");
    const raw = url.searchParams.get("input");
    if (index < 0 || !raw) return false;
    const input = JSON.parse(raw) as Entry & Record<string, Entry>;
    const { json } = (url.searchParams.has("batch") ? input[String(index)] : input) ?? {};
    return json?.documentId === documentId && json.actingTaskId === undefined;
  };
  const handler = async (route: Route) => {
    if (isDisposed() || consumed) return route.fallback();
    const request = route.request();
    if (request.method() !== "GET" || !match(new URL(request.url()))) return route.fallback();
    consumed = true;
    arrived.resolve(request);
    await release.promise;
    if (isDisposed() || outcome === "pass") return route.fallback();
    await rewriteQuery(route, "document.get", actionReadFailure, {
      name: "documentId",
      value: documentId,
    });
  };
  // Keep the route registered after the first match so follow-up reads cannot
  // race with Chromium disabling interception.
  await page.route("**/api/trpc/**", handler);
  return {
    arrived: arrived.promise,
    release: () => {
      release.resolve(undefined);
    },
    dispose: () => {
      disposed = true;
      release.resolve(undefined);
      return Promise.resolve();
    },
  };
}
