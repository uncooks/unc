import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HideTransportErrors, useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { getSyncStatus, registerSyncSource } from "@/lib/sync-status";
import { createTRPCClient, TRPCClientError, type TRPCClient } from "@trpc/client";
import superjson from "superjson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppTrpcLinks, MAX_BATCH_URL_LENGTH } from "@/lib/trpc-links";
import { readAuthoritative } from "@/lib/authoritative-read";
import { trpcVanillaClient } from "@/lib/trpc";
import { armAuthRedirect, authLossLink, resetAuthRedirectForTests } from "@/lib/auth-redirect";
import { commandFailure } from "@/lib/command-outbox";
import type { AppRouter } from "@/server/trpc/router";
import type { JsonValue } from "@/lib/json-value";
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  isTransportError,
  reachabilityFetch,
  TransportError,
  refetchTransportFailuresOnRecovery,
  ServerReachability,
} from "@/lib/server-reachability";

interface HeldRequest {
  url: string;
  signal: AbortSignal | null | undefined;
}

/** A fetch that never answers: each request stays pending until its signal aborts. */
function holdingFetch() {
  const requests: HeldRequest[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, signal: init?.signal });
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

describe("createAppTrpcLinks", () => {
  it.each(["search.everything", "mention.forgeItems"] as const)(
    "sends %s on its own request, so aborting it leaves batched reads running",
    async (path) => {
      const { requests, fetchImpl } = holdingFetch();
      const client = createTRPCClient<AppRouter>({
        links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl),
      });
      const controller = new AbortController();

      const projectList = client.project.list.query();
      const projectListSettled = vi.fn();
      projectList.then(projectListSettled, projectListSettled);
      const options = { signal: controller.signal };
      const query =
        path === "search.everything"
          ? client.search.everything.query({ query: "abc" }, options)
          : client.mention.forgeItems.query({ projectId: "project", query: "abc" }, options);
      const rejected = expect(query).rejects.toThrow();

      await vi.waitFor(() => {
        expect(requests).toHaveLength(2);
      });
      const searchRequest = requests.find((request) => request.url.includes(path));
      const listRequest = requests.find((request) => request.url.includes("project.list"));
      expect(searchRequest?.url).not.toContain("batch=1");
      expect(listRequest?.url).toContain("batch=1");
      expect(listRequest?.url).not.toContain(path);

      controller.abort();
      await rejected;
      expect(searchRequest?.signal?.aborted).toBe(true);
      expect(listRequest?.signal?.aborted ?? false).toBe(false);
      expect(projectListSettled).not.toHaveBeenCalled();
    },
  );

  it("cancels a hung validation lookup and sends its replacement independently of other reads", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const input = {
      projectId: "p",
      taskId: "t",
      selector: { kind: "plan" as const, planId: "plan" },
    };
    const controller = new AbortController();
    const listQuery = client.project.list.query();
    const first = client.task.getValidationTarget.query(input, { signal: controller.signal });
    const rejected = expect(first).rejects.toThrow();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    const held = defined(requests.find((request) => request.url.includes("getValidationTarget")));
    expect(held.url).not.toContain("batch=1");
    controller.abort();
    await rejected;
    const replacement = client.task.getValidationTarget.query(input);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    expect(held.signal?.aborted).toBe(true);
    const list = defined(requests.find((request) => request.url.includes("project.list")));
    expect(list.signal?.aborted ?? false).toBe(false);
    defined(requests[2]).respond({ target: null });
    await expect(replacement).resolves.toEqual({ target: null });
    list.respond([]);
    await expect(listQuery).resolves.toEqual([]);
  });

  it("sends task.snapshot on its own request, so heavy slices cannot hold it", async () => {
    const { requests, fetchImpl } = holdingFetch();
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl),
    });
    const input = { projectId: "p", taskId: "t" };

    const ignore = () => undefined;
    void client.task.snapshot.query(input).catch(ignore);
    void client.task.agentSlice.query(input).catch(ignore);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    const snapshotRequest = requests.find((request) => request.url.includes("task.snapshot"));
    const sliceRequest = requests.find((request) => request.url.includes("task.agentSlice"));
    expect(snapshotRequest?.url).not.toContain("batch=1");
    expect(snapshotRequest?.url).not.toContain("task.agentSlice");
    expect(sliceRequest?.url).toContain("batch=1");
  });

  it("sends a branch check on its own request, so it cannot hold the page's slices", async () => {
    const { requests, fetchImpl } = holdingFetch();
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl),
    });
    const input = { projectId: "p", taskId: "t" };

    const ignore = () => undefined;
    void client.project.checkBranchExists.query({ projectId: "p", branch: "main" }).catch(ignore);
    void client.task.agentSlice.query(input).catch(ignore);

    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    const check = requests.find((request) => request.url.includes("project.checkBranchExists"));
    expect(check?.url).not.toContain("batch=1");
    expect(check?.url).not.toContain("task.agentSlice");
  });

  it("sends a historical branch open alone even beside a mutation from the same tick", async () => {
    const requests: { url: string; method: string | undefined; body: string }[] = [];
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl, new Map(), null),
    });
    const item = { taskId: "task-a", artifactId: "artifact-a" };

    void client.user.updateUiPrefs.mutate({ chatVerbose: true });
    void client.task.resolveHistoricalBranchLink.mutate(item);
    const commit = { ...item, projectId: "project-a", remoteId: "remote-a", sha: "a".repeat(40) };
    void client.task.resolveHistoricalCommitLink.mutate(commit);
    void client.user.updateUiPrefs.mutate({ chatVerbose: false });

    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    const sha = defined(requests.find((r) => r.url.includes("resolveHistoricalCommitLink")));
    expect(sha.method).toBe("POST");
    expect(new URL(sha.url).pathname).toBe("/api/trpc/task.resolveHistoricalCommitLink");
    expect(sha.url).not.toContain("batch=1");
    expect(JSON.parse(sha.body)).toEqual(superjson.serialize(commit));
    const open = defined(requests.find((r) => r.url.includes("resolveHistoricalBranchLink")));
    const other = defined(requests.find((r) => r.url.includes("user.updateUiPrefs")));
    expect(open.method).toBe("POST");
    expect(new URL(open.url).pathname).toBe("/api/trpc/task.resolveHistoricalBranchLink");
    expect(open.url).not.toContain("batch=1");
    expect(JSON.parse(open.body)).toEqual(superjson.serialize(item));
    expect(other.method).toBe("POST");
    expect(other.url).toContain("batch=1");
    expect(new URL(other.url).pathname).toBe("/api/trpc/user.updateUiPrefs,user.updateUiPrefs");
    expect(other.body).not.toContain("artifact-a");
  });
});

