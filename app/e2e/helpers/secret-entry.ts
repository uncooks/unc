import { expect, type Page } from "@playwright/test";
import { openOrgSettings, openProjectSettings } from "./sidebar";
import { suppressToastPointerEvents } from "./toasts";

export async function enterMcpBearer(
  page: Page,
  organizationHandle: string,
  alias: string,
  token: string,
): Promise<void> {
  await page.goto("/home");
  await openOrgSettings(page, organizationHandle, "integrations");
  await suppressToastPointerEvents(page);
  await page.getByTestId("settings-add-integration").click();
  await page.getByTestId("settings-add-mcp").click();
  const form = page.getByTestId("settings-mcp-dialog");
  await form.getByLabel("MCP server alias").fill(alias);
  await form.getByLabel("MCP server URL").fill("https://synthetic-mcp.example.test/mcp");
  await form.locator("#mcp-auth-type").click();
  await page.getByRole("option", { name: "Bearer token", exact: true }).click();
  await form.getByLabel("MCP bearer token").fill(token);
  await expect(form.getByLabel("MCP bearer token")).toHaveAttribute("type", "password");
  await form.getByTestId("settings-mcp-submit").click();
  await expect(form).toBeHidden({ timeout: 30_000 });
}

export async function attachRepositoryWithToken(
  page: Page,
  projectId: string,
  repoUrl: string,
  token: string,
): Promise<void> {
  await page.goto("/home");
  await openProjectSettings(page, projectId);
  await suppressToastPointerEvents(page);
  await page.getByTestId("project-repo-attach-open").click();
  const panel = page.getByTestId("project-repo-attach-panel");
  await panel.getByTestId("project-repo-attach-url").fill(repoUrl);
  await panel.getByTestId("project-repo-attach-token").fill(token);
  await panel.getByTestId("project-repo-attach-next").click();
  const branch = panel.getByTestId("project-repo-attach-branch");
  await expect(branch).toBeVisible({ timeout: 30_000 });
  await branch.focus();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
      ),
  );
  await branch.fill("main");
  await expect(branch).toHaveValue("main");
  await panel.getByTestId("project-repo-attach-submit").click();
  await page.getByTestId("project-repo-attach-confirm-submit").click();
  await expect(panel).toBeHidden({ timeout: 30_000 });
}

export async function enterRuntimeEnvironment(
  page: Page,
  organizationHandle: string,
  runtimeId: string,
  name: string,
  value: string,
): Promise<void> {
  await page.goto("/home");
  await openOrgSettings(page, organizationHandle, "runtimes");
  await suppressToastPointerEvents(page);
  await page.getByTestId(`org-runtime-row-${runtimeId}`).getByTestId("runtime-row-name").click();
  await page.getByTestId("runtime-env-add").click();
  const form = page.getByTestId("runtime-env-form");
  await form.getByLabel("Name", { exact: true }).fill(name);
  const input = form.getByLabel("Value", { exact: true });
  await input.fill(value);
  await expect(input).toHaveValue(value);
  await form.getByTestId("runtime-env-submit").click();
  await expect(form).toBeHidden({ timeout: 30_000 });
  await expect(page.getByTestId(`runtime-env-row-${name}`)).toContainText(value.slice(-4));
}
