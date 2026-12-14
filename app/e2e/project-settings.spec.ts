import { writeFile } from "node:fs/promises";
import { gitLabWebhookRegistrationRequests } from "./helpers/gitlab-webhooks";
import {
  connectFakeRuntime,
  type FakeProviderOpResults,
  type FakeRuntime,
} from "./helpers/fake-runtime";
import { sealForAccount, storedSealedEnvelope } from "./helpers/sealed-secrets";
import { fakeGitLabRuntimeResults } from "./helpers/fake-gitlab-runtime";
import { test, expect, type Locator, type Page, type Request } from "@playwright/test";
import { computeLast4 } from "@/lib/sealed-secret";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { createTrpcTrafficLog } from "./helpers/trpc-traffic-log";
import { fillMilkdown } from "./helpers/editor";
import { attachRepositoryWithToken } from "./helpers/secret-entry";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { createDocumentKind, createMemoryKind } from "./helpers/settings";
import { openAccountSettings, openProjectSettings } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { solidPng } from "./helpers/png";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { startFakeGitLabProvider, type FakeGitLabProvider } from "./helpers/fake-gitlab";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) {
    throw new Error("Playwright baseURL is not set");
  }
  return base;
}

// Browser-rendered success toasts / list rows / dialog renders flake only under
// full-suite (and cold-start) load: the single serial worker + freshly-built prod
// server + first-request embedding-model warmup starve the headless browser, so a
// fast server response can land several seconds late client-side. Route every
// browser-rendered visibility/text assertion through one generous window. The
// tRPC `waitForResponse(probeRepository)` check uses a shorter server-side window.
const UI_TIMEOUT = 20_000;
// `memory.create` is the heaviest mutation here — the first one in a process pays the
// embedding-model load + first ONNX inference, which under contention runs well past
// the general window. Give it its own larger budget.
const MEMORY_TIMEOUT = 45_000;

let fakeRuntimes: FakeRuntime[] = [];
let fakeGitLab: FakeGitLabProvider;
let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
let providerProjectIds: string[] = [];
const registrations = new Map<string, NonNullable<FakeProviderOpResults["registerWebhook"]>>();

async function ensureProviderRuntime(page: Page): Promise<void> {
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    projectBaseURL(),
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const provider = fakeGitLabRuntimeResults(fakeGitLab);
  const register = provider.registerWebhook;
  if (!register) throw new Error("Missing fake GitLab registerWebhook handler");
  fakeRuntimes.push(
    await connectFakeRuntime(client, projectBaseURL(), {
      ackCommands: true,
      capabilities: [],
      results: {
        ProviderOp: {
          ...provider,
          registerWebhook: (command) =>
            (registrations.get(new URL(command.op.webhookUrl).pathname) ?? register)(command),
        },
      },
    }),
  );
}

test.beforeAll(async () => {
  fakeRuntimes = [];
  providerProjectIds = [];
  fakeGitLab = await startFakeGitLabProvider();
});

test.afterAll(async () => {
  try {
    expect(fakeGitLab.requests).toEqual(
      providerProjectIds.flatMap((projectId, index) =>
        gitLabWebhookRegistrationRequests(
          `${new URL(projectBaseURL()).origin}/api/webhooks/${projectId}`,
          7001 + index,
        ),
      ),
    );
    fakeGitLab.assertNoErrors();
  } finally {
    await Promise.all(fakeRuntimes.map((runtime) => runtime.close()));
    await fakeGitLab.close();
  }
});

test.beforeEach(({ page }) => {
  backgroundErrors = captureBackgroundErrors(page);
});

test.afterEach(async ({}, testInfo) => {
  if (
    testInfo.title ===
    "a rejected repository surfaces the server message form-level and writes nothing"
  ) {
    await backgroundErrors.expectOnly([
      /^console: Failed to load resource: the server responded with a status of 400 \(Bad Request\)$/,
      /^tRPC 400: .*\/api\/trpc\/project\.probeRepository/,
      /^tRPC error BAD_REQUEST: GitLab repo URL must include a project path: .*\/api\/trpc\/project\.probeRepository/,
    ]);
  } else {
    await backgroundErrors.expectNone();
  }
  backgroundErrors.dispose();
});

