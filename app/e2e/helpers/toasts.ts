import { type Page } from "@playwright/test";

/**
 * Makes sonner toasts non-interactive so they can't intercept pointer events on
 * elements behind them (the toaster is top-center and overlaps the settings tab
 * bar). Sonner pauses its auto-dismiss timer when the page isn't focused — which
 * it isn't under headless Playwright — so toasts otherwise linger and block
 * clicks. The injected style persists until the next full navigation, so call it
 * after reaching the page where toasts would interfere.
 */
export async function suppressToastPointerEvents(page: Page): Promise<void> {
  await page.addStyleTag({
    content: "[data-sonner-toaster],[data-sonner-toast]{pointer-events:none !important;}",
  });
}
