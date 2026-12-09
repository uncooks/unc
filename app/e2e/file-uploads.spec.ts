import { sealForAccount } from "./helpers/sealed-secrets";
import { test, expect } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openQuickCreate } from "./helpers/sidebar";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

test.describe("File uploads", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let cookieHeader = "";

  test.beforeAll(async ({ request }, testInfo) => {
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-uploads-${unique}@example.com`,
      password: "password12345",
      handle: `pwuploads-${unique}`,
      organizationHandle: `uploads-e2e-org-${unique}`,
    });
  });

  test("setup: login and create project/workflow", async ({ page }) => {
    const origin = projectBaseURL();

    // Login via UI
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");

    const client = createTrpcClient(origin, cookieHeader);

    // Create project with a placeholder GitHub repo URL
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const projectResult = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `uploads-test-${unique}`,
      repoUrl: "https://github.com/torvalds/linux",
      defaultBranch: "master",
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "test-placeholder-token"),
    });
    if (!projectResult) throw new Error("Failed to create project");
    projectId = projectResult.id;

    // Create coordinator role
    const coordinatorResult = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorResult) throw new Error("Failed to create coordinator role");

    // Create a workflow
    const workflowResult = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: coordinatorResult.id,
      roleIds: [],
    });
    if (!workflowResult) throw new Error("Failed to create workflow");
  });

  test("Upload file via quick-create popover and verify in task", async ({ page }) => {
    const origin = projectBaseURL();

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`${origin}/`);

    // Open the quick-create popover (MilkdownEditor brief + paperclip upload).
    await openQuickCreate(page, projectId);
    const createGoButton = page.getByRole("button", { name: "Create & open" });
    const briefEditor = page.locator('[contenteditable="true"]').last();

    const fileContent = "This is a test file for uploads";
    const fileName = "test-document.txt";

    // Upload via the paperclip's hidden file input.
    const fileInput = page.locator("input[type='file']").first();
    await fileInput.setInputFiles({
      name: fileName,
      mimeType: "text/plain",
      buffer: Buffer.from(fileContent),
    });

    // The upload inserts a Markdown link using the upload UUID as its target,
    // which Milkdown renders as a custom upload anchor.
    const uploadLink = briefEditor.locator('a[href^="upload://"]');
    await expect(uploadLink).toBeVisible({ timeout: 10_000 });
    await expect(uploadLink).toContainText(fileName);

    // Typing at the end of the editor (right after the inserted link) must NOT
    // extend the upload link — the text should land as plain text outside the
    // anchor.
    const typedAfter = "hello world";
    await briefEditor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(typedAfter);
    await expect(briefEditor).toContainText(typedAfter);
    await expect(uploadLink).not.toContainText(typedAfter);
    await expect(uploadLink).toContainText(fileName);

    await createGoButton.click();

    // Navigates to the new task (pretty URL: /<accountSlug>/<projectSlug>/<number>);
    // verify its brief persisted the upload mention.
    await page.waitForURL(/\/[^/]+\/[^/]+\/\d+$/, { timeout: 10_000 });
    const newTaskNumber = Number(/\/(\d+)$/.exec(page.url())?.[1] ?? "");
    expect(newTaskNumber).toBeGreaterThan(0);
    const client = createTrpcClient(origin, cookieHeader);
    const list = await client.task.list.query({ projectId });
    const newTaskId = list.find((t) => t.number === newTaskNumber)?.id ?? "";
    expect(newTaskId).toBeTruthy();
    const task = await client.task.get.query({ projectId, id: newTaskId });
    expect(`${task?.brief ?? ""}${task?.content ?? ""}`).toContain("upload://");
  });
});
