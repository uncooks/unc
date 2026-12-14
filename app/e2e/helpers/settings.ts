import { expect, type Page } from "@playwright/test";

/**
 * Creates a custom memory kind via the "Memory kinds" section on the project
 * settings → Memory tab. The caller must already be on the Memory tab.
 *
 * A fresh project only has the reserved `unc` kind, which `memory.list` hides
 * from the default (unfiltered) settings list — so a memory must be filed under
 * a custom kind to be visible. Kind names must match /^[a-z][a-z-]*$/.
 */
export async function createMemoryKind(
  page: Page,
  opts: { name: string; description: string },
): Promise<void> {
  await page.getByTestId("settings-add-kind").click();
  await page.getByTestId("settings-kind-name").fill(opts.name);
  await page.getByTestId("settings-kind-description").fill(opts.description);
  await page.getByTestId("settings-kind-submit").click();
  // Generous window: this browser-rendered success toast flakes under full-suite
  // load (single serial worker + CPU/IO-starved headless browser), same class as
  // the other settings assertions.
  await expect(page.getByText("Kind created")).toBeVisible({ timeout: 20_000 });
  // The dialog closes itself on success — wait for that before the caller
  // reaches for anything underneath it.
  await expect(page.getByTestId("settings-kind-dialog")).toBeHidden({ timeout: 20_000 });
}

/**
 * Creates a document kind via the "Document kinds" section on the project
 * settings → Documents tab. The caller must already be on the Documents tab.
 *
 * A fresh project only has the reserved `general` kind, so a document can only
 * be filed under something else once one exists. Names match /^[a-z][a-z-]*$/.
 */
export async function createDocumentKind(
  page: Page,
  opts: { name: string; description: string },
): Promise<void> {
  await page.getByTestId("settings-add-document-kind").click();
  await page.getByTestId("settings-document-kind-name").fill(opts.name);
  await page.getByTestId("settings-document-kind-description").fill(opts.description);
  await page.getByTestId("settings-document-kind-submit").click();
  // Same generous window as `createMemoryKind` — a browser-rendered success
  // toast flakes under full-suite load.
  await expect(page.getByText("Document kind created")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("settings-document-kind-dialog")).toBeHidden({ timeout: 20_000 });
}
