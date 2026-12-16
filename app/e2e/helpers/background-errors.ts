import { expect, type ConsoleMessage, type Page, type Response } from "@playwright/test";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function trpcErrorDetails(value: JsonValue): string[] {
  if (Array.isArray(value)) return value.flatMap(trpcErrorDetails);
  if (value == null || typeof value !== "object") return [];

  const error = value.error;
  if (error == null || typeof error !== "object") return [];

  const json = Array.isArray(error) ? null : error.json;
  const jsonRecord =
    json != null && typeof json === "object" && !Array.isArray(json) ? json : error;
  if (Array.isArray(jsonRecord)) return [];
  const data = jsonRecord.data;
  const dataRecord = data != null && typeof data === "object" && !Array.isArray(data) ? data : {};
  const code = typeof dataRecord.code === "string" ? dataRecord.code : "UNKNOWN";
  const message =
    typeof jsonRecord.message === "string" ? jsonRecord.message : "Unknown tRPC error";
  return [`${code}: ${message}`];
}

/**
 * tRPC batches return HTTP 207 when only part of the batch failed. Checking
 * only `status >= 400` therefore misses the most common background-query
 * failure shape. Keep this parser exported so its negative cases stay pinned
 * without booting a browser.
 */
export function describeTrpcResponseFailures(input: {
  status: number;
  url: string;
  body: string;
}): string[] {
  const failures: string[] = [];
  if (input.status === 207 || input.status >= 400) {
    failures.push(`tRPC ${String(input.status)}: ${input.url}`);
  }

  try {
    const body = JSON.parse(input.body) as JsonValue;
    for (const detail of trpcErrorDetails(body)) {
      failures.push(`tRPC error ${detail}: ${input.url}`);
    }
  } catch {
    // A non-JSON success body is irrelevant. An error status was recorded
    // above even when an intermediary replaced the tRPC JSON response.
  }
  return failures;
}

/**
 * Chromium aborts in-flight requests when a host network interface changes
 * (another container's veth coming up on a shared host) and logs them from
 * its network stack.
 */
export function isChromiumNetworkChange(message: { type: string; text: string }): boolean {
  return (
    message.type === "error" &&
    /^Failed to load resource: net::ERR_NETWORK_CHANGED$/.test(message.text)
  );
}

/**
 * Makes browser-side failures part of the test result. Task chat specs use
 * repo-less projects unless repository behavior is under test, so the UI may
 * ask for an empty file list but cannot turn fixture credentials into provider
 * traffic.
 */
export function captureBackgroundErrors(page: Page): {
  expectNone: () => Promise<void>;
  expectOnly: (expected: readonly RegExp[]) => Promise<void>;
  /** Every diagnostic matches one of `allowed`: the failures the test provoked on purpose. */
  expectAllowed: (allowed: readonly RegExp[]) => Promise<void>;
  dispose: () => void;
} {
  const errors: string[] = [];
  const pendingResponses: Promise<void>[] = [];

  const onConsole = (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    if (isChromiumNetworkChange({ type: message.type(), text: message.text() })) return;
    errors.push(`console: ${message.text()}`);
  };
  const onPageError = (error: Error) => {
    errors.push(`pageerror: ${error.message}`);
  };
  const onResponse = (response: Response) => {
    const url = response.url();
    if (!url.includes("/api/trpc/")) return;
    const status = response.status();
    // Record transport failures before reading the body. Playwright can leave
    // a response body pending when a page or request is torn down, and a
    // diagnostic hook must never hold the whole serial suite open for it.
    errors.push(...describeTrpcResponseFailures({ status, url, body: "" }));
    pendingResponses.push(
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        void response.text().then(
          (body) => {
            clearTimeout(timer);
            errors.push(...describeTrpcResponseFailures({ status: 200, url, body }));
            resolve();
          },
          () => {
            clearTimeout(timer);
            resolve();
          },
        );
      }),
    );
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);

  async function settledErrors(): Promise<string[]> {
    await page.waitForTimeout(250);
    await Promise.all([...pendingResponses]);
    return errors;
  }

  return {
    expectNone: async () => {
      expect(await settledErrors()).toEqual([]);
    },
    expectOnly: async (expected) => {
      const unmatched = [...(await settledErrors())];
      for (const pattern of expected) {
        const index = unmatched.findIndex((entry) => pattern.test(entry));
        expect(
          index,
          `missing expected browser diagnostic ${String(pattern)}`,
        ).toBeGreaterThanOrEqual(0);
        unmatched.splice(index, 1);
      }
      expect(unmatched).toEqual([]);
    },
    expectAllowed: async (allowed) => {
      const unexpected = (await settledErrors()).filter(
        (entry) => !allowed.some((pattern) => pattern.test(entry)),
      );
      expect(unexpected).toEqual([]);
    },
    dispose: () => {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("response", onResponse);
    },
  };
}