describe("batch URL length", () => {
  const opsIn = (url: string) => new URL(url).pathname.split("/").at(-1)?.split(",").length ?? 0;

  it("splits a batch of many small reads into requests under the cap, and answers every read", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const ids = Array.from({ length: 150 }, (_, index) => `01M6J4AG1M5J8HGH9JMC7C${String(index)}`);
    const reads = ids.map((id) => client.task.entity.query({ projectId: "p", id }));
    await vi.waitFor(() => {
      expect(requests.length).toBeGreaterThan(1);
    });
    await settle();
    expect(requests.reduce((total, request) => total + opsIn(request.url), 0)).toBe(ids.length);
    for (const request of requests) {
      expect(request.url).toContain("batch=1");
      expect(request.url.length).toBeLessThanOrEqual(MAX_BATCH_URL_LENGTH);
      request.respond(...Array.from({ length: opsIn(request.url) }, () => null));
    }
    await expect(Promise.all(reads)).resolves.toEqual(ids.map(() => null));
  });

  it("sends a read too long for any batch on its own request instead of rejecting it", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const query = "x".repeat(MAX_BATCH_URL_LENGTH);
    const search = client.memory.searchAsAgent.query({ projectId: "p", agentId: 1, query });
    const list = client.project.list.query();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    const long = defined(requests.find((request) => request.url.includes("memory.searchAsAgent")));
    expect(long.url).not.toContain("batch=1");
    expect(long.url).not.toContain("project.list");
    long.respond([]);
    await expect(search).resolves.toEqual([]);
    defined(requests.find((request) => request.url.includes("project.list"))).respond([]);
    await expect(list).resolves.toEqual([]);
  });
});

interface ControlledRequest {
  url: string;
  signal: AbortSignal | null | undefined;
  /** Answers every operation in the request, in order. */
  respond(...values: JsonValue[]): void;
  /** Answers every operation in the request with a server error. */
  fail(): void;
}

function defined<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

