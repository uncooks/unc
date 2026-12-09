import { expect, type Page, type Locator } from "@playwright/test";

/** Select live plan prose and open its anchored comment card. */
export async function openPlanRegionComment(
  page: Page,
  paragraphText?: string,
  scope: Page | Locator = page,
): Promise<Locator> {
  const paragraphs = scope.getByTestId("plan-comment-content").locator(".md-prose p");
  const paragraph = (
    paragraphText ? paragraphs.filter({ hasText: paragraphText }) : paragraphs
  ).first();
  await expect(paragraph).toBeVisible({ timeout: 20_000 });
  await paragraph.scrollIntoViewIfNeeded();
  // A paragraph's layout box can be much wider than its text. Select the
  // actual DOM contents so the range ends inside the plan, even when a short
  // line has whitespace or adjacent panels to its right. The real selection
  // listener still has to offer the chip, which the test clicks normally.
  await paragraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (!selection) throw new Error("Plan selection unavailable");
    selection.removeAllRanges();
    selection.addRange(range);
    if (!selection.toString().trim()) throw new Error("Plan selection is empty");
  });
  await scope.getByTestId("plan-selection-comment").click({ timeout: 20_000 });
  const editor = scope.getByRole("textbox", { name: "What should change?" });
  await expect(editor).toBeFocused();
  return editor;
}

export async function savePlanRegionComment(scope: Page | Locator): Promise<void> {
  await scope
    .getByTestId("anchored-comment-popover")
    .getByRole("button", { name: "Save", exact: true })
    .click();
  await expect(scope.getByTestId("anchored-comment-popover")).toHaveCount(0);
}

export async function addPlanRegionComment(
  page: Page,
  paragraphText: string | undefined,
  body: string,
  mentionUserId?: string,
  scope: Page | Locator = page,
) {
  const editor = await openPlanRegionComment(page, paragraphText, scope);
  await editor.fill(body);
  if (mentionUserId) {
    await editor.press("End");
    await editor.pressSequentially(" @");
    await page.getByTestId(`mention-user-${mentionUserId}`).click();
    await expect(
      editor.locator(`a[href="user://${encodeURIComponent(mentionUserId)}"]`),
    ).toBeVisible();
  }
  await savePlanRegionComment(scope);
  await expect(scope.getByRole("button", { name: "Comment", exact: true })).toBeVisible();
}

export async function rejectPlanWithComment(
  page: Page,
  body: string,
  paragraphText?: string,
): Promise<void> {
  await addPlanRegionComment(page, paragraphText, body);
  const reject = page.getByRole("button", { name: "Reject", exact: true });
  await expect(reject).toBeEnabled();
  await reject.click();
}
