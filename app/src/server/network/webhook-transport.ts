import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import type { ProviderAttemptOptions } from "@/server/integrations/provider-registry";
import { lookup } from "node:dns/promises";
import { context, trace } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { Agent, fetch as undiciFetch } from "undici";
import { isPrivateOrReservedIp, pinnedLookup } from "./public-address";

export class WebhookTransportError extends Error {
  constructor(readonly code: "ssrf_refused" | "not_sent" | "ambiguous") {
    super(code);
    this.name = "WebhookTransportError";
  }
}

interface WebhookFakeReceiver {
  loseNextResult: boolean;
  lost: number;
  calls: { body: string; idempotencyKey: string }[];
}
interface WebhookFakeState {
  enabled: boolean;
  receivers: Map<string, WebhookFakeReceiver>;
}

// Native server scheduler imports and bundled Next routes share one gated fixture.
const WEBHOOK_FAKE_STATE_KEY = Symbol.for("unc.webhook-transport-fake");
const webhookFakeHolder = globalThis as typeof globalThis & {
  [WEBHOOK_FAKE_STATE_KEY]?: WebhookFakeState;
};
const webhookFake = (webhookFakeHolder[WEBHOOK_FAKE_STATE_KEY] ??= {
  enabled: false,
  receivers: new Map<string, WebhookFakeReceiver>(),
});

/** Only the gated e2e router controls this fixture; production cannot activate it. */
export function setWebhookTransportFakeForE2e(enabled: boolean): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only webhook transport");
  webhookFake.enabled = enabled;
}
/** Exact fixture destination only; callers authenticate its persisted project relationship. */
export function webhookReceiverForE2e(url: URL, loseNextResult?: boolean) {
  if (!usesFakeTransport(url)) throw new Error("E2E-only webhook receiver");
  let receiver = webhookFake.receivers.get(url.href);
  if (!receiver) {
    receiver = { loseNextResult: false, lost: 0, calls: [] };
    webhookFake.receivers.set(url.href, receiver);
  }
  if (loseNextResult !== undefined) receiver.loseNextResult = loseNextResult;
  return {
    lost: receiver.lost,
    armed: receiver.loseNextResult,
    calls: receiver.calls.map((call) => ({ ...call })),
  };
}
function usesFakeTransport(url: URL): boolean {
  return e2eFixturesEnabled() && webhookFake.enabled && url.hostname.endsWith(".webhook.e2e.test");
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort = () => undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          reject(new Error("webhook_aborted"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** All DNS answers must be public; the returned address is the socket's only lookup result. */
export async function resolveWebhookAddress(url: URL, signal = AbortSignal.timeout(10_000)) {
  if (usesFakeTransport(url)) return { address: "93.184.216.34", family: 4 };
  try {
    const answers = await abortable(
      lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true }),
      signal,
    );
    if (answers.some((answer) => isPrivateOrReservedIp(answer.address)))
      throw new WebhookTransportError("ssrf_refused");
    const first = answers[0];
    if (!first) throw new WebhookTransportError("not_sent");
    return first;
  } catch (error) {
    if (error instanceof WebhookTransportError) throw error;
    throw new WebhookTransportError("not_sent");
  }
}

export type WebhookAddress = Awaited<ReturnType<typeof resolveWebhookAddress>>;
const CONNECT_FAILURES = new Set([
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);
function failedBeforeSend(error: Error | null): boolean {
  // Only connection establishment failures prove that no request bytes were sent.
  for (let depth = 0; depth < 5 && error && typeof error === "object"; depth++) {
    if ("code" in error && typeof error.code === "string" && CONNECT_FAILURES.has(error.code))
      return true;
    error = error.cause instanceof Error ? error.cause : null;
  }
  return false;
}

/** Fixed-error, pinned POST transport. Never logs URL, body, headers, or raw network exceptions. */
export async function postPinnedWebhook(input: {
  url: URL;
  address: WebhookAddress;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  sensitive?: boolean;
  dispatch?: ProviderAttemptOptions["dispatch"];
}): Promise<{ status: number; retryAfter: string | null }> {
  if (input.signal.aborted) throw new WebhookTransportError("not_sent");
  if (usesFakeTransport(input.url)) {
    const receive = () => {
      input.signal.throwIfAborted();
      const receiver = webhookFake.receivers.get(input.url.href);
      if (receiver) {
        if (receiver.calls.length >= 512) throw new Error("E2E webhook receiver capacity");
        receiver.calls.push({
          body: input.body,
          idempotencyKey: input.headers["Idempotency-Key"] ?? "",
        });
        if (
          receiver.loseNextResult &&
          (JSON.parse(input.body) as { event?: string }).event === "result"
        ) {
          receiver.loseNextResult = false;
          receiver.lost++;
          throw new WebhookTransportError("ambiguous");
        }
      }
      return Promise.resolve({ status: 200, retryAfter: null });
    };
    return input.dispatch ? input.dispatch(receive) : receive();
  }
  const agent = new Agent({
    connect: { lookup: pinnedLookup(input.address.address, input.address.family), timeout: 10_000 },
  });
  const send = async () => {
    try {
      const request = () => {
        input.signal.throwIfAborted();
        return undiciFetch(input.url, {
          method: "POST",
          headers: input.headers,
          body: input.body,
          redirect: "manual",
          signal: input.signal,
          dispatcher: agent,
        });
      };
      const res = await abortable(
        input.dispatch ? input.dispatch(request) : request(),
        input.signal,
      );
      const retryAfter = res.headers.get("retry-after");
      if (res.status < 200 || res.status >= 300) {
        void res.body?.cancel().catch(() => undefined);
        return { status: res.status, retryAfter };
      }
      if (res.body) {
        const reader = res.body.getReader();
        let bytes = 0;
        for (;;) {
          const chunk = await abortable(reader.read(), input.signal);
          if (chunk.done) break;
          bytes += (chunk.value as Uint8Array).byteLength;
          if (bytes > 64 * 1024) {
            await abortable(reader.cancel(), input.signal);
            break;
          }
        }
      }
      return { status: res.status, retryAfter };
    } catch (error) {
      throw new WebhookTransportError(
        failedBeforeSend(error instanceof Error ? error : null) ? "not_sent" : "ambiguous",
      );
    } finally {
      if (input.signal.aborted) await agent.destroy().catch(() => undefined);
      else await agent.close().catch(() => undefined);
    }
  };
  if (!input.sensitive) return send();
  // Advanced HTTP instrumentation can capture arbitrary custom auth headers. Suppress
  // those child spans, retaining a fixed-metadata transport span for operations.
  return trace.getTracer("unc.outgoing-webhook").startActiveSpan(
    "outgoing_webhook.send",
    {
      attributes: { "unc.outgoing_webhook": true },
    },
    async (span) => {
      try {
        return await context.with(suppressTracing(context.active()), send);
      } finally {
        span.end();
      }
    },
  );
}