/** A fetch whose requests stay pending until answered or aborted. */
function controlledFetch() {
  const requests: ControlledRequest[] = [];
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new Promise<Response>((resolve, reject) => {
      requests.push({
        url,
        signal: init?.signal,
        respond: (...values) => {
          const results = values.map((value) => ({ result: { data: superjson.serialize(value) } }));
          resolve(Response.json(url.includes("batch=1") ? results : results[0]));
        },
        fail: () => {
          const error = {
            error: superjson.serialize({
              message: "Synthetic server error",
              code: -32603,
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
            }),
          };
          resolve(Response.json(url.includes("batch=1") ? [error] : error, { status: 500 }));
        },
      });
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;
  return { requests, fetchImpl };
}

/** Lets batch dispatch timers and response parsing run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function serialClient(fetchImpl: typeof fetch) {
  return createTRPCClient<AppRouter>({
    links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl, new Map()),
  });
}

describe("identical queries never overlap", () => {
  const input = { projectId: "p", taskId: "t" };

  it("sends an identical query only after the previous request settles", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);

    const first = client.task.snapshot.query(input);
    const second = client.task.snapshot.query(input);
    await settle();
    expect(requests).toHaveLength(1);

    defined(requests[0]).respond("first");
    await expect(first).resolves.toBe("first");
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    defined(requests[1]).respond("second");
    await expect(second).resolves.toBe("second");
  });

  it("collapses every identical query that arrives during one flight into one request", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);

    const first = client.project.list.query();
    const waiting = [client.project.list.query(), client.project.list.query()];
    await settle();
    waiting.push(client.project.list.query());
    await settle();
    expect(requests).toHaveLength(1);

    defined(requests[0]).respond(["first"]);
    await expect(first).resolves.toEqual(["first"]);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    defined(requests[1]).respond(["trailing"]);
    await expect(Promise.all(waiting)).resolves.toEqual([["trailing"], ["trailing"], ["trailing"]]);
    await settle();
    expect(requests).toHaveLength(2);
  });

  it("does not hold queries with a different input or procedure", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const ignore = () => undefined;

    void client.task.snapshot.query(input).catch(ignore);
    void client.task.snapshot.query({ ...input, taskId: "other" }).catch(ignore);
    void client.search.everything.query({ query: "abc" }).catch(ignore);
    await settle();
    expect(requests).toHaveLength(3);
  });

  it("does not hold mutations", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const ignore = () => undefined;

    void client.user.updateUiPrefs.mutate({ chatVerbose: true }).catch(ignore);
    void client.user.updateUiPrefs.mutate({ chatVerbose: true }).catch(ignore);
    await settle();
    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toContain("user.updateUiPrefs,user.updateUiPrefs");
  });

  it("sends nothing for a waiting query whose every consumer aborted", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const controller = new AbortController();

    const first = client.task.snapshot.query(input);
    const waiting = client.task.snapshot.query(input, { signal: controller.signal });
    const waitingRejected = expect(waiting).rejects.toThrow();
    await settle();
    controller.abort();
    await waitingRejected;

    defined(requests[0]).respond("first");
    await expect(first).resolves.toBe("first");
    await settle();
    expect(requests).toHaveLength(1);
  });

  it("aborts an unbatched request whose consumer left and releases its key", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const controller = new AbortController();

    const search = client.search.everything.query({ query: "abc" }, { signal: controller.signal });
    const searchRejected = expect(search).rejects.toThrow();
    await settle();
    controller.abort();
    await searchRejected;
    expect(defined(requests[0]).signal?.aborted).toBe(true);

    const again = client.search.everything.query({ query: "abc" });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    defined(requests[1]).respond(["hit"]);
    await expect(again).resolves.toEqual(["hit"]);
  });

  it("holds a query whose consumer left until the batch carrying it settles", async () => {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const controller = new AbortController();

    const list = client.project.list.query(undefined, { signal: controller.signal });
    const listRejected = expect(list).rejects.toThrow();
    const slice = client.task.agentSlice.query(input);
    await settle();
    expect(requests).toHaveLength(1);
    expect(defined(requests[0]).url).toContain("project.list,task.agentSlice");

    controller.abort();
    await listRejected;
    expect(defined(requests[0]).signal?.aborted ?? false).toBe(false);

    const listAgain = client.project.list.query();
    await settle();
    expect(requests).toHaveLength(1);

    defined(requests[0]).respond(["stale"], "slice");
    await expect(slice).resolves.toBe("slice");
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    expect(defined(requests[1]).url).toContain("project.list");
    defined(requests[1]).respond(["fresh"]);
    await expect(listAgain).resolves.toEqual(["fresh"]);
  });
});

describe("a direct read settled against the cache's own reads of the same query", () => {
  const input = { accountId: "a" };
  const queryKey = [["project", "listForAccount"], { input, type: "query" }];
  const shown = [{ id: "other", slug: "old-name" }];
  const renamed = [{ id: "other", slug: "new-name" }];

  function setup() {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const queryClient = new QueryClient();
    const queryFn = ({ signal }: { signal: AbortSignal }) =>
      client.project.listForAccount.query(input, { signal });
    const read = () =>
      readAuthoritative({
        queryClient,
        queryKey,
        read: () => client.project.listForAccount.query(input),
        join: () => queryClient.query({ queryKey, queryFn, staleTime: 0 }),
        publish: (projects) => {
          queryClient.setQueryData(queryKey, projects);
        },
        same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      });
    /** Projects opened: its table reads the list unless the cached one is fresh. */
    const open = () => {
      const observer = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: 10_000 });
      return { observer, close: observer.subscribe(() => undefined) };
    };
    return { requests, queryClient, read, open };
  }

  it("leaves a closed list stale when it was already stale, so a later mark still reads it again", async () => {
    const { requests, queryClient, read, open } = setup();
    queryClient.setQueryData(queryKey, shown);
    // Projects is closed: the create's own signal only marks the list stale.
    await queryClient.invalidateQueries({ queryKey });
    const reading = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    // A rename in another tab marks it again, which changes nothing the cache records.
    const marked = queryClient.getQueryState(queryKey);
    await queryClient.invalidateQueries({ queryKey });
    expect(queryClient.getQueryState(queryKey)).toBe(marked);
    // The held answer was computed before the rename.
    defined(requests[0]).respond(shown);
    await expect(reading).resolves.toEqual(shown);
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    // Reopened within the freshness window, the table still reads the list.
    const projects = open();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    defined(requests[1]).respond(renamed);
    await vi.waitFor(() => {
      expect(projects.observer.getCurrentResult().data).toEqual(renamed);
    });
    projects.close();
  });

  it("waits through a queued table read cancelled and replaced, and publishes nothing older", async () => {
    const { requests, queryClient, read, open } = setup();
    const projects = open();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    defined(requests[0]).respond(shown);
    await vi.waitFor(() => {
      expect(projects.observer.getCurrentResult().data).toEqual(shown);
    });
    const reading = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    // Returning to the tab reads the list again; the link queues it behind the held read.
    void projects.observer.refetch();
    expect(queryClient.isFetching({ queryKey, exact: true })).toBe(1);
    // The held answer, computed before the rename, shows the created project.
    const created = [...shown, { id: "created", slug: "synthetic-project" }];
    const latest = [...renamed, { id: "created", slug: "synthetic-project" }];
    defined(requests[1]).respond(created);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    // A rename in another tab: its signal cancels that read and reads again.
    const invalidated = queryClient.invalidateQueries({ queryKey });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    expect(defined(requests[2]).signal?.aborted).toBe(true);
    // The cancelled read left the cache as it was, and the held answer was not published.
    expect(queryClient.getQueryData(queryKey)).toEqual(shown);
    defined(requests[3]).respond(latest);
    // The lists disagree: one read sent after both decides.
    await vi.waitFor(() => {
      expect(requests).toHaveLength(5);
    });
    expect(queryClient.getQueryData(queryKey)).toEqual(latest);
    defined(requests[4]).respond(latest);
    await expect(reading).resolves.toEqual(latest);
    await invalidated;
    expect(queryClient.getQueryData(queryKey)).toEqual(latest);
    projects.close();
  });
});

