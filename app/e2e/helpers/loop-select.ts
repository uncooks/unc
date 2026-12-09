import { expect, type Locator } from "@playwright/test";

/**
 * Picks an option of a settings `LoopSelect`: by value through the
 * `${testId}-option-${value}` ids it renders, or by visible label. Returns once
 * the popup has closed, so its focus return cannot close the next popup opened.
 */
export async function chooseOption(trigger: Locator, option: string | { label: string }) {
  await trigger.click();
  const page = trigger.page();
  if (typeof option !== "string") {
    await page.getByRole("option", { name: option.label, exact: true }).click();
  } else {
    const testId = await trigger.getAttribute("data-testid");
    if (!testId) throw new Error("LoopSelect trigger has no data-testid");
    await page.getByTestId(`${testId}-option-${option}`).click();
  }
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
}

/** Picks a condition's payload/event path through its searchable picker.
 *  Returns once the popup has unmounted. */
export async function chooseConditionPath(trigger: Locator, path: string) {
  await trigger.click();
  const page = trigger.page();
  const search = page.getByPlaceholder("Search fields...");
  await search.fill(path);
  const testId = await trigger.getAttribute("data-testid");
  if (!testId) throw new Error("Condition path trigger has no data-testid");
  await page.getByTestId(`${testId}-option-${path}`).click();
  // The popup fades out before it unmounts: a picker opened meanwhile would
  // find this one's search field and fill it.
  await expect(search).toHaveCount(0);
}
