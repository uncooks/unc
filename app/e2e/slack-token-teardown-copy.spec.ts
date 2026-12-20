/** Project deletion keeps the organization installation; organization deletion can revoke it. */
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openOrgSettings, openAccountSettings } from "./helpers/sidebar";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

const SIGNING_SECRET = "e2e-token-copy-signing-secret";

test.describe("Slack delete-confirmation copy — token revoke truthfulness", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let sharedProjectAId = "";
  let sharedProjectBId = "";

  test("setup: two projects in one org, bound to the identical Slack bot token", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(page.request, {
      email: `pw-slack-token-copy-${unique}@example.com`,
      password: "password12345",
      handle: `pwslacktoken-${unique}`,
      organizationHandle: `slack-token-copy-org-${unique}`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const sharedToken = `xoxb-e2e-shared-token-${unique}`;

    async function bindSlack(projectSlug: string, workspaceId: string): Promise<string> {
      const project = await client.projectRemotes.createForAccount.mutate({
        accountId: seed.organizationId,
        slug: projectSlug,
      });
      if (!project) throw new Error(`failed to create project ${projectSlug}`);

      const role = await client.role.create.mutate({
        projectId: project.id,
        name: "Coordinator",
        description: "Task coordinator",
        systemPrompt: "You coordinate tasks",
        agent: { type: "claude", model: "claude" },
      });
      if (!role) throw new Error("failed to create role");

      const workflow = await client.workflow.create.mutate({
        projectId: project.id,
        name: "Default",
        coordinatorRoleId: role.id,
        roleIds: [],
      });
      if (!workflow) throw new Error("failed to create workflow");

      await client.e2e.seedSlackIntegration.mutate({
        projectId: project.id,
        runtimeId: null,
        workflowId: workflow.id,
        externalWorkspaceId: workspaceId,
        botToken: sharedToken,
        signingSecret: SIGNING_SECRET,
        botUserId: `U_E2E_BOT_${workspaceId}`,
      });

      return project.id;
    }

    // Two DIFFERENT workspace ids on purpose — what makes the token shared
    // is the identical bot token string, which is what
    // isSlackTokenSharedWithLiveBinding actually keys on, not the
    // workspace id.
    sharedProjectAId = await bindSlack(`token-copy-a-${unique}`, `T-COPY-A-${unique}`);
    sharedProjectBId = await bindSlack(`token-copy-b-${unique}`, `T-COPY-B-${unique}`);
  });

  test("project confirmation retains the organization installation for a shared binding", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "projects");
    await page.getByTestId(`org-project-delete-${sharedProjectAId}`).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Slack conversations");
    await expect(dialog).toContainText("Slack installation stays connected");
    await expect(dialog).not.toContainText("revoke it yourself");
    await expect(dialog).not.toContainText("access token will be revoked");
  });

  test("the other bound project shows the same organization-owned installation", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "projects");
    await page.getByTestId(`org-project-delete-${sharedProjectBId}`).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Slack installation stays connected");
    await expect(dialog).not.toContainText("access token will be revoked");
  });

  test("the organization delete dialog still describes token revocation", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto("/home");
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible();
    await page.getByTestId("settings-modal-tab-settings").click();
    await page.getByTestId("org-delete-start").click();
    const form = page.locator("form", { has: page.getByTestId("org-delete-confirm-input") });
    // Both sharedProjectA and sharedProjectB hold the identical token and
    // are both being torn down together — account deletion dedupes and
    // excludes its OWN set from the sharing check, so this account-level
    // dialog is expected to promise a full revoke (no sibling OUTSIDE this
    // account holds the token). This is the "verify, don't assume" case
    // the task called for: it differs from the per-project dialog above on
    // purpose.
    await expect(form).toContainText("access token will be revoked");
    await expect(form).not.toContainText("stay live");
  });
});