describe("a direct read of a view the page shows, after the page's own refresh of it failed", () => {
  const input = { accountId: "a", projectId: "p" };
  const queryKey = [["projectRemotes", "get"], { input, type: "query" }];
  const before = { version: "v1", remotes: ["origin"] };
  const added = { version: "v2", remotes: ["origin", "docs"] };
  const renamed = { version: "v3", remotes: ["origin", "docs-renamed"] };

  async function setup() {
    const { requests, fetchImpl } = controlledFetch();
    const client = serialClient(fetchImpl);
    const queryClient = new QueryClient();
    const queryFn = ({ signal }: { signal: AbortSignal }) =>
      client.projectRemotes.get.query(input, { signal });
    const read = () =>
      readAuthoritative({
        queryClient,
        queryKey,
        read: () => client.projectRemotes.get.query(input),
        join: () => queryClient.query({ queryKey, queryFn, staleTime: 0, retry: false }),
        publish: (view) => {
          queryClient.setQueryData(queryKey, view);
        },
        same: (a, b) => a.version === b.version,
      });
    // The settings shown: read on mount, again on every mark, never retried.
    const settings = new QueryObserver(queryClient, {
      queryKey,
      queryFn,
      staleTime: 0,
      retry: false,
    });
    const close = settings.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    defined(requests[0]).respond(before);
    await vi.waitFor(() => {
      expect(settings.getCurrentResult().data).toEqual(before);
    });
    // The add's settings signal marks the view; its refresh fails.
    const refreshed = queryClient.invalidateQueries({ queryKey });
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2);
    });
    defined(requests[1]).fail();
    await refreshed;
    const shown = settings.getCurrentResult();
    expect(shown.data).toEqual(before);
    expect(shown.isError).toBe(true);
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(true);
    return { requests, queryClient, settings, read, close };
  }

  it("publishes its answer, so the settings shown catch up", async () => {
    const { requests, queryClient, settings, read, close } = await setup();
    const reading = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    defined(requests[2]).respond(added);
    await expect(reading).resolves.toEqual(added);
    expect(settings.getCurrentResult().data).toEqual(added);
    expect(settings.getCurrentResult().isError).toBe(false);
    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(false);
    expect(requests).toHaveLength(3);
    close();
  });

  it("publishes Retry's answer after the first read failed too", async () => {
    const { requests, settings, read, close } = await setup();
    const first = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    defined(requests[2]).fail();
    await expect(first).rejects.toThrow("Synthetic server error");
    expect(settings.getCurrentResult().data).toEqual(before);
    const retry = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    defined(requests[3]).respond(added);
    await expect(retry).resolves.toEqual(added);
    expect(settings.getCurrentResult().data).toEqual(added);
    expect(requests).toHaveLength(4);
    close();
  });

  it("keeps a newer mark made while it is out: the settings read again, and that answer stands", async () => {
    const { requests, queryClient, settings, read, close } = await setup();
    const reading = read();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(3);
    });
    // A rename in another tab marks the view again: the settings read it, queued behind this read.
    const marked = queryClient.invalidateQueries({ queryKey });
    expect(queryClient.isFetching({ queryKey, exact: true })).toBe(1);
    defined(requests[2]).respond(added);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(4);
    });
    // The held answer is older than the mark: nothing is published until the newer read answers.
    expect(settings.getCurrentResult().data).toEqual(before);
    defined(requests[3]).respond(renamed);
    // They disagree: one read sent after both decides.
    await vi.waitFor(() => {
      expect(requests).toHaveLength(5);
    });
    expect(settings.getCurrentResult().data).toEqual(renamed);
    defined(requests[4]).respond(renamed);
    await expect(reading).resolves.toEqual(renamed);
    await marked;
    expect(settings.getCurrentResult().data).toEqual(renamed);
    close();
  });
});

const requestErrorMessage = "Couldn't complete the request. Please try again shortly.";

const operations = [
  { name: "batched query", run: (client: TRPCClient<AppRouter>) => client.project.list.query() },
  {
    name: "unbatched query",
    run: (client: TRPCClient<AppRouter>) => client.search.everything.query({ query: "abc" }),
  },
  {
    name: "batched mutation",
    run: (client: TRPCClient<AppRouter>) => client.user.updateUiPrefs.mutate({ chatVerbose: true }),
  },
];

async function requestFailure(
  request: ReturnType<(typeof operations)[number]["run"]>,
): Promise<TRPCClientError<AppRouter>> {
  try {
    await request;
  } catch (error) {
    if (error instanceof TRPCClientError) return error;
    throw error;
  }
  throw new Error("Expected request to fail");
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetAuthRedirectForTests();
});

