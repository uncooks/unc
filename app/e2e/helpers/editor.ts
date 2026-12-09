import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Types `text` into a MilkdownEditor (a ProseMirror `[contenteditable]`).
 * `scope` should locate the testid wrapper around the editor; the contenteditable
 * lives inside. `.fill()` does not work on contenteditable, so we click + type.
 *
 * These editors live in drawers that remount them (key bump) on open, and
 * Milkdown wires its `markdownUpdated` → controlled `onChange` listener
 * asynchronously. So the initial keystrokes can land in the DOM before the
 * listener exists, and the (single) coalesced `onChange` can fire *after* the
 * caller has already submitted — leaving the controlled React state empty.
 *
 * To make the controlled value deterministic we: settle, type, then perform a
 * trailing no-op edit (space + backspace) once the listener is certainly wired,
 * which fires a fresh `onChange` carrying the full text, and finally let React
 * commit before returning.
 */
export async function fillMilkdown(scope: Locator, text: string): Promise<void> {
  const page = scope.page();
  const editor = scope.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.waitForTimeout(600);
  await editor.pressSequentially(text, { delay: 10 });
  await expect(editor).toContainText(text.split("\n")[0] ?? text, { timeout: 5_000 });
  // Trailing no-op edit to force a fresh onChange now the listener is wired.
  await page.waitForTimeout(400);
  await editor.press("End");
  await editor.press("Space");
  await editor.press("Backspace");
  // Let the controlled onChange propagate to React state before submitting.
  await page.waitForTimeout(400);
}

/**
 * Holds back `selectionchange` until the returned release runs.
 *
 * ProseMirror learns about a DOM selection it did not make (a script, the
 * browser's Select All, Playwright's `fill`) only from this event, which
 * Chromium queues as a task. Under load a key event can run before it. Holding
 * the event reproduces that order on every run: a capture listener on `window`
 * runs ahead of ProseMirror's listener on `document` and stops it.
 */
export async function holdSelectionChange(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => {
    const stop = (event: Event) => {
      event.stopImmediatePropagation();
    };
    window.addEventListener("selectionchange", stop, { capture: true });
    (window as Window & { __releaseSelectionChange?: () => void }).__releaseSelectionChange =
      () => {
        window.removeEventListener("selectionchange", stop, { capture: true });
      };
  });
  return async () => {
    await page.evaluate(() => {
      const held = window as Window & { __releaseSelectionChange?: () => void };
      held.__releaseSelectionChange?.();
      delete held.__releaseSelectionChange;
    });
  };
}

/**
 * Waits out the selection sync ProseMirror schedules when a click focuses it.
 *
 * prosemirror-view's focus handler queues a 20ms timer, and a click that saw a
 * state update during mousedown queues a 0ms one; each writes the view's
 * selection back to the DOM. A key pressed right after the click moves the DOM
 * caret natively and tells ProseMirror only through a queued `selectionchange`.
 * On a busy page the timer runs first and puts the caret back where the click
 * left it, so End followed by typing lands at the line start. A 20ms timer
 * queued now expires after both. It needs a running page clock: under a paused
 * Playwright clock it waits until the clock advances.
 */
export async function settleEditorFocus(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      }),
  );
}
