import { expect, type Page } from "@playwright/test";
import { openOrgSettings, openProjectSettings } from "./sidebar";
import { suppressToastPointerEvents } from "./toasts";
import { createTrpcClient } from "./trpc-client";
import { sealForAccount } from "./sealed-secrets";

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

export async function connectTestGitLabPat(
  page: Page,
  input: { accountId: string; projectId?: string; repoUrl: string; token: string },
) {
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const client = createTrpcClient(new URL(page.url()).origin, cookie);
  const { accountId, projectId, repoUrl, token } = input;
  return client.accountGitPat.create.mutate({
    accountId,
    gitProvider: "gitlab",
    repoUrls: [repoUrl],
    access: projectId
      ? { mode: "selected_projects", projectIds: [projectId] }
      : { mode: "all_projects" },
    token: await sealForAccount(client, accountId, token, repoUrl),
  });
}

export async function attachRepositoryWithToken(
  page: Page,
  projectId: string,
  repoUrl: string,
  token: string,
): Promise<void> {
  const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const client = createTrpcClient(new URL(page.url()).origin, cookie);
  const { accountId } = await client.project.get.query({ id: projectId });
  const covering = await client.projectRemotes.coverage.query({ accountId, projectId, repoUrl });
  if (!covering.ready) await connectTestGitLabPat(page, { accountId, projectId, repoUrl, token });

  await page.goto("/home");
  await openProjectSettings(page, projectId);
  await suppressToastPointerEvents(page);
  await page.getByTestId("project-remote-attach-open").click();
  const panel = page.getByTestId("project-remote-form");
  await panel.getByTestId("project-remote-url-input").fill(repoUrl);
  const attach = panel.getByTestId("project-remote-submit");
  await expect(attach).toBeEnabled({ timeout: 30_000 });
  await attach.click();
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