describe.each(operations)("request errors: $name", ({ run }) => {
  it.each([
    { status: 502, body: "Bad Gateway" },
    { status: 503, body: "<html>Service Unavailable</html>" },
    { status: 504, body: "Gateway Timeout" },
    { status: 200, body: "{" },
    { status: 200, body: "" },
  ])("normalizes unreadable $status responses: $body", async ({ status, body }) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(new Response(body, { status })));
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl),
    });
    const error = await requestFailure(run(client));
    expect(error.message).toBe(requestErrorMessage);
    expect(error.cause).toBeInstanceOf(TRPCClientError);
    expect(error.cause?.cause).toBeInstanceOf(SyntaxError);
    expect(commandFailure(error)).toEqual({ message: requestErrorMessage, refused: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("normalizes network failures and retains the original cause", async () => {
    const cause = new TypeError("Failed to fetch");
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(cause);
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", fetchImpl),
    });
    const error = await requestFailure(run(client));
    expect(error.message).toBe(requestErrorMessage);
    expect(error.cause?.cause).toBe(cause);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retains available response metadata for invalid protocol responses", async () => {
    const response = Response.json({ invalid: true });
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", () => Promise.resolve(response)),
    });
    const error = await requestFailure(run(client));
    expect(error.message).toBe(requestErrorMessage);
    expect(error.meta?.response).toBe(response);
    expect(error.meta?.responseJSON).toEqual({ invalid: true });
  });

  it.each([
    { code: "UNAUTHORIZED", status: 401, commandOutcome: null },
    { code: "BAD_REQUEST", status: 400, commandOutcome: "refused" },
    { code: "FORBIDDEN", status: 403, commandOutcome: "refused" },
    { code: "SERVICE_UNAVAILABLE", status: 503, commandOutcome: null },
  ])(
    "preserves structured $code errors and downstream handling",
    async ({ code, status, commandOutcome }) => {
      const shape = {
        message: "Application error details",
        code: -32000,
        data: { code, httpStatus: status, commandOutcome },
      };
      const response = Response.json({ error: superjson.serialize(shape) }, { status });
      const navigate = vi.fn();
      vi.stubGlobal("window", { location: { pathname: "/", search: "", hash: "" } });
      armAuthRedirect(navigate);
      const client = createTRPCClient<AppRouter>({
        links: [
          authLossLink<AppRouter>(),
          ...createAppTrpcLinks("http://test.local/api/trpc", () => Promise.resolve(response)),
        ],
      });
      const error = await requestFailure(run(client));
      expect(error.message).toBe(shape.message);
      expect(error.shape).toEqual(shape);
      expect(error.data).toEqual(shape.data);
      expect(error.meta?.response).toBe(response);
      expect(commandFailure(error)).toEqual({
        message: shape.message,
        refused: commandOutcome === "refused",
      });
      expect(navigate).toHaveBeenCalledTimes(code === "UNAUTHORIZED" ? 1 : 0);
    },
  );

  it("preserves successful response data", async () => {
    const data = { value: "ok", date: new Date("2026-01-01T00:00:00Z") };
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", () =>
        Promise.resolve(Response.json({ result: { data: superjson.serialize(data) } })),
      ),
    });
    await expect(run(client)).resolves.toEqual(data);
  });

  it("preserves AbortError causes", async () => {
    const cause = new DOMException("Request cancelled", "AbortError");
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", () => Promise.reject(cause)),
    });
    const error = await requestFailure(run(client));
    expect(error.message).toBe(cause.message);
    expect(error.cause).toBe(cause);
  });
});

describe("shared browser clients", () => {
  it("preserves custom abort reasons when the operation signal is aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("Superseded search");
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks("http://test.local/api/trpc", () => {
        controller.abort(reason);
        return Promise.reject(reason);
      }),
    });
    const error = await requestFailure(
      client.search.everything.query({ query: "abc" }, { signal: controller.signal }),
    );
    expect(error.message).toBe(reason.message);
    expect(error.cause).toBe(reason);
  });

  it("normalizes failures from the vanilla client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response("Service Unavailable", { status: 503 })),
    );
    const error = await requestFailure(
      trpcVanillaClient.user.updateUiPrefs.mutate({ chatVerbose: true }),
    );
    expect(error.message).toBe(requestErrorMessage);
  });
});

