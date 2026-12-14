import { clientCacheGeneration, isClientCacheGeneration } from "@/lib/client-cache/generation";
import { registerSyncSource } from "@/lib/sync-status";
import { onlineManager, type Query, type QueryClient } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";

/** First delay between health probes after the immediate one; it doubles per failure. */
export const SERVER_PROBE_BASE_MS = 2_000;
/** Longest delay between health probes. */
export const SERVER_PROBE_MAX_MS = 10_000;
/** A probe still unanswered after this long is aborted and counts as a failure. */
export const SERVER_PROBE_TIMEOUT_MS = 5_000;

/** What transports report and what WebSocket channels gate their reconnects on. */
export interface ServerReachabilityReporter {
  observeResponse(response: Pick<Response, "status" | "headers">): void;
  observeNetworkFailure(error: Error | null, signal?: AbortSignal | null): void;
}

export interface ServerReachabilityGate {
  isReachable(): boolean;
  /** Called with every reachability change. Returns the unsubscribe. */
  subscribe(listener: (reachable: boolean) => void): () => void;
  /** A socket closed before it ever opened: the handshake could not reach the server. */
  reportConnectFailure(): void;
}

export interface ServerReachabilityOptions {
  fetch?: (url: string, init: RequestInit) => Promise<Pick<Response, "ok">>;
  setTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  probeUrl?: string;
  baseMs?: number;
  maxMs?: number;
  timeoutMs?: number;
}

/**
 * A proxy answering for a server that is down: a gateway status without the
 * app's JSON body. The app's own 503s (tRPC `SERVICE_UNAVAILABLE`, `busy`) are
 * JSON and prove the server is up.
 */
export function isServerUnavailableResponse(response: Pick<Response, "status" | "headers">) {
  if (response.status !== 502 && response.status !== 503 && response.status !== 504) return false;
  const contentType = response.headers.get("content-type") ?? "";
  return !contentType.toLowerCase().includes("application/json");
}

/** A raw HTTP operation that could not reach the app server. */
export class TransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransportError";
  }
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- classifies arbitrary thrown values.
export function isTransportError(error: unknown): boolean {
  return error instanceof TransportError || (error instanceof TRPCClientError && !error.shape);
}

/** Report raw HTTP requests to the same reachability gate as tRPC. */
export async function reachabilityFetch(
  input: string,
  init?: RequestInit,
  reporter: ServerReachabilityReporter | null = browserServerReachability(),
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (cause) {
    reporter?.observeNetworkFailure(cause instanceof Error ? cause : null, init?.signal);
    throw new TransportError("Couldn't complete the request. Please try again shortly.", { cause });
  }
  reporter?.observeResponse(response);
  if (isServerUnavailableResponse(response)) {
    throw new TransportError("Couldn't complete the request. Please try again shortly.");
  }
  return response;
}

function isAbort(error: Error | null, signal?: AbortSignal | null): boolean {
  if (signal?.aborted) return true;
  return error?.name === "AbortError";
}

/**
 * Whether the app server answers. Transports report every response and
 * failure; a proxy gateway error or a network failure marks the server
 * unreachable, and `/api/health` is then probed (immediately, then with a
 * doubling delay up to `maxMs`) until it answers OK. Any real server response
 * marks it reachable again.
 */
export class ServerReachability implements ServerReachabilityReporter, ServerReachabilityGate {
  private reachable = true;
  private readonly listeners = new Set<(reachable: boolean) => void>();
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private probe: AbortController | null = null;
  private disposed = false;
  private readonly fetchImpl: NonNullable<ServerReachabilityOptions["fetch"]>;
  private readonly setTimer: NonNullable<ServerReachabilityOptions["setTimeout"]>;
  private readonly clearTimer: NonNullable<ServerReachabilityOptions["clearTimeout"]>;
  private readonly probeUrl: string;
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly timeoutMs: number;

