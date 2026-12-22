import { hashKey } from "@tanstack/react-query";
import { httpBatchLink, httpLink, splitLink, TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable, type inferObservableValue, type Observer } from "@trpc/server/observable";
import superjson from "superjson";
import type { AppRouter } from "@/server/trpc/router";
import {
  browserServerReachability,
  type ServerReachabilityReporter,
} from "@/lib/server-reachability";

/** Application errors and cancellation keep their meaning; transport details stay in the cause. */
const requestErrorLink: TRPCLink<AppRouter> =
  () =>
  ({ next, op }) =>
    observable((observer) =>
      next(op).subscribe({
        next: (value) => {
          observer.next(value);
        },
        error: (error) => {
          if (error.shape || op.signal?.aborted || error.cause?.name === "AbortError") {
            observer.error(error);
            return;
          }
          observer.error(
            new TRPCClientError<AppRouter>(
              "Couldn't complete the request. Please try again shortly.",
              { cause: error, meta: error.meta },
            ),
          );
        },
        complete: () => {
          observer.complete();
        },
      }),
    );

type AppOperationLink = ReturnType<TRPCLink<AppRouter>>;
type AppOperation = Parameters<AppOperationLink>[0]["op"];
type AppObserver = Observer<
  inferObservableValue<ReturnType<AppOperationLink>>,
  TRPCClientError<AppRouter>
>;

/** Consumers of one HTTP request for a query key. */
interface QueryFlight {
  /** The op the request is sent as: the first member's. */
  readonly op: AppOperation;
  readonly members: Map<AppObserver, () => void>;
  /** Replaces the members' own signals on the request; aborts once all left. */
  readonly controller: AbortController;
  started: boolean;
}

interface QueryKeyFlights {
  flight: QueryFlight | null;
  /** Ops that arrived during `flight`; they share one request after it. */
  trailing: QueryFlight | null;
}

/** In-flight requests by query key. */
export type QueryFlightRegistry = Map<string, QueryKeyFlights>;

const browserQueryFlights: QueryFlightRegistry = new Map();

/** The error a member gets when its own signal aborts: the signal's reason when it is one. */
function abortedError(signal: AbortSignal | null | undefined): TRPCClientError<AppRouter> {
  const reason: Error =
    signal?.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  return TRPCClientError.from<AppRouter>(reason);
}

function queryKeyOf(op: AppOperation): string | null {
  try {
    return hashKey([op.path, op.input]);
  } catch {
    return null;
  }
}

/**
 * At most one HTTP request per identical query (same procedure and input).
 *
 * React Query's `cancelRefetch` (the default for invalidate/refetch/reset)
 * drops an in-flight fetch without aborting it and starts an identical one,
 * so identical requests would overlap. Here an identical query that arrives
 * while one is in flight waits for that request to settle, then goes out
 * fresh: it never takes a result computed before it was asked. Every query
 * that arrives during one flight shares the single request sent after it.
 *
 * A flight ends only when the transport settles it, never when its consumers
 * leave: `httpBatchLink` keeps fetching while any op in the batch still wants
 * it, so a key whose consumers aborted is still on the wire until then. When
 * every consumer has left, the flight's own signal aborts, which is what
 * cancels an unbatched request or a batch nobody else holds.
 */
function serialQueryLink(flights: QueryFlightRegistry): TRPCLink<AppRouter> {
  return () =>
    ({ next, op }) => {
      if (op.type !== "query") return next(op);
      const key = queryKeyOf(op);
      if (key === null) return next(op);

      const start = (entry: QueryKeyFlights, flight: QueryFlight) => {
        flight.started = true;
        entry.flight = flight;
        let settled = false;
        const finish = (deliver: (member: AppObserver) => void) => {
          if (settled) return;
          settled = true;
          const members = [...flight.members.keys()];
          for (const detach of flight.members.values()) detach();
          flight.members.clear();
          for (const member of members) deliver(member);
          entry.flight = null;
          const trailing = entry.trailing;
          entry.trailing = null;
          if (trailing && trailing.members.size > 0) start(entry, trailing);
          else if (flights.get(key) === entry) flights.delete(key);
        };
        next({ ...flight.op, signal: flight.controller.signal }).subscribe({
          next: (value) => {
            for (const member of flight.members.keys()) member.next(value);
          },
          error: (error) => {
            finish((member) => {
              member.error(error);
            });
          },
          complete: () => {
            finish((member) => {
              member.complete();
            });
          },
        });
      };

      return observable<
        inferObservableValue<ReturnType<AppOperationLink>>,
        TRPCClientError<AppRouter>
      >((observer) => {
        let entry = flights.get(key);
        if (!entry) {
          entry = { flight: null, trailing: null };
          flights.set(key, entry);
        }
        const keyFlights = entry;
        const newFlight = (): QueryFlight => ({
          op,
          members: new Map(),
          controller: new AbortController(),
          started: false,
        });
        const flight =
          keyFlights.flight === null ? newFlight() : (keyFlights.trailing ??= newFlight());

        const leave = () => {
          const detach = flight.members.get(observer);
          if (!detach) return false;
          detach();
          flight.members.delete(observer);
          if (flight.members.size > 0) return true;
          if (flight.started) {
            flight.controller.abort();
          } else if (keyFlights.trailing === flight) {
            keyFlights.trailing = null;
            if (keyFlights.flight === null && flights.get(key) === keyFlights) flights.delete(key);
          }
          return true;
        };
        const onAbort = () => {
          if (leave()) observer.error(abortedError(op.signal));
        };
        flight.members.set(observer, () => op.signal?.removeEventListener("abort", onAbort));
        op.signal?.addEventListener("abort", onAbort);

        if (op.signal?.aborted) onAbort();
        else if (keyFlights.flight === null) start(keyFlights, flight);

        return () => {
          leave();
        };
      });
    };
}