describe("server reachability", () => {
  const url = "http://test.local/api/trpc";
  const proxy503 = () =>
    new Response("<html>Service Unavailable</html>", {
      status: 503,
      headers: { "content-type": "text/plain" },
    });
  const ok = (json: JsonValue) => Response.json({ result: { data: { json } } });
  const appError = (status: number, code: string) =>
    Response.json(
      { error: { json: { message: code, code: -32000, data: { code, httpStatus: status } } } },
      { status },
    );
  /** Probe fetch whose answers the test decides; unanswered probes abort on their signal. */
  function probes() {
    const calls: { url: string; signal: AbortSignal | null | undefined }[] = [];
    let healthy = false;
    const fetchProbe = vi.fn((probeUrl: string, init: RequestInit) => {
      calls.push({ url: probeUrl, signal: init.signal });
      return Promise.resolve({ ok: healthy });
    });
    return {
      calls,
      fetchProbe,
      setHealthy: (next: boolean) => {
        healthy = next;
      },
    };
  }
  function search(client: TRPCClient<AppRouter>, query: string) {
    return client.search.everything.query({ query });
  }
  const requestUrlOf = (input: RequestInfo | URL) =>
    typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const queryOf = (requestUrl: string) =>
    (
      JSON.parse(new URL(requestUrl).searchParams.get("input") ?? "{}") as {
        json?: { query?: string };
      }
    ).json?.query;

  afterEach(() => {
    vi.useRealTimers();
    onlineManager.setEventListener(() => undefined);
    onlineManager.setOnline(true);
  });

  it("marks a proxy gateway error or a network failure unreachable, and any server answer reachable", async () => {
    const probe = probes();
    const reach = new ServerReachability({ fetch: probe.fetchProbe, baseMs: 60_000 });
    const answers: (() => Promise<Response>)[] = [
      () => Promise.resolve(appError(503, "SERVICE_UNAVAILABLE")),
      () => Promise.resolve(proxy503()),
      () => Promise.resolve(ok(null)),
      () => Promise.reject(new TypeError("Failed to fetch")),
    ];
    const fetchImpl = vi.fn<typeof fetch>(() => defined(answers.shift())());
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
    });

    await search(client, "json-503").catch(() => undefined);
    expect(reach.isReachable()).toBe(true);
    await search(client, "proxy-503").catch(() => undefined);
    expect(reach.isReachable()).toBe(false);
    expect(probe.calls.map((call) => call.url)).toEqual(["/api/health"]);
    await search(client, "ok");
    expect(reach.isReachable()).toBe(true);
    await search(client, "network").catch(() => undefined);
    expect(reach.isReachable()).toBe(false);
    reach.dispose();
  });

  it("does not count an aborted request as a failure", async () => {
    const reach = new ServerReachability({ fetch: probes().fetchProbe });
    const { fetchImpl } = holdingFetch();
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
    });
    const controller = new AbortController();
    const request = client.search.everything.query({ query: "a" }, { signal: controller.signal });
    controller.abort();
    await request.catch(() => undefined);
    expect(reach.isReachable()).toBe(true);
    reach.dispose();
  });

  it("probes at once, then backs off 2s doubling to a 10s cap, and resets once reachable", async () => {
    vi.useFakeTimers();
    const probe = probes();
    const reach = new ServerReachability({ fetch: probe.fetchProbe });
    reach.reportConnectFailure();
    await vi.advanceTimersByTimeAsync(0);
    const at: number[] = [];
    let elapsed = 0;
    for (const step of [2_000, 4_000, 8_000, 10_000, 10_000]) {
      await vi.advanceTimersByTimeAsync(step - 1);
      const before = probe.calls.length;
      await vi.advanceTimersByTimeAsync(1);
      elapsed += step;
      if (probe.calls.length === before + 1) at.push(elapsed);
    }
    expect(at).toEqual([2_000, 6_000, 14_000, 24_000, 34_000]);
    expect(probe.calls).toHaveLength(6);

    probe.setHealthy(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reach.isReachable()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.calls).toHaveLength(7);

    probe.setHealthy(false);
    reach.reportConnectFailure();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.calls).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(probe.calls).toHaveLength(9);
    reach.dispose();
  });

  it("aborts a stalled probe at its deadline, keeps backing off, and aborts the in-flight probe on dispose", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchProbe = vi.fn((_url: string, init: RequestInit) => {
      const signal = defined(init.signal);
      signals.push(signal);
      return new Promise<{ ok: boolean }>((_, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });
    const reach = new ServerReachability({ fetch: fetchProbe });
    reach.reportConnectFailure();
    reach.probeNow();
    expect(fetchProbe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(defined(signals[0]).aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetchProbe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchProbe).toHaveBeenCalledTimes(2);
    reach.dispose();
    expect(defined(signals[1]).aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchProbe).toHaveBeenCalledTimes(2);
  });

  function gatedClient(reach: ServerReachability) {
    onlineManager.setEventListener((setOnline) =>
      reach.subscribe((reachable) => {
        setOnline(reachable);
      }),
    );
    const queryClient = new QueryClient({
      // Node counts as a server, where React Query defaults to no retries.
      defaultOptions: {
        queries: { retry: 3, retryDelay: 1, refetchOnReconnect: false, staleTime: 0 },
      },
    });
    queryClient.mount();
    return queryClient;
  }

  it.each(["paused", "transport-failed"] as const)(
    "tracks an active %s query through a health-probe recovery while both sockets remain open",
    async (mode) => {
      vi.useFakeTimers();
      const probe = probes();
      const reach = new ServerReachability({ fetch: probe.fetchProbe });
      const queryClient = gatedClient(reach);
      const stopRecovery = refetchTransportFailuresOnRecovery(queryClient);
      const user = registerSyncSource("user");
      const task = registerSyncSource("task");
      user.report("open");
      task.report("open");
      const release = Promise.withResolvers<string>();
      const queryFn = vi.fn(() => release.promise);
      if (mode === "transport-failed") {
        queryFn.mockRejectedValueOnce(new TRPCClientError("Network failure"));
      } else {
        reach.reportConnectFailure();
      }
      const observer = new QueryObserver(queryClient, {
        queryKey: ["held-recovery", mode],
        queryFn,
        initialData: "cached",
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      try {
        if (mode === "transport-failed") reach.reportConnectFailure();
        await vi.advanceTimersByTimeAsync(0);
        expect(observer.getCurrentResult().fetchStatus).toBe(mode === "paused" ? "paused" : "idle");
        expect(observer.getCurrentResult().isError).toBe(mode === "transport-failed");
        expect(queryFn).toHaveBeenCalledTimes(mode === "paused" ? 0 : 1);
        expect(getSyncStatus()).toEqual({ status: "disconnected", reason: "offline" });
        probe.setHealthy(true);
        reach.probeNow();
        await vi.advanceTimersByTimeAsync(0);
        expect(reach.isReachable()).toBe(true);
        expect(observer.getCurrentResult().data).toBe("cached");
        expect(observer.getCurrentResult().fetchStatus).toBe("fetching");
        expect(getSyncStatus()).toEqual({ status: "updating", reason: "syncing" });

        // A read that starts during ordinary work after the online transition
        // must not extend the edge's recovery epoch.
        const unrelated = Promise.withResolvers<string>();
        const ordinaryRead = queryClient.query({
          queryKey: ["ordinary"],
          queryFn: () => unrelated.promise,
        });
        release.resolve("fresh");
        await vi.advanceTimersByTimeAsync(0);
        expect(observer.getCurrentResult().data).toBe("fresh");
        expect(getSyncStatus()).toEqual({ status: "live", reason: null });
        unrelated.resolve("background");
        await ordinaryRead;
      } finally {
        unsubscribe();
        stopRecovery();
        user.dispose();
        task.dispose();
        queryClient.unmount();
        queryClient.clear();
        reach.dispose();
      }
    },
  );

  it("pauses React Query while unreachable and resumes after a probe answers", async () => {
    const probe = probes();
    const reach = new ServerReachability({ fetch: probe.fetchProbe, baseMs: 5, maxMs: 5 });
    const queryClient = gatedClient(reach);
    let down = true;
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(down ? proxy503() : ok({ answered: true })),
    );
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: ["paused"],
      queryFn: () => search(client, "paused"),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().fetchStatus).toBe("paused");
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(probe.calls.length).toBeGreaterThan(1);

    down = false;
    probe.setHealthy(true);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ answered: true });
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    unsubscribe();
    queryClient.clear();
    reach.dispose();
  });

  it("refetches transport-failed retry:false queries once on recovery, without any socket", async () => {
    const probe = probes();
    const reach = new ServerReachability({ fetch: probe.fetchProbe, baseMs: 5, maxMs: 5 });
    const queryClient = gatedClient(reach);
    const unsubscribeRecovery = refetchTransportFailuresOnRecovery(queryClient);
    let down = false;
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const query = queryOf(requestUrlOf(input));
      if (query === "app-error") return Promise.resolve(appError(404, "NOT_FOUND"));
      if (query === "malformed") return Promise.resolve(new Response("{", { status: 200 }));
      if (down) return Promise.resolve(proxy503());
      return Promise.resolve(ok({ query: query ?? null }));
    });
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
    });
    const observe = (query: string) => {
      const observer = new QueryObserver(queryClient, {
        queryKey: [query],
        queryFn: () => search(client, query),
        retry: false,
      });
      return { observer, unsubscribe: observer.subscribe(() => undefined) };
    };
    const calls = (query: string) =>
      fetchImpl.mock.calls.filter(([input]) => queryOf(requestUrlOf(input)) === query).length;

    const appFailed = observe("app-error");
    const stale = observe("stale");
    const malformed = observe("malformed");
    await vi.waitFor(() => {
      expect(appFailed.observer.getCurrentResult().status).toBe("error");
      expect(stale.observer.getCurrentResult().status).toBe("success");
      expect(malformed.observer.getCurrentResult().status).toBe("error");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A transport failure with no outage in between is not retried, so it cannot loop.
    expect(calls("malformed")).toBe(1);
    expect(reach.isReachable()).toBe(true);
    down = true;
    const failed = observe("file-diff");
    await vi.waitFor(() => {
      expect(failed.observer.getCurrentResult().status).toBe("error");
    });
    expect(reach.isReachable()).toBe(false);

    down = false;
    probe.setHealthy(true);
    await vi.waitFor(() => {
      expect(failed.observer.getCurrentResult().data).toEqual({ query: "file-diff" });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls("file-diff")).toBe(2);
    expect(calls("app-error")).toBe(1);
    expect(calls("stale")).toBe(1);
    for (const { unsubscribe } of [appFailed, stale, malformed, failed]) unsubscribe();
    unsubscribeRecovery();
    queryClient.clear();
    reach.dispose();
  });

  /** A recovery-tracked client whose fetch answers per call number (1-based). */
  function recoveryHarness(answer: (call: number) => Promise<Response>) {
    const probe = probes();
    probe.setHealthy(true);
    const reach = new ServerReachability({ fetch: probe.fetchProbe, baseMs: 5, maxMs: 5 });
    const queryClient = gatedClient(reach);
    const unsubscribeRecovery = refetchTransportFailuresOnRecovery(queryClient);
    let calls = 0;
    const fetchImpl = vi.fn<typeof fetch>(() => answer(++calls));
    const client = createTRPCClient<AppRouter>({
      links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
    });
    const dispose = () => {
      unsubscribeRecovery();
      queryClient.clear();
      reach.dispose();
    };
    return { probe, reach, queryClient, fetchImpl, client, dispose };
  }
  const networkFailure = () => Promise.reject(new TypeError("Failed to fetch"));

  it("refetches a retry:false read once after a network failure whose immediate probe answers", async () => {
    const h = recoveryHarness((call) =>
      call === 1 ? networkFailure() : Promise.resolve(ok({ recovered: true })),
    );
    const observer = new QueryObserver(h.queryClient, {
      queryKey: ["short-outage"],
      queryFn: () => search(h.client, "short-outage"),
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ recovered: true });
    });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    unsubscribe();
    h.dispose();
  });

  it("recovers a read that keeps failing while the server answers only once, then leaves it in error", async () => {
    const h = recoveryHarness(networkFailure);
    const observer = new QueryObserver(h.queryClient, {
      queryKey: ["always-failing"],
      queryFn: () => search(h.client, "always-failing"),
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(h.fetchImpl).toHaveBeenCalledTimes(2);
      expect(observer.getCurrentResult().status).toBe("error");
      expect(observer.getCurrentResult().fetchStatus).toBe("idle");
      expect(h.reach.isReachable()).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().status).toBe("error");
    unsubscribe();
    h.dispose();
  });

  it("refetches a retrying read whose final attempt failed while the server was down once it recovers", async () => {
    let serverUp = false;
    const h = recoveryHarness((call) => {
      if (serverUp) return Promise.resolve(ok({ recovered: true }));
      // The last of the four attempts lands in an outage the probe confirms.
      if (call === 4) h.probe.setHealthy(false);
      return networkFailure();
    });
    const observer = new QueryObserver(h.queryClient, {
      queryKey: ["exhausted"],
      queryFn: () => search(h.client, "exhausted"),
      retry: 3,
      retryDelay: 0,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().status).toBe("error");
      expect(h.reach.isReachable()).toBe(false);
    });
    expect(h.fetchImpl).toHaveBeenCalledTimes(4);

    serverUp = true;
    h.probe.setHealthy(true);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ recovered: true });
    });
    expect(h.fetchImpl).toHaveBeenCalledTimes(5);
    unsubscribe();
    h.dispose();
  });

  it("recovers the same read again in a later outage once it has succeeded", async () => {
    const h = recoveryHarness((call) =>
      call % 2 === 1 ? networkFailure() : Promise.resolve(ok({ call })),
    );
    const observer = new QueryObserver(h.queryClient, {
      queryKey: ["repeat-outage"],
      queryFn: () => search(h.client, "repeat-outage"),
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ call: 2 });
    });
    void observer.refetch().catch(() => undefined);
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().data).toEqual({ call: 4 });
    });
    expect(h.fetchImpl).toHaveBeenCalledTimes(4);
    unsubscribe();
    h.dispose();
  });

  it.each(["before", "after"] as const)(
    "refetches a retry:false read whose proxy error settles after a probe already restored online (recovery installed %s the read starts)",
    async (installed) => {
      const probe = probes();
      probe.setHealthy(true);
      const reach = new ServerReachability({ fetch: probe.fetchProbe });
      const queryClient = gatedClient(reach);
      let unsubscribeRecovery =
        installed === "before" ? refetchTransportFailuresOnRecovery(queryClient) : () => undefined;
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                body = controller;
              },
            }),
            { status: 503, headers: { "content-type": "text/plain" } },
          ),
        )
        .mockImplementation(() => Promise.resolve(ok({ recovered: true })));
      const client = createTRPCClient<AppRouter>({
        links: createAppTrpcLinks(url, fetchImpl, new Map(), reach),
      });
      const observer = new QueryObserver(queryClient, {
        queryKey: ["held-body"],
        queryFn: () => search(client, "held-body"),
        retry: false,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      // Providers installs recovery in a passive effect, after child observers may have started.
      if (installed === "after")
        unsubscribeRecovery = refetchTransportFailuresOnRecovery(queryClient);
      await vi.waitFor(() => {
        expect(probe.calls).toHaveLength(1);
        expect(reach.isReachable()).toBe(true);
      });
      expect(observer.getCurrentResult().status).toBe("pending");

      body.enqueue(new TextEncoder().encode("Service Unavailable"));
      body.close();
      await vi.waitFor(() => {
        expect(observer.getCurrentResult().data).toEqual({ recovered: true });
      });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      unsubscribe();
      unsubscribeRecovery();
      queryClient.clear();
      reach.dispose();
    },
  );
});