  constructor(options: ServerReachabilityOptions = {}) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.setTimer = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      options.clearTimeout ??
      ((timer) => {
        clearTimeout(timer);
      });
    this.probeUrl = options.probeUrl ?? "/api/health";
    this.baseMs = options.baseMs ?? SERVER_PROBE_BASE_MS;
    this.maxMs = options.maxMs ?? SERVER_PROBE_MAX_MS;
    this.timeoutMs = options.timeoutMs ?? SERVER_PROBE_TIMEOUT_MS;
  }

  isReachable = (): boolean => this.reachable;

  subscribe = (listener: (reachable: boolean) => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  observeResponse = (response: Pick<Response, "status" | "headers">): void => {
    if (isServerUnavailableResponse(response)) this.markUnreachable();
    else this.markReachable();
  };

  observeNetworkFailure = (error: Error | null, signal?: AbortSignal | null): void => {
    if (isAbort(error, signal)) return;
    this.markUnreachable();
  };

  reportConnectFailure = (): void => {
    this.markUnreachable();
  };

  /** Probe now unless one is in flight; a no-op while reachable. */
  probeNow = (): void => {
    if (this.disposed || this.reachable || this.probe) return;
    this.clearScheduled();
    const controller = new AbortController();
    this.probe = controller;
    const deadline = this.setTimer(() => {
      controller.abort();
    }, this.timeoutMs);
    void this.fetchImpl(this.probeUrl, {
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    })
      .then(
        (response) => response.ok,
        () => false,
      )
      .then((ok) => {
        this.clearTimer(deadline);
        if (this.probe !== controller) return;
        this.probe = null;
        if (this.disposed) return;
        if (ok) this.markReachable();
        else if (!this.reachable) this.schedule();
      });
  };

  dispose(): void {
    this.disposed = true;
    this.clearScheduled();
    this.probe?.abort();
    this.probe = null;
    this.listeners.clear();
  }

  private markUnreachable(): void {
    if (this.disposed || !this.reachable) return;
    this.reachable = false;
    this.failures = 0;
    this.emit();
    this.probeNow();
  }

  private markReachable(): void {
    if (this.disposed || this.reachable) return;
    this.reachable = true;
    this.failures = 0;
    this.clearScheduled();
    this.probe?.abort();
    this.probe = null;
    this.emit();
  }

  private schedule(): void {
    this.clearScheduled();
    const delay = Math.min(this.baseMs * 2 ** this.failures, this.maxMs);
    this.failures += 1;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.probeNow();
    }, delay);
  }

  private clearScheduled(): void {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.reachable);
  }
}

let browserInstance: ServerReachability | null = null;

/** The browser's shared instance; null on the server. */
export function browserServerReachability(): ServerReachability | null {
  if (typeof window === "undefined") return null;
  browserInstance ??= new ServerReachability();
  return browserInstance;
}

let gateInstalled = false;

/**
 * Makes React Query's online state `navigator.onLine && server reachable`, so
 * queries, their retries and mutations pause while the server is down and
 * resume once a probe answers. Idempotent; a no-op on the server.
 */
