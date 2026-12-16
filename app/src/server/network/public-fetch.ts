import { lookup } from "node:dns/promises";
import { isIP, type BlockList } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { pinnedLookup } from "./public-address";
import { assertForgeHostAddressesAllowed, type PrivateForgeHosts } from "./private-forge-hosts";

export type SendFence = (send: () => void) => Promise<void>;

/** Initiate under the caller's locks, await the response after release. */
export async function fencedSend<T>(fence: SendFence, start: () => Promise<T>): Promise<T> {
  let response: Promise<T> | undefined;
  await fence(() => {
    if (response) throw new Error("Duplicate dispatch");
    response = start();
    // A fast rejection may precede the transaction commit.
    void response.catch(() => undefined);
  });
  if (!response) throw new Error("Dispatch refused");
  return response;
}

/** Fetch can redispatch a reusable POST body on HTTP 421, even with manual redirects. */
class SingleDispatchAgent extends Agent {
  private sent = false;

  override dispatch(...args: Parameters<Agent["dispatch"]>): boolean {
    if (this.sent) throw new Error("Request replay refused");
    this.sent = true;
    return super.dispatch(...args);
  }
}

export interface PublicFetchOptions {
  sendFence?: SendFence;
  httpsOnly?: boolean;
  maxBodyBytes?: number;
  /** Includes DNS, connection, headers and response consumption through EOF. */
  totalDeadlineMs?: number;
  privateHostAllowlist?: PrivateForgeHosts;
  /** Absolute deny list, including for a host in privateHostAllowlist. */
  deniedCidrs?: BlockList;
}

export class BlockedDestinationError extends Error {
  constructor() {
    super("Destination must be an allowed HTTP(S) endpoint without credentials");
    this.name = "BlockedDestinationError";
  }
}

function requireDestinationUrl(value: string | URL, options: PublicFetchOptions): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BlockedDestinationError();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    (options.httpsOnly && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    !host
  ) {
    throw new BlockedDestinationError();
  }
  if (isIP(host)) checkAddresses(host, [host], options);
  return url;
}

export function requirePublicHttpUrl(
  value: string | URL,
  options: Pick<PublicFetchOptions, "httpsOnly"> = {},
): URL {
  return requireDestinationUrl(value, options);
}

export function isPublicHttpUrl(
  value: string,
  options: Pick<PublicFetchOptions, "httpsOnly"> = {},
): boolean {
  try {
    requirePublicHttpUrl(value, options);
    return true;
  } catch {
    return false;
  }
}

function checkAddresses(
  host: string,
  addresses: readonly string[],
  options: PublicFetchOptions,
): void {
  try {
    if (
      options.deniedCidrs &&
      addresses.some((ip) => options.deniedCidrs?.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4"))
    )
      throw new BlockedDestinationError();
    assertForgeHostAddressesAllowed(host, addresses, options.privateHostAllowlist ?? []);
  } catch {
    throw new BlockedDestinationError();
  }
}

/** Abort also bounds a resolver or test transport that does not implement signals. */
async function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void pending.catch(() => undefined);
    signal.throwIfAborted();
  }
  let onAbort: () => void = () => undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(new Error("Upstream request aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function resolveDestination(url: URL, signal: AbortSignal, options: PublicFetchOptions) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (family) return { address: host, family };
  const answers = await abortable(lookup(host, { all: true }), signal);
  checkAddresses(
    host,
    answers.map((answer) => answer.address),
    options,
  );
  const first = answers[0];
  if (!first) throw new BlockedDestinationError();
  return first;
}

function positiveLimit(value: number | undefined): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("Invalid upstream request limit");
  }
}

/** DNS admission and socket pinning apply to each request, including every OAuth phase. */
export const publicFetch = (async (
  input: Parameters<FetchLike>[0],
  init?: Parameters<FetchLike>[1],
  options: PublicFetchOptions = {},
): Promise<Response> => {
  positiveLimit(options.totalDeadlineMs);
  positiveLimit(options.maxBodyBytes);
  const url = requireDestinationUrl(input, options);
  const deadline = new AbortController();
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal;
  const timeout = setTimeout(() => {
    deadline.abort();
  }, options.totalDeadlineMs ?? 10_000);
  let agent: Agent | undefined;
  let abortBody: (() => void) | undefined;
  const dispose = () => {
    void agent?.destroy().catch(() => undefined);
  };
  const onAbort = () => {
    dispose();
    abortBody?.();
  };
  const cleanup = () => {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    dispose();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const pinned = await resolveDestination(url, signal, options);
    signal.throwIfAborted();
    const Transport = options.sendFence ? SingleDispatchAgent : Agent;
    agent = new Transport({
      connect: { lookup: pinnedLookup(pinned.address, pinned.family), timeout: 10_000 },
      bodyTimeout: 0,
    });
    const request = new Request(url, init);
    request.headers.set("host", url.host);
    const bodyBytes = request.body ? await abortable(request.arrayBuffer(), signal) : undefined;
    const dispatch = () => {
      signal.throwIfAborted();
      return undiciFetch(url, {
        method: request.method,
        headers: [...request.headers],
        body: bodyBytes,
        signal,
        redirect: "manual",
        dispatcher: agent,
      });
    };
    const response = await abortable(
      options.sendFence ? fencedSend(options.sendFence, dispatch) : dispatch(),
      signal,
    );
    if (options.totalDeadlineMs === undefined) clearTimeout(timeout);
    const contentLength = response.headers.get("content-length");
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => undefined);
      throw new BlockedDestinationError();
    }
    if (
      options.maxBodyBytes !== undefined &&
      contentLength !== null &&
      /^\d+$/.test(contentLength) &&
      Number(contentLength) > options.maxBodyBytes
    ) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error("Upstream response body exceeds limit");
    }
    if (!response.body) {
      cleanup();
      return new Response(null, { status: response.status, headers: [...response.headers] });
    }
    const reader = response.body.getReader();
    let finished = false;
    let bytes = 0;
    void agent.close().catch(() => undefined);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        abortBody = () => {
          if (finished) return;
          finished = true;
          void reader.cancel().catch(() => undefined);
          controller.error(new Error("Upstream request timed out or aborted"));
          cleanup();
        };
        if (signal.aborted) abortBody();
      },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (finished) return;
          if (chunk.done) {
            finished = true;
            cleanup();
            controller.close();
          } else {
            if (!(chunk.value instanceof Uint8Array))
              throw new Error("Invalid upstream response chunk");
            bytes += chunk.value.byteLength;
            if (options.maxBodyBytes !== undefined && bytes > options.maxBodyBytes) {
              finished = true;
              void reader.cancel().catch(() => undefined);
              cleanup();
              controller.error(new Error("Upstream response body exceeds limit"));
            } else controller.enqueue(chunk.value);
          }
        } catch {
          cleanup();
          if (!finished) {
            finished = true;
            controller.error(new Error("Upstream response stream failed"));
          }
        }
      },
      async cancel(reason) {
        finished = true;
        try {
          await abortable(reader.cancel(reason), signal);
        } catch {
          throw new Error("Upstream response cancellation failed");
        } finally {
          cleanup();
        }
      },
    });
    return new Response(body, { status: response.status, headers: [...response.headers] });
  } catch (error) {
    cleanup();
    if (error instanceof BlockedDestinationError) throw error;
    throw new Error("Upstream endpoint request failed");
  }
}) satisfies FetchLike;
