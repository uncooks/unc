import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { hoverProjectRow, openProjectSettings } from "./helpers/sidebar";

const MOBILE = { width: 390, height: 844 };

function baseUrl(): string {
  const value = test.info().project.use.baseURL;
  if (!value) throw new Error("Playwright baseURL is not set");
  return value;
}

async function seedProject(page: Page, request: APIRequestContext): Promise<string> {
  const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const password = "password12345";
  const user = await seedAuthUserAndOrg(request, {
    email: `pw-rules-${unique}@example.com`,
    password,
    handle: `pwrules${unique.slice(0, 9)}`,
    organizationHandle: `rules-org-${unique}`,
  });
  await loginViaApi(page, { email: user.email, password });
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    baseUrl(),
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: user.organizationId,
    slug: `rules-${unique}`,
    description: "Rules UI test project without a connected runtime",
  });
  if (!project) throw new Error("Could not create rules test project");
  return project.id;
}

test.describe("Rules settings", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  test("creates, edits, toggles, and removes prompt rules and command denials", async ({
    page,
    request,
  }) => {
    const projectId = await seedProject(page, request);
    await page.goto("/home");
    await openProjectSettings(page, projectId, "models");
    await expect(page.getByTestId("settings-prompt-rules-section")).toBeVisible();

    await page.getByTestId("settings-add-prompt-rule").click();
    await page.locator("#prompt-rule-name").fill("Review carefully");
    await page.locator("#prompt-rule-model").fill("sol, astra");
    await page.locator("#prompt-rule-content").fill("Review every changed file before committing.");
    await page.getByRole("button", { name: "See currently matching models" }).hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
      "Eligible runtimes have no advertised models.",
    );
    await page.getByTestId("prompt-rule-submit").click();
    const promptRow = page.getByTestId("prompt-rule-row").filter({ hasText: "Review carefully" });
    await expect(promptRow).toBeVisible();
    await expect(promptRow).toContainText("sol, astra");

    // The row is the edit action; its Enabled switch is a row control.
    await promptRow.getByText("Review carefully").click();
    await page.locator("#prompt-rule-name").fill("Review twice");
    await page.getByTestId("prompt-rule-submit").click();
    const editedPrompt = page.getByTestId("prompt-rule-row").filter({ hasText: "Review twice" });
    await expect(editedPrompt).toBeVisible();
    const promptSwitch = editedPrompt.getByRole("switch");
    await promptSwitch.click();
    await expect(promptSwitch).toHaveAttribute("data-unchecked", "");
    await expect(page.getByTestId("prompt-rule-form")).toBeHidden();

    await editedPrompt.getByText("Review twice").click();
    await page.getByTestId("prompt-rule-delete").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await expect(editedPrompt).toBeHidden();
    await expect(page.getByTestId("prompt-rule-form")).toBeHidden();

    await page.getByTestId("settings-modal-tab-behavior").click();
    await expect(page.getByTestId("settings-command-denials-section")).toBeVisible();
    await expect(page.getByTestId("settings-poll-loop-section")).toBeVisible();

    await page.getByTestId("settings-add-command-denial").click();
    await page.locator("#command-denial-name").fill("No force push");
    await page.locator("#command-denial-prefix").fill("git push --force");
    await page.locator("#command-denial-reason").fill("Shared history must not be rewritten.");
    await page.locator("#command-denial-model").fill("sol, astra");
    await page.getByRole("button", { name: "See currently matching models" }).hover();
    await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
      "Eligible runtimes have no advertised models.",
    );
    await page.getByTestId("command-denial-submit").click();
    const denialRow = page.getByTestId("command-denial-row").filter({ hasText: "No force push" });
    await expect(denialRow).toBeVisible();
    await expect(denialRow).toContainText("git push --force");
    await expect(denialRow).toContainText("sol, astra");

    await denialRow.getByText("No force push").click();
    await page.locator("#command-denial-reason").fill("Use a reviewed merge instead.");
    await page.getByTestId("command-denial-submit").click();
    await expect(page.getByTestId("command-denial-form")).toBeHidden();

    await denialRow.getByText("No force push").click();
    await expect(page.locator("#command-denial-reason")).toHaveValue(
      "Use a reviewed merge instead.",
    );
    await page.getByTestId("command-denial-delete").click();
    await expect(page.getByRole("alertdialog")).toContainText("No force push");
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await expect(denialRow).toBeHidden();
    await expect(page.getByTestId("command-denial-form")).toBeHidden();
  });

  test("saves polling fields independently and refuses an invalid cross-field draft", async ({
    page,
    request,
  }) => {
    const projectId = await seedProject(page, request);
    const client = createTrpcClient(
      baseUrl(),
      (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const original = await client.rules.getPollSettings.query({ projectId });
    await page.goto("/home");
    await openProjectSettings(page, projectId, "behavior");
    const section = page.getByTestId("settings-poll-loop-section");
    const nudge = section.locator("#poll-nudge");
    const nudgeCheck = nudge.locator("..").getByRole("button", { name: "Save" });
    const window = section.locator("#poll-window");
    const windowCheck = window.locator("..").getByRole("button", { name: "Save" });
    await expect(section.getByTestId("poll-settings-submit")).toHaveCount(0);
    await expect(nudge).toHaveValue(String(original.nudgeThreshold));
    await expect(nudgeCheck).toBeHidden();
    await nudge.fill(String(original.interruptThreshold));
    const error = section.getByRole("alert").filter({ hasText: "Nudge threshold must be less" });
    await expect(error).toBeVisible();
    await expect(nudge).toHaveAttribute("aria-invalid", "true");
    await expect(nudgeCheck).toBeDisabled();
    await nudge.press("Enter");
    await expect(nudge).toBeFocused();
    await expect(nudge).toHaveValue(String(original.interruptThreshold));
    expect(await client.rules.getPollSettings.query({ projectId })).toEqual(original);

    await nudge.fill("7");
    await expect(error).toBeHidden();
    await expect(nudgeCheck).toBeEnabled();
    await nudge.press("Enter");
    await expect(nudge.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(nudgeCheck).toBeHidden();
    expect(await client.rules.getPollSettings.query({ projectId })).toEqual({
      ...original,
      nudgeThreshold: 7,
      revision: original.revision + 1,
    });

    await window.fill("15.5");
    await expect(windowCheck).toBeEnabled();
    await windowCheck.click();
    await expect(window.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(windowCheck).toBeHidden();
    expect(await client.rules.getPollSettings.query({ projectId })).toEqual({
      ...original,
      nudgeThreshold: 7,
      windowMs: 15_500,
      revision: original.revision + 2,
    });
    await page.reload();
    await openProjectSettings(page, projectId, "behavior");
    await expect(nudge).toHaveValue("7");
    await expect(window).toHaveValue("15.5");
    await expect(section.locator("#poll-interrupt")).toHaveValue(
      String(original.interruptThreshold),
    );
    await expect(section.locator("#poll-delay")).toHaveValue(String(original.interruptDelayMs));
  });

  test.describe("mobile", () => {
    test.use({ viewport: MOBILE });

    test("opens the Models tab through the mobile picker and completes prompt-rule CRUD", async ({
      page,
      request,
    }) => {
      const projectId = await seedProject(page, request);
      await page.goto("/home");
      await page.getByRole("button", { name: "Open navigation" }).click();
      await hoverProjectRow(page, projectId);
      await page.getByTestId(`sidebar-project-settings-${projectId}`).first().click();
      const picker = page.getByRole("combobox", { name: "Settings section" });
      await expect(picker).toBeVisible({ timeout: 20_000 });
      await picker.click();
      await page.getByRole("option", { name: "Models" }).click();
      await expect(picker).toContainText("Models");
      await expect(page.getByTestId("settings-modal-close")).toBeVisible();

      await page.getByTestId("settings-add-prompt-rule").click();
      await expect(page.getByTestId("settings-modal-back")).toBeFocused();
      await page.locator("#prompt-rule-name").fill("Mobile rule");
      await page.locator("#prompt-rule-content").fill("Keep the mobile workflow usable.");
      await page.getByTestId("prompt-rule-submit").click();
      const row = page.getByTestId("prompt-rule-row").filter({ hasText: "Mobile rule" });
      await expect(row).toBeVisible();

      const viewportWidth = await page.evaluate(() => document.documentElement.clientWidth);
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth).toBeLessThanOrEqual(viewportWidth);

      await row.getByText("Mobile rule").click();
      await page.locator("#prompt-rule-name").fill("Mobile rule edited");
      await page.getByTestId("prompt-rule-submit").click();
      await expect(
        page.getByTestId("prompt-rule-row").filter({ hasText: "Mobile rule edited" }),
      ).toBeVisible();
    });
  });
});
