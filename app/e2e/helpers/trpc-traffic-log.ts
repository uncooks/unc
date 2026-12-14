import type { Page, Request, Response } from "@playwright/test";

/**
 * Logs `/api/trpc` requests and responses for E2E failures (probe, mutations, etc.).
 * Call `flush()` in afterEach and attach the string when the test did not pass.
 */
export function createTrpcTrafficLog(page: Page): {
  flush: () => Promise<string>;
  dispose: () => void;
} {
  const lines: string[] = [];
  const pending: Promise<void>[] = [];

  const onRequest = (req: Request) => {
    const url = req.url();
    if (!url.includes("/api/trpc")) return;
    lines.push(`→ ${req.method()} ${url}`);
    const body = req.postData();
    if (body) {
      lines.push(`  body: ${body.length > 2500 ? `${body.slice(0, 2500)}…` : body}`);
    }
  };

  const onResponse = (res: Response) => {
    const url = res.url();
    if (!url.includes("/api/trpc")) return;
    pending.push(
      (async () => {
        const status = res.status();
        let detail = "";
        if (status >= 400) {
          try {
            detail = await res.text();
          } catch {
            detail = "(unreadable body)";
          }
        }
        lines.push(
          `← ${String(status)} ${url}${detail ? `\n  body: ${detail.length > 2000 ? `${detail.slice(0, 2000)}…` : detail}` : ""}`,
        );
      })(),
    );
  };

  page.on("request", onRequest);
  page.on("response", onResponse);

  return {
    flush: async () => {
      await Promise.all(pending);
      return lines.join("\n\n");
    },
    dispose: () => {
      page.off("request", onRequest);
      page.off("response", onResponse);
    },
  };
}