test.describe("Project settings (roles, workflows, memories)", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-settings-${unique}@example.com`,
      password: "password12345",
      handle: `pwsettings-${unique}`,
      organizationHandle: `settings-e2e-org-${unique}`,
    });
  });

  let trpcLog: ReturnType<typeof createTrpcTrafficLog> | undefined;

  test.afterEach(async ({}, testInfo) => {
    if (!trpcLog) return;
    const body = await trpcLog.flush();
    trpcLog.dispose();
    trpcLog = undefined;
    if (testInfo.status !== "passed" && testInfo.status !== "skipped") {
      await testInfo.attach("trpc-traffic.txt", {
        body,
        contentType: "text/plain",
      });
    }
  });

  test("project wizard creates a repository-less project with a description, then attaches a repository", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: projectBaseURL() },
    });

    await ensureProviderRuntime(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("org-add-project").click();

    await page.getByTestId("new-project-connect-repository").click();
    await expect(page.getByTestId("new-project-repo")).toBeHidden();
    await expect(page.getByTestId("new-project-token")).toBeHidden();

    const slug = `collab-e2e-${String(Date.now())}`;
    const description = "Repository-less customer research workspace";
    await page.getByTestId("new-project-slug").fill(slug);
    await page.getByTestId("new-project-description").fill(description);
    await page.getByTestId("new-project-save").click();

    await expect(page.getByText("Project created")).toBeVisible({ timeout: UI_TIMEOUT });
    const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });

    // Re-open the project settings description surface to prove the wizard
    // persisted context, rather than merely accepting text in a transient form.
    const testId = await row.getAttribute("data-testid");
    const projectId = (testId ?? "").replace("org-project-row-", "");
    expect(projectId).not.toBe("");
    await page.keyboard.press("Escape");
    await openProjectSettings(page, projectId);
    const descriptionField = page.getByTestId("settings-project-description");
    await expect(descriptionField).toHaveValue(description, {
      timeout: UI_TIMEOUT,
    });
    const descriptionSave = descriptionField
      .locator("..")
      .getByTestId("settings-project-description-save");
    await expect(descriptionSave).toBeHidden();
    await descriptionField.fill(`${description}, edited`);
    await expect(descriptionSave).toBeEnabled();
    // Neither a secondary press nor a press dragged off the check saves.
    await descriptionSave.click({ button: "right" });
    await descriptionSave.hover();
    await page.mouse.down();
    await descriptionField.hover({ position: { x: 8, y: 8 } });
    await page.mouse.up();
    await expect(descriptionSave).toBeVisible();
    await expect(descriptionField).not.toHaveAttribute("data-async", "saving");
    await expect(descriptionField).toHaveValue(`${description}, edited`);
    // Native activation (what assistive technology invokes) saves.
    await descriptionSave.evaluate((button: HTMLButtonElement) => {
      button.click();
    });
    await expect(descriptionField).toHaveAttribute("data-async", "saved");
    await expect(descriptionSave).toBeHidden();
    const savedDescription = `${description}, saved from the keyboard`;
    await descriptionField.fill(savedDescription);
    await expect(descriptionSave).toBeEnabled();
    const descriptionSaved = page.waitForResponse(
      (response) => response.url().includes("project.update"),
      { timeout: UI_TIMEOUT },
    );
    await descriptionField.press("ControlOrMeta+Enter");
    expect((await descriptionSaved).ok()).toBe(true);
    await expect(descriptionSave).toBeHidden();

    await expect(page.getByTestId("project-repo-attach-open")).toBeVisible();
    await page.getByTestId("settings-modal-tab-memories").click();
    // Located by ROLE: the switch carries `id=` only, no test id.
    await expect(page.getByRole("switch", { name: "Memory system" })).toBeChecked({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("settings-add-memory")).toBeVisible();
    await expect(page.getByTestId("settings-add-kind")).toBeVisible();

    await attachRepositoryWithToken(page, projectId, fakeGitLab.repoUrl, FAKE_GIT_TOKEN);
    await expect(page.getByTestId("settings-webhook-setup")).toHaveText("Re-register", {
      timeout: UI_TIMEOUT,
    });
    providerProjectIds.push(projectId);
    await expect(page.getByTestId("project-repo-less-note")).toBeHidden();
    await expect(page.locator("#project-repo-url")).toHaveValue(fakeGitLab.repoUrl);
    const branchHelp = page.getByRole("button", { name: "About branch names" });
    await branchHelp.focus();
    await expect(branchHelp).toBeFocused();
    await branchHelp.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(
      "unc force-pushes task branches; a name must not match a branch people create (only branches unc recorded are checked).",
    );
    const template = page.getByRole("textbox", { name: "Branch names" });
    const branchField = page.getByTestId("project-branch-name-template");
    const suggestions = branchField.getByTestId("template-placeholder-menu");
    const save = branchField.locator("..").getByTestId("project-branch-name-save");
    await expect(save).toBeHidden();
    await template.click();
    await template.pressSequentially("{");
    await expect(suggestions).toBeVisible();
    const tokenError = page.getByRole("alert").filter({ hasText: "Use only the tokens" });
    await expect(tokenError).toBeHidden();
    await expect(save).toBeDisabled();
    await template.press("Escape");
    await expect(suggestions).toBeHidden();
    await expect(tokenError).toBeVisible();
    await expect(branchField.locator("..")).toHaveAttribute("aria-invalid", "true");
    await template.press("Backspace");
    await template.pressSequentially("{");
    await expect(suggestions).toBeVisible();
    await expect(tokenError).toBeHidden();
    await expect(suggestions.getByRole("option")).toHaveCount(4);
    for (const token of ["label", "channel", "number", "slug"]) {
      await expect(suggestions.getByRole("option", { name: token, exact: true })).toBeVisible();
    }
    await template.press("Enter");
    await expect(
      template.locator('[data-template-path="label"][data-template-valid="true"]'),
    ).toBeVisible();
    await template.pressSequentially("/{sl");
    await expect(suggestions.getByRole("option")).toHaveCount(1);
    await suggestions.getByRole("option", { name: "slug", exact: true }).click();
    await expect(
      template.locator('[data-template-path="slug"][data-template-valid="true"]'),
    ).toBeVisible();
    await page.getByText("Branch names", { exact: true }).click();
    await expect(template).toHaveText("{label}/{slug}");
    const numberError = page
      .getByRole("alert")
      .filter({ hasText: "Include {number} in the branch name template." });
    await expect(numberError).toBeVisible();
    await expect(save).toBeDisabled();
    // Enter cannot save an invalid draft: it stays, with its error.
    await template.click();
    await template.press("Enter");
    await expect(template).toHaveText("{label}/{slug}");
    await expect(numberError).toBeVisible();
    await expect(save).toBeDisabled();

    await template.click();
    await template.press("ControlOrMeta+a");
    await template.press("Backspace");
    await fillMilkdown(branchField, "{label}/{number}-{channel}-{slug}");
    await expect(page.getByText("Example: feature/123-45-add-login")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(branchField.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(save).toBeHidden();

    await template.click();
    await template.press("ControlOrMeta+a");
    await template.press("Backspace");
    await fillMilkdown(branchField, "{label}/{number}");
    await expect(page.getByText("Example: feature/123", { exact: true })).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(save).toBeEnabled();
    const saved = page.waitForResponse((response) => response.url().includes("project.update"), {
      timeout: UI_TIMEOUT,
    });
    await template.press("Enter");
    expect((await saved).ok()).toBe(true);
    await expect(save).toBeHidden();
    await page.reload();
    await openProjectSettings(page, projectId);
    await expect(template).toHaveText("{label}/{number}", { timeout: UI_TIMEOUT });
    await expect(descriptionField).toHaveValue(savedDescription);

    await page.getByTestId("settings-modal-tab-memories").click();
    await expect(page.getByRole("switch", { name: "Memory system" })).toBeChecked();
  });

  test("project wizard creates a memory-off project from the memory switch", async ({ page }) => {
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: projectBaseURL() },
    });

    await ensureProviderRuntime(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("org-add-project").click();

    await page.getByTestId("new-project-connect-repository").click();
    const memorySwitch = page.getByTestId("new-project-memory");
    await expect(memorySwitch).toBeChecked();
    await memorySwitch.click();
    await expect(memorySwitch).not.toBeChecked();
    const slug = `memory-off-e2e-${String(Date.now())}`;
    await page.getByTestId("new-project-slug").fill(slug);
    await page.getByTestId("new-project-save").click();

    await expect(page.getByText("Project created")).toBeVisible({ timeout: UI_TIMEOUT });
    const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    const projectId = ((await row.getAttribute("data-testid")) ?? "").replace(
      "org-project-row-",
      "",
    );
    expect(projectId).not.toBe("");
    await page.keyboard.press("Escape");
    await openProjectSettings(page, projectId);
    await page.getByTestId("settings-modal-tab-memories").click();
    await expect(page.getByRole("switch", { name: "Memory system" })).not.toBeChecked({
      timeout: UI_TIMEOUT,
    });
  });

  test("project wizard filters playbooks for a repository-less project", async ({ page }) => {
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: projectBaseURL() },
    });

    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("org-add-project").click();

    // Checking Goal checks the workflows it delegates to; unchecking one of
    // them unchecks Goal.
    const goal = page.getByTestId("new-project-playbook-goal");
    await expect(goal).toBeVisible({ timeout: UI_TIMEOUT });
    await goal.check();
    await expect(page.getByTestId("new-project-playbook-feature")).toBeChecked();
    await expect(page.getByTestId("new-project-playbook-solo")).toBeChecked();
    await page.getByTestId("new-project-playbook-solo").uncheck();
    await expect(goal).not.toBeChecked();
    await expect(page.getByTestId("new-project-playbook-feature")).toBeChecked();

    // With the switch off, only workflows that run without a repository are offered.
    await page.getByTestId("new-project-connect-repository").click();
    const playbooks = page.getByTestId("new-project-playbooks");
    const collab = playbooks.getByTestId("new-project-playbook-collab");
    await expect(collab).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("new-project-playbook-research")).toBeVisible();
    await expect(page.getByTestId("new-project-playbook-feature")).toBeHidden();
    await expect(playbooks.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await collab.check();
    await expect(collab.locator("..").getByText("Roles: collab", { exact: true })).toBeVisible();
    await expect(page.getByTestId("new-project-default-kinds")).toBeChecked();

    const slug = `playbook-e2e-${String(Date.now())}`;
    await page.getByTestId("new-project-slug").fill(slug);
    await page.getByTestId("new-project-save").click();
    await expect(page.getByText("Project created")).toBeVisible({ timeout: UI_TIMEOUT });
    const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    const projectId = ((await row.getAttribute("data-testid")) ?? "").replace(
      "org-project-row-",
      "",
    );
    expect(projectId).not.toBe("");

    await page.keyboard.press("Escape");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);
    await page.getByTestId("settings-modal-tab-workflows").click();
    await expect(
      page
        .getByTestId("settings-role-row")
        .locator("td:first-child")
        .getByText("collab", { exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      page.getByTestId("settings-workflow-group").filter({ hasText: "collab" }),
    ).toBeVisible();
  });

  test("settings adds a workflow and its roles from the library", async ({ page }, testInfo) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `library-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");

    await ensureProviderRuntime(page);
    await attachRepositoryWithToken(page, project.id, fakeGitLab.repoUrl, FAKE_GIT_TOKEN);
    await expect
      .poll(async () => (await client.project.getWebhookStatus.query({ id: project.id })).isSet, {
        timeout: UI_TIMEOUT,
      })
      .toBe(true);
    providerProjectIds.push(project.id);

    await gotoResolved(page, `${origin}/api/go/project/${project.id}`);
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, project.id, "workflows");
    await expect(page.getByTestId("settings-workflows-empty")).toBeVisible({ timeout: UI_TIMEOUT });

    await page.getByTestId("settings-workflow-library").click();
    await expect(page.getByTestId("settings-library-row-goal")).toContainText(
      "also adds Feature, Solo",
      { timeout: UI_TIMEOUT },
    );
    await page.getByTestId("settings-library-add-solo").click();
    await expect(page.getByTestId("settings-library-added-solo")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("settings-library-row-goal")).not.toContainText(
      "also adds Feature, Solo",
    );
    await expect(page.getByTestId("settings-library-row-goal")).toContainText("also adds Feature");

    const workflows = await client.workflow.list.query({ projectId: project.id });
    expect(workflows.map((wf) => wf.name)).toEqual(["solo"]);
    const roleNames = (await client.role.list.query({ projectId: project.id }))
      .map((role) => role.name)
      .sort();
    expect(roleNames).toEqual(["engineer", "validator"]);
  });

  test("wizard probe then settings tabs create role, workflow, memory", async ({ page }) => {
    trpcLog = createTrpcTrafficLog(page);

    const origin = projectBaseURL();
    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");

    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    // Settings are a client-state modal now, not routed pages. A fresh org has
    // no projects, so it isn't in the sidebar yet (projectless orgs are dropped),
    // and project creation lives in the org settings modal's Projects tab — reach
    // it via Account → Organizations rather than the (absent) sidebar org header.
    await ensureProviderRuntime(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    await page.getByTestId("org-add-project").click();
    const stamp = Date.now();
    const slug = `settings-e2e-project-${String(stamp)}`;
    // The create form renders inline in the modal subview (no `new-project-dialog`
    // wrapper), so its fields are located on the page directly. Slug is filled
    // before the repo URL so the form's auto-derive-from-URL doesn't overwrite it.
    await page.getByTestId("new-project-slug").fill(slug);
    await page.getByTestId("new-project-repo").fill(fakeGitLab.repoUrl);
    await page.getByTestId("new-project-token").fill("loopback-fixture-token");

    const probeWait = page.waitForResponse(
      (res) =>
        res.url().includes("/api/trpc") &&
        res.url().includes("probeRepository") &&
        res.request().method() === "POST",
      { timeout: 5_000 },
    );
    const createWait = page.waitForRequest(
      (req) => req.method() === "POST" && req.url().includes("project.createForAccount"),
    );

    await page.getByTestId("new-project-save").click();

    const probeRes = await probeWait;
    expectSealedRequest(probeRes.request(), FAKE_GIT_TOKEN);
    expect(
      probeRes.ok(),
      `probeRepository failed (${String(probeRes.status())}). Ensure the dev server was started with E2E_DB set. See trpc-traffic attachment on failure.`,
    ).toBeTruthy();
    expectSealedRequest(await createWait, FAKE_GIT_TOKEN);
    await expect(page.getByText("Project created")).toBeVisible({ timeout: UI_TIMEOUT });

    // Grab the new project's id from its row (the sidebar uses the same id), close
    // the settings modal, then open the project settings modal from the sidebar
    // gear — the project now exists, so its row is in the sidebar.
    const rowTestId = await page
      .locator('[data-testid^="org-project-row-"]')
      .filter({ hasText: slug })
      .getAttribute("data-testid");
    const projectId = (rowTestId ?? "").replace("org-project-row-", "");
    expect(projectId).not.toBe("");
    providerProjectIds.push(projectId);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      origin,
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await expectProjectSecret(client, seed.organizationId, projectId, FAKE_GIT_TOKEN);
    await page.getByTestId(`org-project-row-${projectId}`).click();
    await expect(page.getByTestId("settings-modal-tab-general")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeHidden();
    // Close the modal with Escape (base-ui dialogs dismiss on Escape) rather than
    // a role/text "Close" locator, which the testid-based suite avoids and which
    // would multi-match if sonner ever enables per-toast close buttons.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeHidden({
      timeout: UI_TIMEOUT,
    });

    await openProjectSettings(page, projectId);
    await expect(page.getByTestId("settings-modal-tab-general")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // Toasts (top-center) linger under headless and overlap the tab bar; make
    // them non-interactive so they don't intercept tab/button clicks.
    await suppressToastPointerEvents(page);

    // ── Workflows & Roles (unified tab) ────────────────────────────────
    await page.getByTestId("settings-modal-tab-workflows").click();
    await page.getByTestId("settings-add-role").click();
    const roleDialog = page.getByTestId("settings-role-dialog");
    // Entering an inline settings subview focuses its navigation, not the first
    // field (which would immediately enter edit mode and open a mobile keyboard).
    await expect(page.getByTestId("settings-modal-back")).toBeFocused();
    await expect(roleDialog.getByTestId("settings-role-name")).not.toBeFocused();
    await roleDialog.getByTestId("settings-role-name").fill("Coordinator-E2E");
    await roleDialog.getByTestId("settings-role-description").fill("Coordinates tasks");
    await fillMilkdown(
      roleDialog.getByTestId("settings-role-system-prompt"),
      "You coordinate tasks for E2E.",
    );
    await roleDialog.getByTestId("settings-role-submit").click();
    await expect(page.getByText("Role created")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(
      page.getByTestId("settings-role-row").filter({ hasText: "Coordinator-E2E" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });

    await page.getByTestId("settings-add-role").click();
    const workerRoleDialog = page.getByTestId("settings-role-dialog");
    await workerRoleDialog.getByTestId("settings-role-name").fill("Worker-E2E");
    await workerRoleDialog.getByTestId("settings-role-description").fill("Implements tasks");
    await fillMilkdown(
      workerRoleDialog.getByTestId("settings-role-system-prompt"),
      "You implement for E2E.",
    );
    await workerRoleDialog.getByTestId("settings-role-submit").click();
    await expect(page.getByText("Role created")).toBeVisible({ timeout: UI_TIMEOUT });

    // Click row to open edit drawer, step the avatar, and confirm the variant
    // survives save + reopen. The drawer hydrates form state on the open
    // transition rather than in an effect, which is exactly the wiring that
    // gets missed when a new field is added.
    await page.getByTestId("settings-role-row").filter({ hasText: "Coordinator-E2E" }).click();
    const roleAvatarDialog = page.getByTestId("settings-role-dialog");
    await expect(roleAvatarDialog).toBeVisible({ timeout: UI_TIMEOUT });
    const avatarPreview = roleAvatarDialog.getByTestId("settings-role-avatar-preview");
    await expect(avatarPreview).toHaveAttribute("data-variant", "0");
    for (let i = 0; i < 3; i++) {
      await roleAvatarDialog.getByTestId("settings-role-avatar-next").click();
    }
    await expect(avatarPreview).toHaveAttribute("data-variant", "3");
    // Stepping back once must land on 2 — the ring is reversible, not a shuffle.
    await roleAvatarDialog.getByTestId("settings-role-avatar-prev").click();
    await expect(avatarPreview).toHaveAttribute("data-variant", "2");
    await roleAvatarDialog.getByTestId("settings-role-submit").click();
    await expect(roleAvatarDialog).toBeHidden({ timeout: UI_TIMEOUT });

    await page.getByTestId("settings-role-row").filter({ hasText: "Coordinator-E2E" }).click();
    const reopenedRoleDialog = page.getByTestId("settings-role-dialog");
    await expect(reopenedRoleDialog).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(reopenedRoleDialog.getByTestId("settings-role-avatar-preview")).toHaveAttribute(
      "data-variant",
      "2",
    );

    // Clicking the face uploads a custom image (staged until Save); × reverts
    // to the generated face at the same variant.
    await reopenedRoleDialog
      .getByTestId("settings-role-image-input")
      .setInputFiles({ name: "role.png", mimeType: "image/png", buffer: solidPng(300, 300) });
    const rolePreview = reopenedRoleDialog.getByTestId("settings-role-avatar-preview");
    await expect(rolePreview).toHaveAttribute("data-custom-image", "true");
    await expect(reopenedRoleDialog.getByTestId("settings-role-avatar-next")).toBeDisabled();
    await reopenedRoleDialog.getByTestId("settings-role-submit").click();
    await expect(reopenedRoleDialog).toBeHidden({ timeout: UI_TIMEOUT });
    const coordinatorRow = page
      .getByTestId("settings-role-row")
      .filter({ hasText: "Coordinator-E2E" });
    await expect(coordinatorRow.locator('img[src^="/api/images/"]')).toHaveCount(1, {
      timeout: UI_TIMEOUT,
    });

    await coordinatorRow.click();
    const imageRoleDialog = page.getByTestId("settings-role-dialog");
    const savedPreview = imageRoleDialog.getByTestId("settings-role-avatar-preview");
    await expect(savedPreview).toHaveAttribute("data-custom-image", "true");
    await imageRoleDialog.getByTestId("settings-role-image").hover();
    await imageRoleDialog.getByTestId("settings-role-image-remove").click();
    await expect(savedPreview).toHaveAttribute("data-custom-image", "false");
    await expect(savedPreview).toHaveAttribute("data-variant", "2");
    await imageRoleDialog.getByTestId("settings-role-submit").click();
    await expect(imageRoleDialog).toBeHidden({ timeout: UI_TIMEOUT });
    await expect(coordinatorRow.locator('img[src^="/api/images/"]')).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });

    // ── Workflows ─────────────────────────────────────────────────────
    // A workflow is created with just a name + coordinator; participant roles
    // are attached afterward by expanding its row.
    await page.getByTestId("settings-add-workflow").click();
    const wfDialog = page.getByTestId("settings-workflow-dialog");
    await wfDialog.getByTestId("settings-workflow-name").fill("Default-E2E");
    // Pick the coordinator with the mouse. This exercises a Base UI Select
    // popup inside a (Radix Dialog) modal: Radix locks `body` to
    // `pointer-events: none` while the modal is open, and the popup portals to
    // `<body>`, so without `pointer-events-auto` on the popup the option is not
    // clickable (Playwright actionability rejects it) even though keyboard nav
    // still works. Unconditional click guards that regression.
    const coordTrigger = wfDialog.getByTestId("settings-workflow-coordinator-trigger");
    await coordTrigger.click();
    await page
      .getByTestId("settings-workflow-coordinator-option")
      .filter({ hasText: "Coordinator-E2E" })
      .click();
    await expect(coordTrigger).toContainText("Coordinator-E2E", { timeout: UI_TIMEOUT });
    await wfDialog.getByTestId("settings-workflow-submit").click();
    await expect(page.getByText("Workflow created")).toBeVisible({ timeout: UI_TIMEOUT });
    const wfGroup = page.getByTestId("settings-workflow-group").filter({ hasText: "Default-E2E" });
    await expect(wfGroup).toBeVisible({ timeout: UI_TIMEOUT });

    // Membership lives in an expanded detail row, which is a SIBLING of the
    // workflow row rather than a child — so the picker and the member rows are
    // located on the page, not inside `wfGroup`. Only one workflow exists here.
    await wfGroup.click();
    const coordinatorMember = page
      .getByTestId("settings-workflow-role-row")
      .filter({ hasText: "Coordinator-E2E" });
    const coordinatorOverride = coordinatorMember.getByTestId("settings-workflow-agent-override");
    await expect(coordinatorOverride).toHaveText("Default");
    await coordinatorOverride.click();
    const workflowOverrideHeading = page.getByText("Workflow override", { exact: true });
    await expect(workflowOverrideHeading).toBeVisible();
    await expect(page.getByRole("button", { name: "Use role default" })).toBeDisabled();
    // Popover contents (and the adapter/model/effort menus nested inside them)
    // are portalled. Their events must stay within this control instead of
    // bubbling through React to the member row and opening role editing.
    await workflowOverrideHeading.click();
    await expect(page.getByTestId("settings-role-dialog")).toBeHidden();
    await coordinatorOverride.click();

    await page.getByTestId("settings-workflow-add-role").click();
    await page
      .getByTestId("settings-workflow-add-role-option")
      .filter({ hasText: "Worker-E2E" })
      .click();
    await expect(
      page.getByTestId("settings-workflow-role-row").filter({ hasText: "Worker-E2E" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });

    // The roles table reports the same membership without any hover.
    await expect(
      page.getByTestId("settings-role-row").filter({ hasText: "Worker-E2E" }),
    ).toContainText("Default-E2E", { timeout: UI_TIMEOUT });

    // Open the workflow edit dialog, then close.
    await wfGroup.getByTestId("settings-workflow-edit").click();
    await expect(page.getByTestId("settings-workflow-dialog")).toBeVisible({ timeout: UI_TIMEOUT });
    await page
      .getByTestId("settings-workflow-dialog")
      .getByRole("button", { name: "Cancel" })
      .click();

    // ── Memories ──────────────────────────────────────────────────────
    await page.getByTestId("settings-modal-tab-memories").click();
    // A fresh project only has the reserved `unc` kind (hidden from the list),
    // so create a custom kind to file the memory under.
    await createMemoryKind(page, { name: "playwright-notes", description: "E2E kind" });
    await page.getByTestId("settings-add-memory").click();
    const memDialog = page.getByTestId("settings-memory-dialog");
    await memDialog.getByTestId("settings-memory-kind").selectOption({ label: "playwright-notes" });
    await memDialog.getByTestId("settings-memory-description").fill("E2E notes");
    await fillMilkdown(
      memDialog.getByTestId("settings-memory-content"),
      "Created from Playwright.",
    );
    await memDialog.getByTestId("settings-memory-submit").click();
    // Generous timeouts here: `memory.create` is the heaviest mutation in this
    // spec. The first one in a process pays the embedding-model load + first ONNX
    // inference, and under a full-suite run the headless browser is CPU/IO-starved
    // (the model download/warmup + other specs contend), so the create can take
    // tens of seconds to resolve client-side. The durable memory row is the primary
    // success signal — it persists, unlike the toast, which Sonner auto-dismisses
    // after 4s. Both waits are well under the 120s serial group budget.
    await expect(
      page.getByTestId("settings-memory-row").filter({ hasText: "E2E notes" }),
    ).toBeVisible({
      timeout: MEMORY_TIMEOUT,
    });
    await expect(page.getByText("Memory created")).toBeVisible({ timeout: MEMORY_TIMEOUT });

    // The kind shows up in its own table below Memories.
    await expect(
      page.getByTestId("settings-kind-row").filter({ hasText: "playwright-notes" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });

    // Graph view toggle, and back to the table.
    await page.locator('[aria-label="Mindmap view"]').click();
    await expect(page.getByTestId("settings-memory-row")).toHaveCount(0);
    await page.locator('[aria-label="List view"]').click();
    await expect(
      page.getByTestId("settings-memory-row").filter({ hasText: "E2E notes" }),
    ).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    // ── Documents ─────────────────────────────────────────────────────
    // Its own tab, and the vocabulary is project-scoped: a fresh project has
    // only the reserved `general` kind until someone adds one here.
    await page.getByTestId("settings-modal-tab-documents").click();
    await expect(
      page.getByTestId("settings-document-kind-row").filter({ hasText: "general" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await createDocumentKind(page, { name: "runbook", description: "E2E document kind" });
    await expect(
      page.getByTestId("settings-document-kind-row").filter({ hasText: "runbook" }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    // The reserved kind is undeletable, so its edit form offers no Remove.
    await page.getByTestId("settings-document-kind-row").filter({ hasText: "general" }).click();
    await expect(page.getByTestId("settings-document-kind-dialog")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("settings-document-kind-delete")).toHaveCount(0);
    await page
      .getByTestId("settings-document-kind-dialog")
      .getByRole("button", { name: "Cancel" })
      .click();
  });

  /**
   * Workflow KIND authoring, which is the only human path to a collab workflow
   * now that project creation seeds nothing.
   *
   * The test above creates a workflow without ever touching the kind control, so
   * it passes just as happily against a form that renders a beautiful segmented
   * picker and still sends only `isGoalWorkflow`. Everything here asserts the
   * PERSISTED flags through the tRPC back-channel rather than what the control
   * looks like — including the round trip back to standard, because collab-ness
   * is deliberately mutable and silently one-way conversion is the regression
   * that would hurt most.
   */
  test("workflow kind: create collab and goal, convert standard↔collab, chip and empty state, delegation", async ({
    page,
  }, testInfo) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    // A project of its own, created through the back-channel so the surface
    // under test starts genuinely empty — no role or workflow.
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `wfkind-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
    const projectId = project.id;
    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectId, "workflows");

    // ── Empty states on a freshly created project ─────────────────────
    // Only the Manager role is seeded. It is pinned in the roles table but no
    // workflow can use it, so "Add workflow" stays disabled and the workflows
    // placeholder must name the role prerequisite rather than leaving a
    // disabled button unexplained.
    const workflowsEmpty = page.getByTestId("settings-workflows-empty");
    await expect(workflowsEmpty).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(workflowsEmpty).toContainText("needs at least one role first");
    await expect(page.getByTestId("settings-add-workflow")).toBeDisabled();
    const managerRow = page.locator('[data-testid="settings-role-row"][data-manager-role="true"]');
    await expect(managerRow).toBeVisible();
    await expect(managerRow).toContainText("Manager tasks");
    await expect(page.getByTestId("settings-roles-empty")).toHaveCount(0);

    await expect(page.getByTestId("settings-modal-tab-queues")).toHaveCount(0);

    // The empty state's own action is the way out of it.
    await workflowsEmpty.getByRole("button", { name: "Add role" }).click();
    const roleDialog = page.getByTestId("settings-role-dialog");
    await roleDialog.getByTestId("settings-role-name").fill("Facilitator-Kind");
    await roleDialog.getByTestId("settings-role-description").fill("Facilitates");
    await fillMilkdown(roleDialog.getByTestId("settings-role-system-prompt"), "You facilitate.");
    await roleDialog.getByTestId("settings-role-submit").click();
    await expect(
      page.getByTestId("settings-role-row").filter({ hasText: "Facilitator-Kind" }),
    ).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(page.getByTestId("settings-workflows-empty")).toContainText(
      "add a workflow to define",
    );

    async function pickCoordinator(dialog: ReturnType<typeof page.getByTestId>): Promise<void> {
      const trigger = dialog.getByTestId("settings-workflow-coordinator-trigger");
      await trigger.click();
      await page
        .getByTestId("settings-workflow-coordinator-option")
        .filter({ hasText: "Facilitator-Kind" })
        .click();
      await expect(trigger).toContainText("Facilitator-Kind", { timeout: UI_TIMEOUT });
    }

    async function workflowNamed(name: string) {
      const list = await client.workflow.list.query({ projectId });
      const found = list.find((w) => w.name === name);
      if (!found) throw new Error(`Workflow ${name} not found`);
      return found;
    }

    /**
     * Wait for a workflow write to actually land.
     *
     * NOT the success toast: this test performs four workflow writes back to
     * back, and Sonner keeps each toast up for ~4s, so a second "Workflow
     * created" assertion matches the FIRST one instantly and the test races on
     * while the mutation is still in flight (which is exactly how this spec
     * failed the first time it ran). The subview form closes only in
     * `onSuccess`, so its disappearance is the honest signal.
     */
    async function waitForWorkflowWrite(): Promise<void> {
      await expect(page.getByTestId("settings-workflow-dialog")).toBeHidden({
        timeout: UI_TIMEOUT,
      });
    }

    // ── Create a COLLAB workflow ──────────────────────────────────────
    await page.getByTestId("settings-add-workflow").click();
    const collabDialog = page.getByTestId("settings-workflow-dialog");
    await collabDialog.getByTestId("settings-workflow-name").fill("Collabflow-Kind");
    await pickCoordinator(collabDialog);
    await collabDialog.getByTestId("settings-workflow-kind-collab").click();
    // The description under the control tracks the selection — the meaning of
    // the choice is on screen, not behind a hover.
    await expect(collabDialog.getByTestId("settings-workflow-kind-toggle")).toBeVisible();
    await expect(collabDialog).toContainText("Conversational work");
    // Delegation only shapes the standard coordinator prompt.
    await expect(collabDialog.getByTestId("settings-workflow-delegation-toggle")).toHaveCount(0);

    // The one durable screenshot: the kind control itself, with Collab
    // selected. Pinned rather than masked — the three segments carry fixed
    // labels and no project data, so nothing in this locator varies per run.
    await expect(collabDialog.getByTestId("settings-workflow-kind-toggle")).toHaveScreenshot(
      "workflow-kind-control-collab.png",
      { animations: "disabled", caret: "hide" },
    );

    await collabDialog.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();

    const collabWf = await workflowNamed("Collabflow-Kind");
    expect(collabWf.isCollabWorkflow).toBe(true);
    expect(collabWf.isGoalWorkflow).toBe(false);

    // The list marks it, mirroring the goal marker.
    const collabGroup = page
      .getByTestId("settings-workflow-group")
      .filter({ hasText: "Collabflow-Kind" });
    await expect(collabGroup.getByTestId("settings-workflow-collab-chip")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(collabGroup.getByTestId("settings-workflow-goal-chip")).toHaveCount(0);

    // ── Create a GOAL workflow ────────────────────────────────────────
    // Same control, different segment: proves the union → {isGoalWorkflow,
    // isCollabWorkflow} conversion is a real mapping and not a hardcoded pair.
    await page.getByTestId("settings-add-workflow").click();
    const goalDialog = page.getByTestId("settings-workflow-dialog");
    await goalDialog.getByTestId("settings-workflow-name").fill("Goalflow-Kind");
    await pickCoordinator(goalDialog);
    await goalDialog.getByTestId("settings-workflow-kind-goal").click();
    await goalDialog.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();

    const goalWf = await workflowNamed("Goalflow-Kind");
    expect(goalWf.isGoalWorkflow).toBe(true);
    expect(goalWf.isCollabWorkflow).toBe(false);

    // ── Convert an existing STANDARD workflow to collab, and back ─────
    await page.getByTestId("settings-add-workflow").click();
    const stdDialog = page.getByTestId("settings-workflow-dialog");
    await stdDialog.getByTestId("settings-workflow-name").fill("Stdflow-Kind");
    await pickCoordinator(stdDialog);
    // Standard is the default: submitted without touching the control at all.
    await stdDialog.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();
    await expect(
      page.getByTestId("settings-workflow-group").filter({ hasText: "Stdflow-Kind" }),
    ).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    const stdWf = await workflowNamed("Stdflow-Kind");
    expect(stdWf.isGoalWorkflow).toBe(false);
    expect(stdWf.isCollabWorkflow).toBe(false);

    const stdGroup = page
      .getByTestId("settings-workflow-group")
      .filter({ hasText: "Stdflow-Kind" });
    await stdGroup.getByTestId("settings-workflow-edit").click();
    const editToCollab = page.getByTestId("settings-workflow-dialog");
    // The saved kind is reflected back into the control, not reset to Standard.
    await expect(editToCollab.getByTestId("settings-workflow-kind-regular")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await editToCollab.getByTestId("settings-workflow-kind-collab").click();
    // Changing an existing workflow's kind warns, and says the one thing people
    // assume otherwise: existing tasks keep the kind they were created with.
    await expect(editToCollab.getByTestId("settings-workflow-kind-change-note")).toContainText(
      "keep the type they were created with",
    );
    await editToCollab.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();
    await expect(stdGroup.getByTestId("settings-workflow-collab-chip")).toBeVisible({
      timeout: UI_TIMEOUT,
    });

    const converted = await workflowNamed("Stdflow-Kind");
    expect(converted.isCollabWorkflow).toBe(true);
    expect(converted.isGoalWorkflow).toBe(false);

    // …and back. Collab-ness is mutable in both directions.
    await stdGroup.getByTestId("settings-workflow-edit").click();
    const editBack = page.getByTestId("settings-workflow-dialog");
    await expect(editBack.getByTestId("settings-workflow-kind-collab")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await editBack.getByTestId("settings-workflow-kind-regular").click();
    await editBack.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();
    await expect(stdGroup.getByTestId("settings-workflow-collab-chip")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });

    const reverted = await workflowNamed("Stdflow-Kind");
    expect(reverted.isCollabWorkflow).toBe(false);
    expect(reverted.isGoalWorkflow).toBe(false);
    expect(reverted.delegationStyle).toBe("focused");

    // ── Opt the standard workflow into Fan-out delegation ─────────────
    await stdGroup.getByTestId("settings-workflow-edit").click();
    const editDelegation = page.getByTestId("settings-workflow-dialog");
    await expect(
      editDelegation.getByTestId("settings-workflow-delegation-focused"),
    ).toHaveAttribute("aria-pressed", "true");
    await editDelegation.getByTestId("settings-workflow-delegation-fan_out").click();
    await expect(editDelegation).toContainText("parallelize work across multiple workers");
    await editDelegation.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();
    expect((await workflowNamed("Stdflow-Kind")).delegationStyle).toBe("fan_out");

    await stdGroup.getByTestId("settings-workflow-edit").click();
    const reopened = page.getByTestId("settings-workflow-dialog");
    await expect(reopened.getByTestId("settings-workflow-delegation-fan_out")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await reopened.getByTestId("settings-workflow-submit").click();
    await waitForWorkflowWrite();
  });

  test("Manager role: the pinned row edits only its agent and prompt additions", async ({
    page,
  }, testInfo) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `mgrrole-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
    const projectId = project.id;
    const managerRole = async () => {
      const rows = await client.role.list.query({ projectId, includeManager: true });
      const found = rows.find((r) => r.name === "Manager");
      if (!found) throw new Error("Manager role not found");
      return found;
    };
    expect(await managerRole()).toMatchObject({
      systemPrompt: "",
      agent: { type: "claude", model: "opus" },
    });
    // The agent picker offers the models of the account's runtimes.
    await ensureProviderRuntime(page);

    await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectId, "workflows");

    const managerRow = page.locator('[data-testid="settings-role-row"][data-manager-role="true"]');
    await expect(managerRow).toBeVisible({ timeout: UI_TIMEOUT });
    await managerRow.click();
    const dialog = page.getByTestId("settings-role-dialog");
    await expect(dialog.getByTestId("settings-role-name-fixed")).toHaveText("Manager");
    for (const id of [
      "settings-role-name",
      "settings-role-avatar-preview",
      "settings-role-scope-project",
      "settings-role-is-validator",
      "settings-role-description",
    ])
      await expect(dialog.getByTestId(id)).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /^Archive/ })).toHaveCount(0);
    const model = dialog.locator("#role-agent-model");
    await expect(model).toContainText("opus");
    await model.click();
    await page.getByRole("option", { name: /^sonnet\b/ }).click();
    await expect(model).toContainText("sonnet");
    const additions = dialog.getByTestId("settings-role-system-prompt");
    await expect(additions).toContainText("Prompt additions");
    await fillMilkdown(additions, "Prefer small tasks.");
    await dialog.getByTestId("settings-role-submit").click();
    await expect(dialog).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(await managerRole()).toMatchObject({
      name: "Manager",
      systemPrompt: "Prefer small tasks.",
      agent: { type: "claude", model: "sonnet" },
    });

    await managerRow.click();
    const reopened = page.getByTestId("settings-role-dialog");
    await expect(reopened.getByTestId("settings-role-system-prompt")).toContainText(
      "Prefer small tasks.",
      { timeout: UI_TIMEOUT },
    );
    await expect(reopened.locator("#role-agent-model")).toContainText("sonnet");
  });
});

/**
 * Attaching a repository to a REPO-LESS project.
 *
 * The repository section saves one field per row, and `project.update` only
 * accepts the repo columns as a complete set — so before the attach panel
 * existed, this transition was simply not reachable from the UI. These tests
 * are about the write actually being one write: a panel that renders three
 * fields and fires three mutations would satisfy a screenshot and nothing else.
 *
 * Every token here is a fixture string. Real credentials must never reach a
 * spec, a fixture or a committed PNG.
 */
const FAKE_GIT_TOKEN = "loopback-fixture-token";

function expectSealedRequest(request: Request, plaintext: string): void {
  const body = request.postData();
  expect(body).not.toBeNull();
  expect(body).not.toContain(plaintext);
  for (const field of [
    "envelope",
    "v",
    "bind",
    "purpose",
    "target",
    "label",
    "kid",
    "enc",
    "ct",
    "last4",
  ]) {
    expect(body).toContain(`"${field}"`);
  }
}

async function expectProjectSecret(
  client: ReturnType<typeof createTrpcClient>,
  accountId: string,
  projectId: string,
  plaintext: string,
) {
  const projection = await client.e2e.inspectSecrets.query({ accountId });
  const rows = projection.secrets.filter(
    (row) => row.scope === "project" && row.scopeId === projectId,
  );
  expect(rows).toEqual([
    {
      scope: "project",
      scopeId: projectId,
      name: "git_token",
      kid: expect.any(String),
      ciphertext: expect.stringMatching(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
      last4: computeLast4(plaintext),
      bindPurpose: "git-token",
      bindTarget: new URL(fakeGitLab.repoUrl).origin,
      bindLabel: "",
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain(plaintext);
  const key = await client.account.publicKey.query({ accountId });
  expect(rows[0]?.kid).toBe(key.kid);
  for (const row of rows) expect(storedSealedEnvelope(row).v).toBe(2);
  return rows[0];
}

/** Counts `project.update` calls, including ones batched with other procedures
 *  (httpBatchLink joins names in the path: `/api/trpc/a.b,c.d?batch=1`). */
function countProjectUpdates(page: Page): {
  count: () => number;
  requests: Request[];
  dispose: () => void;
} {
  let n = 0;
  const requests: Request[] = [];
  const onRequest = (req: Request) => {
    if (req.method() !== "POST") return;
    const url = req.url();
    if (!url.includes("/api/trpc/")) return;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return;
    }
    const segment = decodeURIComponent(parsed.pathname.split("/api/trpc/")[1] ?? "");
    const count = segment.split(",").filter((name) => name === "project.update").length;
    n += count;
    if (count > 0) requests.push(req);
  };
  page.on("request", onRequest);
  return {
    count: () => n,
    requests,
    dispose: () => {
      page.off("request", onRequest);
    },
  };
}

test.describe("Project settings — attach a repository", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-attach-${unique}@example.com`,
      password: "password12345",
      handle: `pwattach-${unique}`,
      organizationHandle: `attach-e2e-org-${unique}`,
    });
  });

  /** Logs the browser in, then returns a tRPC client on the SAME session — the
   *  DB reader these tests assert the persisted row through. */
  async function loginAndClient(page: Page, connectRuntime = true) {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    if (connectRuntime) await ensureProviderRuntime(page);
    return createTrpcClient(projectBaseURL(), cookieHeader);
  }

  /** A repo-less project: `createForAccount` with all four repo fields omitted. */
  async function createRepoLessProject(
    client: ReturnType<typeof createTrpcClient>,
    label: string,
  ): Promise<string> {
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `attach-${label}-${String(Date.now()).slice(-8)}${crypto.randomUUID().slice(0, 4)}`,
    });
    if (!project) throw new Error("Failed to create repo-less project");
    expect(project.repoUrl).toBeNull();
    return project.id;
  }

  /** Opens the attach subview from the repo-less project's Repository row. */
  async function openAttachForm(page: Page) {
    await page.getByTestId("project-repo-attach-open").click();
    const panel = page.getByTestId("project-repo-attach-panel");
    await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
    return panel;
  }

  /** Step 1 → the probe → step 2 with the branch the remote reported. */
  async function probeToBranchStep(panel: Locator, repoUrl: string) {
    await panel.getByTestId("project-repo-attach-url").fill(repoUrl);
    await panel.getByTestId("project-repo-attach-token").fill(FAKE_GIT_TOKEN);
    await panel.getByTestId("project-repo-attach-next").click();
    await expect(panel.getByTestId("project-repo-attach-branch")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  }

  test("repository verification requires a connected key-serving runtime", async ({ page }) => {
    const client = await loginAndClient(page, false);
    const projectId = await createRepoLessProject(client, "offline");
    await page.goto("/home");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);
    const panel = await openAttachForm(page);
    await panel.getByTestId("project-repo-attach-url").fill(fakeGitLab.repoUrl);
    await panel.getByTestId("project-repo-attach-token").fill(FAKE_GIT_TOKEN);
    await expect(panel.getByTestId("project-repo-attach-next")).toBeDisabled();
    await expect(panel).toContainText("Connect a runtime to verify the repository.");
    expect((await client.project.get.query({ id: projectId })).repoUrl).toBeNull();
  });

  test("attach form writes URL, branch and token in ONE mutation and derives the provider", async ({
    page,
  }) => {
    const client = await loginAndClient(page);
    const projectId = await createRepoLessProject(client, "one");
    const hookPath = `/api/webhooks/${projectId}`;
    const hold = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    registrations.set(hookPath, async (command) => {
      started.resolve(undefined);
      await hold.promise;
      const register = fakeGitLabRuntimeResults(fakeGitLab).registerWebhook;
      if (!register) throw new Error("Missing fake GitLab registerWebhook handler");
      return register(command);
    });
    const updates = countProjectUpdates(page);

    await page.goto("/home");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);

    const panel = await openAttachForm(page);
    const repoUrl = fakeGitLab.repoUrl;
    await probeToBranchStep(panel, repoUrl);
    // The branch field moves the caret to the end one frame after it gains
    // focus. `fill` focuses, selects all and types, so a select-all that lands
    // before that frame collapses and the value gets appended. Focus first and
    // let the frame pass.
    const branch = panel.getByTestId("project-repo-attach-branch");
    await branch.focus();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
    await branch.fill("main");
    await expect(branch).toHaveValue("main");
    await panel.getByTestId("project-repo-attach-submit").click();

    // The confirmation gates the mutation: nothing is written until it is taken.
    const confirm = page.getByTestId("project-repo-attach-confirm");
    await expect(confirm).toBeVisible({ timeout: UI_TIMEOUT });
    expect(updates.count()).toBe(0);
    // The confirm nests in Settings: an outside press closes only it, writing nothing.
    await page.mouse.click(5, 5);
    await expect(confirm).toBeHidden();
    await expect(panel).toBeVisible();
    expect(updates.count()).toBe(0);
    await panel.getByTestId("project-repo-attach-submit").click();
    await expect(confirm).toBeVisible({ timeout: UI_TIMEOUT });
    const webhook = page.getByTestId("settings-webhook-setup");
    try {
      await confirm.getByTestId("project-repo-attach-confirm-submit").click();
      await expect(panel).toBeHidden({ timeout: UI_TIMEOUT });
      await expect(page.getByTestId("project-repo-less-note")).toBeHidden();
      await expect(page.locator("#project-repo-url")).toBeEnabled({ timeout: UI_TIMEOUT });
      await expect(page.locator("#project-default-branch")).toBeEnabled();
      await expect(page.getByTestId("settings-git-token-open")).toBeEnabled();
      await expect(webhook).toHaveText("Register", { timeout: UI_TIMEOUT });
      await expect(webhook).toBeEnabled();
      await started.promise;
    } finally {
      hold.resolve(undefined);
      registrations.delete(hookPath);
    }
    await expect(webhook).toHaveText("Re-register", { timeout: UI_TIMEOUT });
    providerProjectIds.push(projectId);

    // ── the persisted row ───────────────────────────────────────────────
    const stored = await client.project.get.query({ id: projectId });
    expect(stored.repoUrl).toBe(repoUrl);
    expect(stored.defaultBranch).toBe("main");
    expect(stored.gitToken).toEqual({ last4: computeLast4(FAKE_GIT_TOKEN) });
    // Derived server-side from the URL. The client never sends `gitProvider`.
    expect(stored.gitProvider).toBe("gitlab");
    // The point of the panel: one call, not one per field.
    expect(updates.count()).toBe(1);
    const attachRequest = updates.requests[0];
    if (!attachRequest) throw new Error("Missing attach request");
    expectSealedRequest(attachRequest, FAKE_GIT_TOKEN);
    const firstSecret = await expectProjectSecret(
      client,
      seed.organizationId,
      projectId,
      FAKE_GIT_TOKEN,
    );
    await expect(page.getByTestId("settings-git-token-open")).toHaveText("••••oken · Replace");

    // Replacement exposes only a mask; an empty form cannot erase the stored token.
    await page.getByTestId("settings-git-token-open").click();
    const replacement = page.getByTestId("settings-git-token-input");
    await expect(replacement).toHaveValue("");
    await expect(page.getByTestId("settings-git-token-submit")).toBeDisabled();
    expect(updates.count()).toBe(1);
    const shortToken = "short-token";
    await replacement.fill(shortToken);
    await page.getByTestId("settings-git-token-submit").click();
    await expect(page.getByTestId("settings-git-token-form")).toBeHidden({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("settings-git-token-open")).toHaveText("•••• · Replace");
    const replaced = await client.project.get.query({ id: projectId });
    expect(replaced.gitToken).toEqual({ last4: null });
    const secondSecret = await expectProjectSecret(
      client,
      seed.organizationId,
      projectId,
      shortToken,
    );
    expect(secondSecret?.ciphertext).not.toBe(firstSecret?.ciphertext);
    expect(updates.count()).toBe(2);
    const replacementRequest = updates.requests[1];
    if (!replacementRequest) throw new Error("Missing token replacement request");
    expectSealedRequest(replacementRequest, shortToken);
    updates.dispose();
  });

  test("a webhook registration failure opens settings with Register focused", async ({ page }) => {
    const client = await loginAndClient(page);
    const projectId = await createRepoLessProject(client, "hook-denied");
    const hookPath = `/api/webhooks/${projectId}`;
    registrations.set(hookPath, () => ({
      ok: false,
      error: { class: "forbidden", message: "private provider detail", httpStatus: 403 },
    }));
    try {
      await page.goto("/home");
      const action = page.getByRole("button", { name: "Open webhook settings", exact: true });
      await expect(action).toHaveCount(0);
      await client.project.update.mutate({
        id: projectId,
        repoUrl: fakeGitLab.repoUrl,
        defaultBranch: "main",
        gitToken: await sealForAccount(
          client,
          seed.organizationId,
          FAKE_GIT_TOKEN,
          fakeGitLab.repoUrl,
        ),
      });
      const notice = page.getByTestId("notice-bar");
      await expect(notice).toContainText("Use a token with the api scope", { timeout: UI_TIMEOUT });
      await expect(notice).not.toContainText("private provider detail");
      await action.click();
      const webhook = page.getByTestId("settings-webhook-setup");
      await expect(webhook).toHaveText("Register");
      await expect(webhook).toBeFocused();
      await expect(webhook).toBeInViewport();
    } finally {
      registrations.delete(hookPath);
    }
  });

  test("a rejected repository surfaces the server message form-level and writes nothing", async ({
    page,
  }) => {
    const client = await loginAndClient(page);
    const projectId = await createRepoLessProject(client, "bad");
    const updates = countProjectUpdates(page);

    await page.goto("/home");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);

    const panel = await openAttachForm(page);

    // Empty submit is the one case the client can judge alone: its own
    // errors, no probe, no confirmation, no request.
    await panel.getByTestId("project-repo-attach-next").click();
    await expect(panel.getByText("Repository URL is required.")).toBeVisible();
    await expect(panel.getByText("Git token is required.")).toHaveCount(0);
    await expect(page.getByTestId("project-repo-attach-confirm")).toBeHidden();
    expect(updates.count()).toBe(0);

    // A URL with no project path parses as a URL (so the client lets it
    // through) and is rejected by the server's provider inference at the probe.
    await panel.getByTestId("project-repo-attach-url").fill("https://example.com");
    await panel.getByTestId("project-repo-attach-token").fill(FAKE_GIT_TOKEN);
    await panel.getByTestId("project-repo-attach-next").click();

    // Form-level, not pinned to a field: the server collapses every provider
    // failure into one unstructured message, and a GitHub 404 is deliberately
    // ambiguous between "missing repo" and "token cannot see it".
    const error = panel.getByTestId("project-repo-attach-error");
    await expect(error).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(error).toContainText(/project path/i);
    await expect(panel.getByTestId("project-repo-attach-branch")).toBeHidden();
    await expect(page.getByTestId("project-repo-attach-confirm")).toBeHidden();

    // No partial write: the project is still repo-less in every column.
    const stored = await client.project.get.query({ id: projectId });
    expect(stored.repoUrl).toBeNull();
    expect(stored.defaultBranch).toBeNull();
    expect(stored.gitToken).toBeNull();
    const projection = await client.e2e.inspectSecrets.query({ accountId: seed.organizationId });
    expect(
      projection.secrets.filter((row) => row.scope === "project" && row.scopeId === projectId),
    ).toEqual([]);
    expect(stored.gitProvider).toBeNull();
    // The probe refused it, so the update was never sent.
    expect(updates.count()).toBe(0);
    updates.dispose();
  });

  test("confirmation is unconditional and cancelling attaches nothing", async ({ page }) => {
    const client = await loginAndClient(page);
    // A project created seconds ago: no agents at all, live or otherwise. The
    // confirmation must still appear — `invalidateAgentExecutionTargets` fences
    // stopped and completed sessions too, so a count-gated dialog would skip
    // the warning for a project it still destroys, and any count read in the
    // client races an agent created between render and submit.
    const projectId = await createRepoLessProject(client, "cancel");
    const updates = countProjectUpdates(page);

    await page.goto("/home");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);

    const panel = await openAttachForm(page);
    await probeToBranchStep(panel, fakeGitLab.repoUrl);
    await panel.getByTestId("project-repo-attach-submit").click();

    const confirm = page.getByTestId("project-repo-attach-confirm");
    await expect(confirm).toBeVisible({ timeout: UI_TIMEOUT });
    // The copy must name the real population, not "running agents".
    await expect(confirm).toContainText("every agent session on it");
    await expect(confirm).toContainText("running, stopped and completed");
    // ...and it must not overpromise. Teardown is an attempt with no guarantee
    // behind it — there are reachable shapes where it never happens at all, so
    // the copy states the attempt and stops. See
    // `tests/engine/execution-repo-invalidation-teardown.test.ts`.
    await expect(confirm).toContainText("only attempted, not guaranteed");
    await expect(confirm).toContainText("may never happen");

    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toBeHidden({ timeout: UI_TIMEOUT });

    // Cancelling is not a slow attach: no mutation, and the row is untouched.
    expect(updates.count()).toBe(0);
    const stored = await client.project.get.query({ id: projectId });
    expect(stored.repoUrl).toBeNull();
    expect(stored.gitToken).toBeNull();
    const projection = await client.e2e.inspectSecrets.query({ accountId: seed.organizationId });
    expect(
      projection.secrets.filter((row) => row.scope === "project" && row.scopeId === projectId),
    ).toEqual([]);
    await expect(panel).toBeVisible();
    updates.dispose();
  });

  test("attach panel matches its screenshot", async ({ page }) => {
    const client = await loginAndClient(page);
    const projectId = await createRepoLessProject(client, "shot");

    await page.goto("/home");
    await openProjectSettings(page, projectId);
    await suppressToastPointerEvents(page);

    const panel = await openAttachForm(page);
    // Pinned, not masked: fixed strings in every field, and the token field is
    // `type="password"` so the fixture token renders as dots — no value of any
    // kind reaches the PNG. A github.com URL, so the permission hint shows.
    await panel
      .getByTestId("project-repo-attach-url")
      .fill("https://github.com/example/attach-e2e");
    await panel.getByTestId("project-repo-attach-token").fill(FAKE_GIT_TOKEN);
    await panel.getByTestId("project-repo-attach-url").blur();

    await expect(panel).toHaveScreenshot("project-repo-attach-panel.png", {
      animations: "disabled",
      caret: "hide",
    });

    // The permission list sits behind the hint's tooltip, narrowed to the
    // provider the URL names.
    await panel.getByTestId("git-token-permissions").hover();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await expect(tooltip).toContainText("Contents, Pull requests, Issues, Webhooks, Workflows");
    await expect(tooltip).toContainText("Actions, Commit statuses");
    await expect(tooltip).toContainText("GitHub — fine-grained token");
    await expect(tooltip).toContainText("Administration (Read)");
    await expect(tooltip).toContainText("Checks posted by other apps stay invisible.");
    await expect(tooltip).toContainText("GitHub — classic token");
    await expect(tooltip).toContainText("repo, workflow");
    await expect(tooltip).toContainText("Sees every check, including ones posted by other apps.");
    await expect(tooltip).not.toContainText(/Checks, Actions|Actions, Checks|Checks \(Read\)/);
    await expect(tooltip).not.toContainText("Email addresses");
    await expect(tooltip).not.toContainText("GitLab");
  });
});

test("App-covered project settings show App delivery and retain PAT hook controls", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-hook-source-${unique}@example.com`,
    password: "password12345",
    handle: `hook-source-${unique}`,
    organizationHandle: `hook-source-org-${unique}`,
  });
  await loginViaApi(page, seed);
  const client = createTrpcClient(
    projectBaseURL(),
    (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const fullName = `settings-${unique}/app-covered`;
  const appRepoUrl = `https://github.com/${fullName}`;
  const patRepoUrl = `https://github.com/settings-${unique}/pat-only`;
  const repositoryIds = new Map([
    [appRepoUrl, "1"],
    [patRepoUrl, "2"],
  ]);
  const probes: { repoUrl: string; repoId: string }[] = [];
  let hookSequence = 0;
  const runtime = await connectFakeRuntime(client, projectBaseURL(), {
    ackCommands: true,
    capabilities: [],
    results: {
      ProviderOp: {
        probe: (command) => {
          const repoId = repositoryIds.get(command.repoUrl);
          if (command.provider !== "github" || !repoId)
            throw new Error(`Unexpected webhook fixture repository: ${command.repoUrl}`);
          probes.push({ repoUrl: command.repoUrl, repoId });
          return {
            ok: true,
            value: { gitProvider: "github", defaultBranch: "main", repoId },
          };
        },
        registerWebhook: () => ({
          ok: true,
          value: { id: `settings-hook-${String(++hookSequence)}` },
        }),
        deleteWebhook: () => ({ ok: true, value: null }),
        listRepoFiles: () => ({ ok: true, value: { files: [], truncated: false } }),
      },
    },
  });
  fakeRuntimes.push(runtime);
  const appToken = await sealForAccount(
    client,
    seed.organizationId,
    "synthetic-app-fallback-pat",
    appRepoUrl,
  );
  const appProject = await client.project.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `app-hooks-${unique}`,
    repoUrl: appRepoUrl,
    defaultBranch: "main",
    gitProvider: "github",
    gitToken: appToken,
  });
  const patProject = await client.project.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `pat-hooks-${unique}`,
    repoUrl: patRepoUrl,
    defaultBranch: "main",
    gitProvider: "github",
    gitToken: await sealForAccount(
      client,
      seed.organizationId,
      "synthetic-project-hook-pat",
      patRepoUrl,
    ),
  });
  if (!appProject || !patProject) throw new Error("Webhook fixture projects missing");
  expect(await client.project.getWebhookStatus.query({ id: patProject.id })).toEqual({
    isSet: true,
    source: "project",
  });
  const [installationId = 0] = crypto.getRandomValues(new Uint32Array(1));
  const { integrationId } = await client.e2e.seedGithubAppInstallation.mutate({
    accountId: seed.organizationId,
    installationId: installationId + 1,
    targetLogin: `settings-${unique}`,
    targetType: "Organization",
    repositorySelection: "selected",
    repositories: [fullName],
    state: "active",
  });
  // Saving the PAT arms the real cutover reconciler without minting an installation token.
  await client.project.update.mutate({
    id: appProject.id,
    gitToken: appToken,
    connection: { kind: "pat" },
  });
  await expect
    .poll(
      async () => {
        const state = await client.e2e.inspectAppSecrets.query({
          accountId: seed.organizationId,
          projectId: appProject.id,
        });
        return state.projects[0]?.webhookCutoverIntegrationId;
      },
      { timeout: UI_TIMEOUT },
    )
    .toBe(integrationId);
  expect((await client.project.get.query({ id: appProject.id })).connection).toMatchObject({
    kind: "github_app",
    integrationId,
  });
  expect(await client.project.getWebhookStatus.query({ id: appProject.id })).toEqual({
    isSet: true,
    source: "github_app",
  });

  await page.goto("/home");
  await openProjectSettings(page, appProject.id);
  await suppressToastPointerEvents(page);
  await expect(page.getByText("Delivered by GitHub App", { exact: true })).toBeVisible({
    timeout: UI_TIMEOUT,
  });
  await expect(page.getByTestId("settings-webhook-setup")).toHaveCount(0);
  await expect(client.project.setupWebhook.mutate({ id: appProject.id })).rejects.toMatchObject({
    data: { code: "BAD_REQUEST" },
    message: "The GitHub App delivers this project's events",
  });

  await page.goto("/home");
  await openProjectSettings(page, patProject.id);
  await expect(page.getByText("Delivered by GitHub App", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("settings-webhook-setup")).toHaveText("Re-register", {
    timeout: UI_TIMEOUT,
  });
  expect(await client.project.getWebhookStatus.query({ id: patProject.id })).toEqual({
    isSet: true,
    source: "project",
  });
  const providerCommands = runtime
    .commands()
    .flatMap(({ command }) =>
      command.type === "ProviderOp"
        ? [{ provider: command.provider, repoUrl: command.repoUrl, operation: command.op.type }]
        : [],
    );
  for (const [repoUrl, repoId] of repositoryIds) {
    expect(probes).toContainEqual({ repoUrl, repoId });
    expect(providerCommands).toContainEqual({
      provider: "github",
      repoUrl,
      operation: "registerWebhook",
    });
  }
  runtime.assertNoErrors();
  const evidencePath = test.info().outputPath("pat-hook-fixture-evidence.json");
  await writeFile(evidencePath, JSON.stringify({ probes, providerCommands }, null, 2));
  await test.info().attach("pat-hook-fixture-evidence", {
    path: evidencePath,
    contentType: "application/json",
  });
});

test("blocked provider work shows Degraded in the repository connection row", async ({
  page,
  request,
  baseURL,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `degraded-${unique}@example.com`,
    password: "password12345",
    handle: `deg-${unique}`,
    organizationHandle: `deg-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL ?? "http://localhost:3000", cookies);
  const project = await client.project.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: `degraded-${unique}`,
  });
  if (!project) throw new Error("expected project");
  await client.e2e.seedExternalFailures.mutate({ projectId: project.id, repository: true });
  await page.goto(`/api/go/project/${project.id}`);
  await openProjectSettings(page, project.id);
  const status = page
    .getByTestId("settings-connection-row")
    .getByTestId("external-failure-degraded");
  await expect(status).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(status).toHaveAttribute("title", /checks:read/);
  await status.getByRole("button", { name: "Retry" }).click();
  await expect(status).toBeHidden({ timeout: UI_TIMEOUT });
});