describe("onboarding request errors", () => {
  afterEach(() => vi.unstubAllGlobals());

  function reporter() {
    return { observeResponse: vi.fn(), observeNetworkFailure: vi.fn() };
  }
  it("reports a rejected raw fetch and classifies it as transport", async () => {
    const network = new TypeError("offline");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(network));
    const reachability = reporter();
    await expect(
      reachabilityFetch("/api/account/sign-up", {}, reachability),
    ).rejects.toBeInstanceOf(TransportError);
    expect(reachability.observeNetworkFailure).toHaveBeenCalledWith(network, undefined);
    expect(reachability.observeResponse).not.toHaveBeenCalled();
  });
  it("reports and classifies an unavailable proxy response", async () => {
    const response = new Response("Unavailable", { status: 503 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const reachability = reporter();
    await expect(
      reachabilityFetch("/api/account/bootstrap", {}, reachability),
    ).rejects.toBeInstanceOf(TransportError);
    expect(reachability.observeResponse).toHaveBeenCalledWith(response);
  });
  it("reports JSON application errors as responses and keeps their bodies", async () => {
    const response = Response.json({ message: "organization refused" }, { status: 500 });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const reachability = reporter();
    const result = await reachabilityFetch("/api/account/bootstrap", {}, reachability);
    expect(result.status).toBe(500);
    expect(await result.json()).toEqual({ message: "organization refused" });
    expect(reachability.observeResponse).toHaveBeenCalledWith(response);
  });
  it.each([new TransportError("offline"), new TRPCClientError("offline")])(
    "hides transport only inside the provider",
    (error) => {
      expect(isTransportError(error)).toBe(true);
      function Capture() {
        return createElement("p", null, useRequestErrorMessage()(error));
      }
      expect(renderToStaticMarkup(createElement(Capture))).toContain("offline");
      expect(
        renderToStaticMarkup(createElement(HideTransportErrors, null, createElement(Capture))),
      ).not.toContain("offline");
    },
  );
  it("preserves shaped application errors in onboarding", () => {
    const failure = new TRPCClientError("organization refused", {
      result: {
        error: {
          code: -32603,
          message: "organization refused",
          data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
        },
      },
    });
    expect(isTransportError(failure)).toBe(false);
    function Capture() {
      return createElement("p", null, useRequestErrorMessage()(failure));
    }
    expect(
      renderToStaticMarkup(createElement(HideTransportErrors, null, createElement(Capture))),
    ).toContain("organization refused");
  });
});
