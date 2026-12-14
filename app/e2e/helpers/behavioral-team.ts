import { expect, type Page } from "@playwright/test";
import type { FakeGitLabProvider } from "./fake-gitlab";
import { required } from "./behavioral-result-cases";
import { behavioralScenario } from "./behavioral-runtime";

export function teamScenario(unique: string, provider?: FakeGitLabProvider, solo = false) {
  const scenario = behavioralScenario(unique, provider);
  const coordinator = required(scenario.roles[0], "Coordinator role");
  const reviewer = required(scenario.roles[1], "Reviewer role");
  const worker = (name: string) => ({
    name,
    description: `${name} handles delegated work`,
    systemPrompt: "Complete the scripted assignment.",
    adapter: "opencode" as const,
    model: "fake/scripted",
  });
  scenario.roles = [coordinator, worker("Dev"), reviewer, ...(solo ? [] : [worker("Docs")])];
  scenario.workflow.roleNames = solo ? [] : ["Dev"];
  required(scenario.tasks[0], "Task").requirePlanApproval = false;
  return scenario;
}

export async function teamComposer(page: Page) {
  const drawer = page.getByRole("dialog");
  if (await drawer.isVisible()) {
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
  }
  const collapse = page.getByRole("button", { name: "Collapse", exact: true });
  if (await collapse.isVisible()) await collapse.click();
  const composer = page.locator(
    '[contenteditable="true"][data-placeholder="Message to coordinator..."]',
  );
  await expect(composer).toBeVisible({ timeout: 20_000 });
  return composer;
}

/** Clipboard Markdown creates real reference nodes, including unresolved targets. */
export async function composeTeamChat(page: Page, markdown: string) {
  const composer = await teamComposer(page);
  await composer.fill("");
  await composer.click();
  await composer.evaluate((element, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, markdown);
  await expect(composer.locator('a[href^="agent://"]').first()).toBeVisible();
  return composer;
}

export async function expectTeamJoinLists(page: Page, roleIds: string[]) {
  await page.getByTestId("sidebar-agents-add").click();
  const sidebar = page.locator('[data-testid^="sidebar-agents-add-"]');
  await expect(sidebar).toHaveCount(roleIds.length);
  expect(
    await sidebar.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
  ).toEqual(roleIds.map((id) => `sidebar-agents-add-${id}`));
  await page.keyboard.press("Escape");
  const composer = await teamComposer(page);
  await composer.click();
  await page.keyboard.type("@");
  await expect(page.getByRole("group", { name: "People", exact: true })).toBeVisible();
  const join = page.locator('[data-testid^="mention-join-role-"]');
  await expect(join).toHaveCount(roleIds.length);
  await expect(page.getByTestId("mention-popover")).toContainText("Add to task");
  expect(
    await join.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid"))),
  ).toEqual(roleIds.map((id) => `mention-join-role-${id}`));
  await page.keyboard.press("Escape");
  await composer.fill("");
}

export const teamRefusalDiagnostics = [
  /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
  /^tRPC 409: .*\/api\/trpc\/task\.sendCoordinatorInput/,
  /^tRPC error CONFLICT: (?:Cannot send message: |.*no submitted Result to review).*\/api\/trpc\/task\.sendCoordinatorInput/,
];