/**
 * Longest URL a batched GET may have. The request line counts against the
 * server's and proxy's header budget (16KB on Node), shared with cookies, so a
 * reconnect batch of hundreds of reads must split instead of answering 431.
 */
export const MAX_BATCH_URL_LENGTH = 6000;

/**
 * The URL `httpBatchLink` would build for `op` alone, as tRPC's `getUrl` does.
 * The batch loader rejects a singleton over `maxURLLength` before sending it.
 */
function singletonBatchUrlLength(url: string, op: AppOperation): number {
  if (op.type !== "query") return 0;
  const input = encodeURIComponent(JSON.stringify({ 0: superjson.serialize(op.input) }));
  return `${url.replace(/\/$/, "")}/${op.path}?batch=1&input=${input}`.length;
}

/** `fetchImpl` (or the global fetch) reporting each outcome to `reachability`. */
function observedFetch(
  fetchImpl: typeof fetch | undefined,
  reachability: ServerReachabilityReporter,
): typeof fetch {
  return async (input, init) => {
    try {
      const response = await (fetchImpl ?? fetch)(input, init);
      reachability.observeResponse(response);
      return response;
    } catch (error) {
      reachability.observeNetworkFailure(error instanceof Error ? error : null, init?.signal);
      throw error;
    }
  };
}

/**
 * The app's tRPC transport. `search.*` goes out unbatched: tRPC aborts a
 * batched HTTP request only once every operation in it aborts, so a superseded
 * palette search that shared a batch with e.g. `project.list` would keep
 * running. On its own request, the search's abort signal cancels it.
 *
 * `task.snapshot` goes out unbatched too. A batch answers only when its slowest
 * operation does, and the task page picks its setup or chat layout from the
 * snapshot, so it must not wait behind `task.agentSlice` and the other slices.
 *
 * Reference target resolution is isolated so Retry can cancel a hung lookup
 * without waiting for unrelated readers in its batch.
 *
 * `project.checkBranchExists` goes out unbatched as well: it waits on the
 * forge through a runtime, and the task page's slices, requested in the same
 * tick once the repository setup is cached, must not wait behind it.
 *
 * Each historical branch or commit open travels alone: the server answers
 * null to any HTTP request carrying more than one operation, so an explicit
 * branch open must never share a batch with a mutation sent in the same tick.
 *
 * Batches split at `MAX_BATCH_URL_LENGTH`. A query too long to fit even alone
 * goes out unbatched, because the batch loader would reject it unsent.
 *
 * Identical queries never overlap (`serialQueryLink`). In the browser every
 * client shares one registry, so the React client and `trpcVanillaClient`
 * serialize against each other. On the server each call gets its own, so
 * nothing is shared across SSR requests.
 *
 * Every HTTP response and failure goes to `reachability` (the browser's shared
 * instance by default, none on the server). It sees the status before tRPC
 * parses the body: a proxy's `503 text/plain` fails JSON parsing, and the
 * error link then gets no response metadata.
 */
export function createAppTrpcLinks(
  url: string,
  fetchImpl?: typeof fetch,
  queryFlights: QueryFlightRegistry = typeof window === "undefined"
    ? new Map()
    : browserQueryFlights,
  reachability: ServerReachabilityReporter | null = browserServerReachability(),
): TRPCLink<AppRouter>[] {
  const transport = reachability ? observedFetch(fetchImpl, reachability) : fetchImpl;
  const options = { url, transformer: superjson, ...(transport ? { fetch: transport } : {}) };
  return [
    requestErrorLink,
    serialQueryLink(queryFlights),
    splitLink({
      condition: (op) =>
        op.path.startsWith("search.") ||
        op.path === "mention.forgeItems" ||
        op.path === "task.snapshot" ||
        op.path === "task.getValidationTarget" ||
        op.path === "project.checkBranchExists" ||
        op.path === "task.resolveHistoricalBranchLink" ||
        op.path === "task.resolveHistoricalCommitLink" ||
        singletonBatchUrlLength(url, op) > MAX_BATCH_URL_LENGTH,
      true: httpLink(options),
      false: httpBatchLink({ ...options, maxURLLength: MAX_BATCH_URL_LENGTH }),
    }),
  ];
}
