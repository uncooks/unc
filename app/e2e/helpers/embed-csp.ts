import type { Page } from "@playwright/test";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

/** Record every CSP violation the page reports, from before its first script. */
export async function recordCspViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__cspViolations?.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

export async function cspViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => window.__cspViolations ?? []);
}

/** Inline `<script>` and every `<style>` on the page, with their nonces. */
export async function inlineNonces(page: Page): Promise<{ tag: string; nonce: string }[]> {
  return page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLScriptElement>("script:not([src])"),
      ...document.querySelectorAll<HTMLStyleElement>("style"),
    ].map((element) => ({ tag: element.tagName, nonce: element.nonce })),
  );
}

/** The request nonce from an embed response's CSP. */
export function cspNonce(csp: string): string {
  return /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1] ?? "";
}
