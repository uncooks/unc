import { expect, type Locator, type Page } from "@playwright/test";

export function openCommandDialog(page: Page) {
  return page.locator('[role="alertdialog"][data-open]');
}

export function localCommandRow(page: Page, kind: string) {
  return page
    .getByTestId("local-command-row")
    .filter({
      has: page.locator(".chat-bubble, .chat-meta-row"),
    })
    .and(page.locator(`[data-command-kind="${kind}"]`));
}

export async function expectNoCommandNotices(page: Page) {
  await expect(page.locator('[data-testid$="-command-pending"]')).toHaveCount(0);
}

/** Server rows precede the local queue, which renders in createdAt order. */
export async function expectTranscriptTail(row: Locator) {
  await expect(row).toHaveCount(1);
  expect(
    await row.evaluate((node) => {
      const transcript = node.closest(".chat-transcript-scroll");
      if (!transcript) return false;
      const windowRow = node.closest<HTMLElement>("[data-transcript-index]");
      const list = windowRow?.closest("[data-transcript-items]");
      if (
        windowRow &&
        list &&
        Number(windowRow.dataset.transcriptIndex) <
          Number(list.getAttribute("data-transcript-items")) - 1
      )
        return false;
      const ownRow = node.closest(".chat-row");
      const rows = transcript.querySelectorAll(".chat-row");
      const last = rows[rows.length - 1];
      return (
        !last ||
        last === ownRow ||
        Boolean(last.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
      );
    }),
  ).toBe(true);
}