export function installServerReachabilityGate(): void {
  const reachability = browserServerReachability();
  if (!reachability || gateInstalled) return;
  gateInstalled = true;
  onlineManager.setEventListener((setOnline) => {
    const update = () => {
      setOnline(navigator.onLine && reachability.isReachable());
    };
    const onOnline = () => {
      reachability.probeNow();
      update();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") reachability.probeNow();
    };
    const unsubscribe = reachability.subscribe(update);
    window.addEventListener("online", onOnline, false);
    window.addEventListener("offline", update, false);
    document.addEventListener("visibilitychange", onVisibility, false);
    return () => {
      unsubscribe();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", update);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  });
}

/** Resolves once React Query considers the app online. */
export function whenOnline(): Promise<void> {
  if (onlineManager.isOnline()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = onlineManager.subscribe((online) => {
      if (!online) return;
      unsubscribe();
      resolve();
    });
  });
}

/** Calls `listener` on every transition to online. Returns the unsubscribe. */
export function subscribeOnline(listener: () => void): () => void {
  return onlineManager.subscribe((online) => {
    if (online) listener();
  });
}

function isTransportFailure(query: Query): boolean {
  const { status, error } = query.state;
  return status === "error" && error instanceof TRPCClientError && !error.shape;
}

/**
 * Refetches, once per recovery, active queries that failed on a transport
 * error (no tRPC error shape). `retry: false` reads that failed while the
 * server was down have no paused retry to continue, and a socket that survived
 * the outage triggers no resync. Application errors stay as they are.
 *
 * Each online transition starts a recovery epoch and refetches every such query
 * already in error. A request that started before the transition can settle
 * after it: the proxy's status is reported before its body is read, so a probe
 * may restore online while the read is still pending. Such a query is
 * refetched when its error lands. A transport failure from a request started
 * within the current epoch (a malformed body while online) is not.
 *
 * A query is recovered at most once per failure streak: its mark clears only
 * when it succeeds or leaves the cache. A read that keeps failing at transport
 * level while `/api/health` answers starts an outage with each failure, and each
 * outage ends with a recovery; the mark keeps that from refetching it forever,
 * so its error settles and its Retry shows. Returns the unsubscribe.
 */
export function refetchTransportFailuresOnRecovery(
  queryClient: QueryClient,
  onOnline: (listener: () => void) => () => void = subscribeOnline,
): () => void {
  let epoch = 0;
  let generation = clientCacheGeneration();
  let sync = registerSyncSource("reachability");
  const track = (work: Promise<void>) => {
    const current = clientCacheGeneration();
    if (generation !== current) {
      generation = current;
      sync.dispose();
      sync = registerSyncSource("reachability");
    }
    void sync.track(work);
  };
  /** Recovery epoch each query's latest request started in, by query hash. */
  const startedIn = new Map<string, number>();
  /** Queries recovery already refetched since their last success, by query hash. */
  const recovered = new Set<string>();
  const refetch = (predicate: (query: Query) => boolean) => {
    const queries = queryClient.getQueryCache().findAll({
      type: "active",
      predicate: (query) => !recovered.has(query.queryHash) && predicate(query),
    });
    if (queries.length === 0) return;
    const requested = new Set(queries);
    for (const query of requested) recovered.add(query.queryHash);
    const work = queryClient
      .refetchQueries({ predicate: (query) => requested.has(query) }, { cancelRefetch: false })
      .catch(() => undefined);
    track(work);
  };
  const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
    const hash = event.query.queryHash;
    if (event.type === "removed") {
      startedIn.delete(hash);
      recovered.delete(hash);
      return;
    }
    if (event.type !== "updated") return;
    if (event.action.type === "success") {
      recovered.delete(hash);
      return;
    }
    if (event.action.type === "fetch") {
      startedIn.set(hash, epoch);
      return;
    }
    if (event.action.type !== "error") return;
    const state = event.query.state;
    const error: Error | null = state.error instanceof Error ? state.error : null;
    const transportFailure =
      state.status === "error" && error instanceof TRPCClientError && !error.shape;
    const started = startedIn.get(hash);
    if (!transportFailure || started === undefined || started >= epoch) return;
    if (!onlineManager.isOnline()) return;
    startedIn.set(hash, epoch);
    // Outside the cache's notification pass.
    const failedGeneration = clientCacheGeneration();
    queueMicrotask(() => {
      if (!isClientCacheGeneration(failedGeneration)) return;
      refetch((candidate) => candidate.queryHash === hash && isTransportFailure(candidate));
    });
  });
  // Requests already in flight when tracking starts (a child observer can fetch
  // before this is installed) belong to the current epoch.
  for (const query of queryClient.getQueryCache().getAll())
    if (query.state.fetchStatus !== "idle") startedIn.set(query.queryHash, epoch);
  const unsubscribeOnline = onOnline(() => {
    epoch += 1;
    // Capture the active queries whose retries are paused at recovery.
    const paused = queryClient.getQueryCache().findAll({ type: "active", fetchStatus: "paused" });
    if (paused.length > 0) {
      track(
        Promise.allSettled(paused.map((query) => Promise.resolve(query.promise))).then(
          () => undefined,
        ),
      );
    }
    refetch(isTransportFailure);
  });
  return () => {
    unsubscribeCache();
    unsubscribeOnline();
    sync.dispose();
  };
}
