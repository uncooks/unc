import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
import {
  ACCESS_DENIED_MESSAGE,
  createForgeWorkflows,
  RemoteFixtures,
  SETUP_CHANGED_MESSAGE,
  createRealProject,
  publishUserSignal,
  seedGithubAppInstallation,
} from "./helpers/remote-fixtures";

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
/** Browser diagnostics a test provoked on purpose, set by its describe's afterEach. */
let provokedDiagnostics: RegExp[] = [];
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
  } else if (provokedDiagnostics.length > 0) {
    await backgroundErrors.expectAllowed(provokedDiagnostics);
  } else {
    await backgroundErrors.expectNone();
  }
  provokedDiagnostics = [];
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
      // A cold page has no client capability result to enable the notice band.
      const html = await (await page.request.get("/home")).text();
      expect(html).toContain('data-testid="notice-bar"');
      expect(html).toContain("--banner-h:var(--notice-bar-h)");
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

test.describe("Project settings — project remotes on the fixture contract", () => {
  test.describe.configure({ timeout: 120_000 });

  const MOBILE = { width: 390, height: 844 };
  type Viewport = "desktop" | "390";
  const VIEWPORTS: readonly Viewport[] = ["desktop", "390"];
  const NOT_COVERED = "No integration covers this repository.";
  const CREDENTIAL_URL =
    "Remove the username or token from the URL. Access comes from org integrations.";
  const TASK_HISTORY = "Tasks that used it keep their history.";
  const LAST_REMOTE_COPY =
    "It is this project's only repository. The project returns to no Git: new tasks work in a scratch workspace. Tasks that used it keep their history.";
  const UNCONFIRMED_PROJECT =
    "Couldn't confirm the project was created. Check the project list before trying again.";
  const STALE_FORM = "Repository setup changed. Reopen this form to continue.";
  const PATH_CHANGED = "Repository setup changed. Review the form and create again.";
  const APP = {
    kind: "github_app",
    integrationId: "int_fixture_app",
    label: "GitHub App · acme-rf",
  } as const;
  const SURFACES_OFF = {
    remotes: false,
    removal: false,
    recovery: false,
    branchEditing: false,
    hooks: false,
    forge: false,
  };
  const NO_REMOTE_TO_ADD_BESIDE =
    "This project has no remote to add beside. Close this form and attach a repository.";
  const UNCONFIRMED_REMOTE_CHANGE =
    "Couldn't confirm the change. Current settings are shown — check before trying again.";
  /** The branch and forge ID of the scalar project a rollback case creates for real. */
  const LEGACY_BRANCH = "legacy-trunk";
  const LEGACY_REPO_ID = "9101";

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let fixtures: RemoteFixtures | null = null;
  /** Real-server refusals a case provokes on purpose, beside the fixture's own. */
  let provokedByCase: RegExp[] = [];

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(120_000);
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-remotes-${unique}@example.com`,
      password: "password12345",
      handle: `pwremotes-${unique}`,
      organizationHandle: `remotes-e2e-org-${unique}`,
    });
    const cookies = (await request.storageState()).cookies
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    // Repository forms verify only while a runtime can reach the forge.
    fakeRuntimes.push(
      await connectFakeRuntime(createTrpcClient(projectBaseURL(), cookies), projectBaseURL(), {
        accountId: seed.organizationId,
        ackCommands: true,
        capabilities: [],
        // Only the scalar project a rollback case seeds through the real create reaches the forge.
        results: {
          ProviderOp: {
            validateCredentials: () => ({
              ok: true,
              value: { login: "fixture-owner", email: null, repoId: LEGACY_REPO_ID },
            }),
            probe: () => ({
              ok: true,
              value: {
                gitProvider: "github",
                defaultBranch: LEGACY_BRANCH,
                repoId: LEGACY_REPO_ID,
              },
            }),
            registerWebhook: () => ({ ok: true, value: { id: "remotes-legacy-hook" } }),
            deleteWebhook: () => ({ ok: true, value: null }),
          },
        },
      }),
    );
  });

  test.afterEach(() => {
    if (!fixtures) return;
    provokedDiagnostics = [...fixtures.expectedDiagnostics(), ...provokedByCase];
    provokedByCase = [];
    const failures = [...fixtures.failures];
    fixtures = null;
    expect(failures).toEqual([]);
  });

  async function start(page: Page): Promise<RemoteFixtures> {
    await loginViaApi(page, seed);
    fixtures = await RemoteFixtures.install(page, seed.organizationId);
    return fixtures;
  }

  function uniqueSlug(label: string): string {
    return `rf-${label}-${String(Date.now()).slice(-7)}${crypto.randomUUID().slice(0, 4)}`;
  }

  function repoUrl(name: string): string {
    return `https://github.com/acme-rf/${name}`;
  }

  function realProject(page: Page, label: string) {
    return createRealProject(page, { accountId: seed.organizationId, slug: uniqueSlug(label) });
  }

  /** Opens a modal through the desktop sidebar, then applies the test's viewport. */
  async function openFromSidebar(page: Page, viewport: Viewport, open: () => Promise<void>) {
    const desktop = test.info().project.use.viewport;
    if (desktop) await page.setViewportSize(desktop);
    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await open();
    if (viewport === "390") await page.setViewportSize(MOBILE);
  }

  /**
   * Opens project settings through its deep link. This organization collects
   * every case's projects, and a sidebar hover waits for all of their rows.
   */
  async function openSettings(page: Page, projectId: string, viewport: Viewport) {
    const desktop = test.info().project.use.viewport;
    if (desktop) await page.setViewportSize(desktop);
    await page.goto(`/home?projectId=${projectId}&settings=general`);
    await suppressToastPointerEvents(page);
    await expect(page.getByTestId("settings-modal-tab-general")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    if (viewport === "390") await page.setViewportSize(MOBILE);
  }

  async function openOrgProjects(page: Page, viewport: Viewport) {
    await openFromSidebar(page, viewport, async () => {
      await openAccountSettings(page, "organizations");
      await page
        .getByTestId("account-org-link")
        .filter({ hasText: seed.organizationHandle })
        .click();
      await expect(page.getByTestId("org-add-project")).toBeVisible({ timeout: UI_TIMEOUT });
    });
  }

  async function openNewProject(page: Page, viewport: Viewport): Promise<Locator> {
    await openOrgProjects(page, viewport);
    await page.getByTestId("org-add-project").click();
    const form = page.getByTestId("settings-subview-content");
    await expect(form.getByTestId("new-project-slug")).toBeVisible({ timeout: UI_TIMEOUT });
    return form;
  }

  async function switchTab(page: Page, viewport: Viewport, value: string, label: string) {
    if (viewport === "desktop") {
      await page.getByTestId(`settings-modal-tab-${value}`).click();
      return;
    }
    await page.getByRole("combobox", { name: "Settings section" }).click();
    await page.getByRole("option", { name: label, exact: true }).click();
  }

  /** The Repository & Git section of the open project settings. */
  async function remotesSection(page: Page): Promise<Locator> {
    const section = page.getByTestId("project-remotes-section");
    await expect(section).toBeVisible({ timeout: UI_TIMEOUT });
    return section;
  }

  async function openAttach(page: Page): Promise<Locator> {
    await (await remotesSection(page)).getByTestId("project-remote-attach-open").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await expect(form).toBeVisible({ timeout: UI_TIMEOUT });
    return form;
  }

  async function expectCovered(form: Locator, testId: string, label: string = APP.label) {
    await expect(form.getByTestId(testId)).toHaveText(`Covered by ${label}`, {
      timeout: UI_TIMEOUT,
    });
  }

  function evidencePath(name: string): string {
    return join(process.env.E2E_EVIDENCE_DIR ?? test.info().outputPath("evidence"), name);
  }

  /**
   * Captures the page, or at 390px the given section whole: there the modal
   * scrolls, and the viewport would cut the section off.
   */
  async function shot(page: Page, name: string, viewport: Viewport, section?: Locator) {
    const file = evidencePath(`${name}-${viewport}.png`);
    await mkdir(dirname(file), { recursive: true });
    await (section && viewport === "390" ? section : page).screenshot({
      path: file,
      animations: "disabled",
      caret: "hide",
      style: "[data-sonner-toaster]{display:none !important;}",
    });
  }

  function focused(page: Page): Promise<string> {
    return page.evaluate(() => {
      const element = document.activeElement;
      if (!element) return "none";
      return (
        element.getAttribute("data-testid") ??
        element.getAttribute("aria-label") ??
        element.tagName.toLowerCase()
      );
    });
  }

  /** Presses Tab until `testId` has focus, recording each focused control. */
  async function tabTo(page: Page, testId: string, trace: string[]) {
    for (let press = 0; press < 20; press += 1) {
      await page.keyboard.press("Tab");
      const id = await focused(page);
      trace.push(id);
      if (id === testId) break;
    }
    await expect(page.getByTestId(testId)).toBeFocused();
  }

  function inputsOf(f: RemoteFixtures, path: string, after = 0) {
    return f.callsTo(path, after).map((call) => call.input);
  }

  function callsFor(f: RemoteFixtures, path: string, projectId: string, after = 0) {
    return f
      .callsTo(path, after)
      .filter((call) => JSON.stringify(call.input ?? null).includes(projectId));
  }

  /** No create or settings request carried a Git token. */
  function expectNoGitToken(f: RemoteFixtures) {
    expect(
      f.calls.filter((call) => JSON.stringify(call.input ?? null).includes("gitToken")),
    ).toEqual([]);
  }

  test("the served contract has no project remotes: list and coverage are NOT_FOUND, surfaces off", async ({
    page,
  }) => {
    await loginViaApi(page, seed);
    const query = (path: string, input?: object) =>
      page.request.get(
        `/api/trpc/${path}${input ? `?input=${encodeURIComponent(JSON.stringify({ json: input }))}` : ""}`,
        { timeout: UI_TIMEOUT },
      );
    const surfaces = await query("remoteCutover.surfaces");
    expect(surfaces.status()).toBe(200);
    expect(await surfaces.json()).toEqual({
      result: {
        data: {
          json: {
            remotes: false,
            removal: false,
            recovery: false,
            branchEditing: false,
            hooks: false,
            forge: false,
          },
        },
      },
    });
    for (const [path, input] of [
      ["projectRemotes.list", { accountId: seed.organizationId }],
      ["projectRemotes.coverage", { accountId: seed.organizationId, repoUrl: repoUrl("boundary") }],
    ] as const) {
      const response = await query(path, input);
      expect(response.status(), path).toBe(404);
      const body = (await response.json()) as { error: { json: { data: { code: string } } } };
      expect(body.error.json.data.code, path).toBe("NOT_FOUND");
    }
  });

  for (const failed of ["surfaces", "get"] as const) {
    test(`attachment Loops retries a failed ${failed} read without scalar fallback`, async ({
      page,
    }) => {
      const f = await start(page);
      f.surfaces.forge = true;
      const project = await realProject(page, "loops-retry");
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl("loops") });
      f.unavailable = failed;
      await page.goto(`/home?projectId=${project.id}&settings=loops`);
      const loops = page.getByTestId("project-settings-loops");
      const retry = loops.getByTestId("remote-surfaces-retry");
      await expect(retry).toBeVisible({ timeout: UI_TIMEOUT });
      await loops.getByPlaceholder("Search loops").fill("example");
      f.unavailable = null;
      await retry.getByRole("button", { name: "Retry" }).click();
      await expect(loops.getByRole("button", { name: "Forge events" })).toBeVisible();
      await expect(loops.getByTestId("forge-automation-notice")).toContainText("acme-rf/loops");
      await expect(loops.getByPlaceholder("Search loops")).toHaveValue("example");
      expect(f.callsTo("project.forgeAutomation")).toEqual([]);
      expect(f.callsTo("projectRemotes.connectForgeAutomation")).toEqual([]);
    });
  }

  async function finishLease(
    f: RemoteFixtures,
    project: { id: string },
    b: string,
    retirement: Locator,
    canRetry: boolean,
  ) {
    await expect(retirement).toContainText("Recovery pending. Check again after");
    await expect(retirement).toContainText("2099");
    await expect(
      retirement.getByRole("button", { name: "Retry with original registrar" }),
    ).toHaveCount(0);
    await expect(retirement.getByRole("button", { name: "Verify manually" })).toHaveCount(0);
    const waiting = f.remotesOf(project.id).find((row) => row.id === b)?.cleanup;
    if (waiting?.kind !== "manual" || !("recovery" in waiting) || !waiting.recovery)
      throw new Error("Missing recovery lease");
    f.hookCleanup(project.id, "second", {
      ...waiting,
      recovery: { ...waiting.recovery, notBefore: null, canRetry, canAcknowledge: true },
    });
    await retirement.getByRole("button", { name: "Check again" }).click();
  }

  test("attachment recovery accepts each first eligible press with the same blocker in both reads", async ({
    page,
  }) => {
    const f = await start(page);
    f.surfaces.hooks = true;
    const project = await realProject(page, "lease");
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl("first") });
    const b = f.seedRemote(project, {
      name: "second",
      repoUrl: "https://gitlab.com/group/leased",
      state: "retiring",
    });
    const owner = { kind: "cleanup" as const, cleanupId: "leased" };
    const generation = crypto.randomUUID();
    f.hookCleanup(project.id, "second", {
      kind: "manual",
      block: { code: "credential_unavailable", generation },
      owner,
      recovery: {
        provider: "gitlab",
        host: "gitlab.com",
        repositoryId: "9101",
        registrar: "git_pat",
        integrationId: "original",
        hookId: "987",
        marker: null,
        canRetry: false,
        canAcknowledge: false,
        notBefore: new Date("2099-01-02T03:04:05Z"),
      },
    });
    await openSettings(page, project.id, "desktop");
    const retirement = page.getByTestId("project-remote-retirement");
    const lastStatus = () =>
      f
        .callsTo("projectRemotes.hookStatus")
        .filter((c) => JSON.stringify(c.input).includes(b))
        .at(-1)?.outcome;
    const waiting = (id: string) =>
      expect.poll(lastStatus).toMatchObject({
        kind: "result",
        data: {
          manualBlock: { owner, generation: id },
          recovery: { canRetry: false, canAcknowledge: false },
        },
      });
    await waiting(generation);
    await finishLease(f, project, b, retirement, true);
    await retirement.getByRole("button", { name: "Retry with original registrar" }).click();
    await expect(retirement).toContainText("Callback changed");
    expect(inputsOf(f, "projectRemotes.retryHook")).toEqual([
      expect.objectContaining({ remoteId: b, owner, generation }),
    ]);
    const changed = f.remotesOf(project.id).find((row) => row.id === b)?.cleanup;
    if (changed?.kind !== "manual") throw new Error("Missing callback blocker");
    await waiting(changed.block.generation);
    await finishLease(f, project, b, retirement, false);
    await retirement.getByRole("button", { name: "Verify manually" }).click();
    await retirement.getByLabel("Verification evidence").fill("Confirmed removal 987");
    await retirement.getByRole("button", { name: "Acknowledge cleanup" }).click();
    await expect(retirement.getByRole("button", { name: "Finish removal" })).toBeEnabled();
    expect(inputsOf(f, "projectRemotes.acknowledgeHook")).toEqual([
      expect.objectContaining({ remoteId: b, owner, generation: changed.block.generation }),
    ]);
    expect(f.callsTo("projectRemotes.registerHook")).toHaveLength(0);
  });

  for (const entry of ["inline", "Manage"] as const) {
    test(`attachment Forge permission retry keeps the ${entry} Change draft and never writes`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "permission");
      f.surfaces.forge = true;
      if (entry === "Manage") f.seedRemote(project, { name: "origin", repoUrl: repoUrl("first") });
      const b = f.seedRemote(project, {
        name: "second",
        repoUrl: "https://gitlab.com/group/permissions",
      });
      const { status, options } = f.automation(project.id, b);
      if (!status.repositoryId) throw new Error("Missing repository");
      status.state = "configured";
      status.choices = {
        provider: "gitlab",
        host: status.host,
        connectionKey: "pat",
        repositoryId: status.repositoryId,
        runtimeId: "machine",
        implementWorkflowId: "code",
        converseWorkflowId: "chat",
        runAsUserId: "owner",
      };
      options.runtimes.push({
        id: "alternative",
        name: "Alternative runner",
        kind: "shared",
        assignee: null,
      });
      f.unavailable = "permission";
      await openSettings(page, project.id, "desktop");
      const section = await remotesSection(page);
      if (entry === "Manage") await section.getByTestId("project-remote-manage-second").click();
      const panel = entry === "Manage" ? page.getByTestId("project-remote-manage") : section;
      const change = panel.getByTestId("forge-automation-change");
      const problem = panel.getByTestId("forge-access-retry");
      await expect(problem).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(panel).not.toContainText("Ask an organization admin to manage automation");
      await expect(change).toHaveCount(0);
      f.unavailable = null;
      await problem.getByRole("button", { name: "Retry" }).click();
      await change.click();
      const editor = page.getByTestId("forge-automation-form");
      const runtime = editor.getByTestId("forge-runtime");
      await runtime.click();
      await page.getByRole("option", { name: /Alternative runner/ }).click();
      await expect(runtime).toContainText("Alternative runner");
      f.unavailable = "permission";
      await publishUserSignal(page, { kind: "projectListChanged", accountId: seed.organizationId });
      const retry = editor.getByTestId("forge-access-retry");
      await expect(retry).toBeVisible({ timeout: UI_TIMEOUT });
      const save = editor.getByRole("button", { name: "Connect", exact: true });
      await expect(save).toBeDisabled();
      await expect(runtime).toContainText("Alternative runner");
      f.unavailable = null;
      await retry.getByRole("button", { name: "Retry" }).click();
      await expect(save).toBeEnabled();
      await expect(runtime).toContainText("Alternative runner");
      expect(f.callsTo("projectRemotes.connectForgeAutomation")).toHaveLength(0);
      expect(f.callsTo("project.connectForgeAutomation")).toHaveLength(0);
    });
  }

  test("attachment notices stream, open only B and clear; missing targets never open A", async ({
    page,
  }) => {
    const f = await start(page);
    f.surfaces.hooks = true;
    f.surfaces.forge = true;
    const project = await realProject(page, "notice");
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl("first") });
    const b = f.seedRemote(project, { name: "second", repoUrl: "https://gitlab.com/group/notice" });
    const hook = f.hook(project.id, b);
    hook.failure = "token_invalid";
    await page.addInitScript(() => {
      window.WebSocket = class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(this.url).pathname === "/ws/user")
            window.addEventListener("testNotice", (e) => {
              this.dispatchEvent(
                new MessageEvent("message", { data: (e as CustomEvent<string>).detail }),
              );
            });
        }
      };
    });
    await page.goto("/home");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    const notice = {
      kind: "webhookRegistrationFailed",
      key: "hook:" + b,
      level: "warning",
      message: "Review the secondary hook",
      fingerprint: "token_invalid",
      action: {
        type: "projectSettings",
        projectId: project.id,
        tab: "general",
        focus: "webhook",
        remoteId: b,
        label: "Open webhook settings",
      },
    } as const;
    let issued = Date.now();
    const push = (notices: import("@/lib/notices").Notice[]) =>
      page.evaluate(
        (data) => {
          window.dispatchEvent(new CustomEvent("testNotice", { detail: data }));
        },
        JSON.stringify({
          type: "noticesChanged",
          accountId: seed.organizationId,
          issuedAt: new Date(++issued),
          notices,
        }),
      );
    await push([
      {
        ...notice,
        message: "Old project token advice",
        action: { ...notice.action, remoteId: undefined },
      },
      notice,
    ]);
    const card = page.getByTestId("notice-bar");
    await expect(card).toContainText(notice.message);
    await page.getByTestId("notice-bar-action").press("Enter");
    const panel = page.getByTestId("project-remote-manage");
    await expect(panel).toContainText("Renew the original token");
    hook.failure = null;
    hook.canManage = false;
    hook.canRegister = false;
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect(panel).toContainText("Ask an organization admin to manage this webhook");
    await expect(panel.getByTestId("settings-webhook-setup")).toHaveCount(0);
    await push([]);
    await expect(card).toHaveCount(0);
    await page.getByTestId("settings-modal-back").click();
    await switchTab(page, "desktop", "loops", "Loops");
    const link = page
      .getByTestId("forge-automation-notice")
      .filter({ hasText: "group/notice" })
      .getByRole("button");
    await expect(link).toBeVisible();
    // General refetches the rows on mount; focus verifies B with its own read.
    f.refuseNext("get", "CONFLICT", SETUP_CHANGED_MESSAGE);
    f.refuseNext("get", "CONFLICT", SETUP_CHANGED_MESSAGE);
    await link.click();
    await expect(page.getByTestId("attachment-focus")).toBeVisible();
    await page.getByTestId("attachment-focus-retry").click();
    await expect(panel).toContainText("group/notice");
    await expect(panel).toContainText("Ask an organization admin to manage this webhook");
    await page.getByTestId("settings-modal-back").click();
    const reopening = f.mark();
    await switchTab(page, "desktop", "loops", "Loops");
    // Retire B only after Loops has loaded its notice, not during the mount refetch.
    await expect
      .poll(
        () =>
          f
            .callsTo("projectRemotes.forgeAutomation", reopening)
            .find((call) => JSON.stringify(call.input).includes(b))?.outcome?.kind,
      )
      .toBe("result");
    await expect(link).toBeVisible();
    f.retire(project.id, "second");
    await link.click();
    await expect(
      page.getByText("This repository is no longer available. Check settings again."),
    ).toBeVisible();
    await expect(panel).toHaveCount(0);
    expect(f.callsTo("projectRemotes.registerHook")).toHaveLength(0);
  });

  test("attachment recovery keeps unknown GitHub blocked and interrupted replacement unconfirmed", async ({
    page,
  }) => {
    const f = await start(page);
    f.surfaces.hooks = true;
    const project = await realProject(page, "blocked");
    const id = f.seedRemote(project, { name: "origin", repoUrl: repoUrl("orphan") });
    const hook = f.hook(project.id, id);
    hook.source = null;
    hook.isSet = false;
    hook.manualBlock = {
      generation: crypto.randomUUID(),
      code: "registration_unconfirmed",
      owner: { kind: "registration", attemptId: crypto.randomUUID() },
    };
    hook.recovery = {
      provider: "github",
      registrar: "git_pat",
      integrationId: "original",
      repositoryId: "432",
      host: "github.com",
      hookId: null,
      marker: null,
      canRetry: false,
      canAcknowledge: false,
      notBefore: null,
    };
    await openSettings(page, project.id, "desktop");
    const section = await remotesSection(page);
    await expect(section).toContainText("Absence from the hook list is not proof");
    await expect(section.getByRole("button", { name: "Verify manually" })).toHaveCount(0);
    hook.manualBlock = null;
    hook.recovery = null;
    hook.isSet = true;
    hook.source = "remote";
    hook.canRegister = true;
    hook.replacementPending = true;
    await section.getByRole("button", { name: "Check again" }).click();
    const setup = section.getByTestId("settings-webhook-setup");
    await expect(setup).toHaveText("Re-register");
    f.failAfterCommit("registerHook", "error");
    await setup.click();
    await expect(section).toContainText("Change not confirmed");
    await expect(section).toContainText("Replacement pending");
    await expect(section).toContainText("Registered");
    await expect(page.getByText("Webhook registered", { exact: true })).toHaveCount(0);
    await expect(setup).toHaveCount(0);
    expect(f.callsTo("projectRemotes.acknowledgeHook")).toHaveLength(0);
  });

  test("attachment contract blocks a retained scalar Configure on partial switch", async ({
    page,
  }) => {
    const f = await start(page);
    f.surfaces = { ...SURFACES_OFF };
    const slug = uniqueSlug("partial");
    const url = repoUrl(slug);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((c) => c.name + "=" + c.value).join("; "),
    );
    const project = await createRealProject(page, {
      accountId: seed.organizationId,
      slug,
      repoUrl: url,
      defaultBranch: LEGACY_BRANCH,
      gitProvider: "github",
      gitToken: await sealForAccount(client, seed.organizationId, "synthetic-legacy-pat", url),
    });
    await createForgeWorkflows(client, project.id);
    f.seedRemote(project, { name: "origin", repoUrl: url });
    await openSettings(page, project.id, "desktop");
    await page.getByTestId("forge-automation-configure").click();
    const editor = page.getByTestId("forge-automation-form");
    for (const key of ["runtime", "implementWorkflow", "converseWorkflow", "runAs"]) {
      await editor.getByTestId("forge-" + key).click();
      await page.getByRole("option").first().click({ timeout: UI_TIMEOUT });
      await expect(page.getByRole("option")).toHaveCount(0);
    }
    f.surfaces.remotes = true;
    await editor.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByTestId("stale-repository-form")).toBeVisible();
    expect(f.callsTo("project.connectForgeAutomation")).toHaveLength(0);
    expect(f.callsTo("projectRemotes.connectForgeAutomation")).toHaveLength(0);
  });

  for (const viewport of VIEWPORTS) {
    test(`attachment lifecycle: B stays selected through registration, Forge and removal (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      f.surfaces.hooks = true;
      f.surfaces.forge = true;
      const project = await realProject(page, "hooks");
      const peer = await realProject(page, "peer");
      const url = "https://gitlab.com/group/secondary";
      f.grant(url, { kind: "pat", integrationId: "original", label: "Team token" });
      const first = repoUrl("native");
      f.grant(first, APP);
      const a = f.seedRemote(project, { name: "origin", repoUrl: first });
      const other = f.seedRemote(peer, { name: "origin", repoUrl: url });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await expect(section).toContainText("Delivered by GitHub App");
      await expect(section.getByTestId("settings-webhook-setup")).toHaveCount(0);
      await expect(section.getByTestId("forge-automation-configure")).toBeEnabled();
      await section.evaluate((el) => {
        el.scrollIntoView({ block: "start" });
      });
      await shot(page, "native-single", viewport, section);
      await section.getByTestId("project-remote-edit").click();
      const form = page.getByTestId("project-remote-form");
      await form.getByTestId("project-remote-name").fill("second");
      await form.getByTestId("project-remote-url-input").fill(url);
      await expectCovered(form, "project-remote-coverage", "Team token");
      await form.getByTestId("project-remote-submit").click();
      const manage = section.getByTestId("project-remote-manage-second");
      await expect(manage).toBeVisible();
      const b = f.remotesOf(project.id).find((row) => row.name === "second")?.id;
      if (!b) throw new Error("Missing B");
      const panel = page.getByTestId("project-remote-manage");
      const setup = panel.getByTestId("settings-webhook-setup");
      await manage.press("Enter");
      f.failAfterCommit("registerHook", "abort");
      await setup.press("Enter");
      await expect(panel).toContainText("Registration pending");
      await openSettings(page, project.id, viewport);
      await manage.press("Enter");
      await expect(panel).toContainText("Registration pending");
      await panel.getByRole("button", { name: "Check again" }).click();
      await expect(panel.getByRole("button", { name: "Check again" })).toBeEnabled();
      await expect(setup).toHaveCount(0);
      const hook = f.hook(project.id, b);
      Object.assign(hook, {
        registrationPending: false,
        isSet: true,
        source: "remote",
        registrarKind: "git_pat",
        authentication: "signed",
        canRegister: true,
      });
      await panel.getByRole("button", { name: "Check again" }).press("Enter");
      await expect(setup).toHaveText("Re-register");
      expect(inputsOf(f, "projectRemotes.registerHook")).toEqual([
        expect.objectContaining({ projectId: project.id, remoteId: b }),
      ]);
      await panel.getByTestId("forge-automation-configure").press("Enter");
      const editor = page.getByTestId("forge-automation-form");
      for (const key of ["runtime", "implementWorkflow", "converseWorkflow", "runAs"]) {
        await editor.getByTestId("forge-" + key).click();
        await page.getByRole("option").first().click({ timeout: UI_TIMEOUT });
        await expect(page.getByRole("option")).toHaveCount(0);
      }
      await editor.getByRole("button", { name: "Connect", exact: true }).press("Enter");
      await expect(panel).toContainText("Reconnect");
      await panel.getByRole("button", { name: "Set Forge destination" }).press("Enter");
      await expect(panel).toContainText("this project · eligible");
      expect(f.automation(peer.id, other).status.routingDefault).toEqual({
        savedProjectId: project.id,
        eligible: true,
      });
      await shot(page, "manage-connected", viewport, panel);
      const status = f.automation(project.id, b).status;
      await panel.getByTestId("forge-automation-change").click();
      await expect(editor).toBeVisible();
      const adminHint = page.getByText("Ask an organization admin to configure automation.");
      const membership = () =>
        publishUserSignal(page, { kind: "projectListChanged", accountId: seed.organizationId });
      f.memberOnly = true;
      await membership();
      await expect(adminHint).toBeVisible();
      await expect(editor).toHaveCount(0);
      f.memberOnly = false;
      await membership();
      await expect(editor).toBeVisible();
      // Even if the membership signal is delayed, Save must verify write access.
      f.memberOnly = true;
      await editor.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(adminHint).toBeVisible();
      expect(inputsOf(f, "projectRemotes.connectForgeAutomation")).toHaveLength(1);
      f.memberOnly = false;
      await membership();
      await expect(editor).toBeVisible();
      status.authorityVersion = "b".repeat(64);
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await expect(editor).toHaveCount(0);
      await expect(page.getByTestId("stale-repository-form")).toBeVisible();
      expect(inputsOf(f, "projectRemotes.connectForgeAutomation")).toHaveLength(1);
      await page.getByTestId("settings-modal-back").click();
      await panel.getByTestId("forge-automation-configure").click();
      await expect.poll(() => inputsOf(f, "projectRemotes.connectForgeAutomation").length).toBe(2);
      await page.getByTestId("settings-modal-back").click();
      await section.getByTestId("project-remote-set-default-second").click();
      await section.getByTestId("project-remote-set-default-origin").click();
      await expect(section.getByTestId("project-remote-set-default-second")).toBeEnabled();
      status.state = "suspended";
      status.ready = false;
      status.authorityVersion = null;
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await switchTab(page, viewport, "loops", "Loops");
      const notice = page.getByTestId("forge-automation-notice").filter({ hasText: "secondary" });
      await expect(notice).toContainText("suspended");
      await page.getByRole("button", { name: "Forge events" }).click();
      await expect.poll(() => f.callsTo("loop.listProjectForgeEvents").length).toBeGreaterThan(0);
      await page.getByTestId("settings-modal-back").click();
      await expect(page.getByTestId("settings-modal-back")).toHaveCount(0);
      const noticeAction = notice.getByRole("button");
      await noticeAction.click({ trial: true });
      await noticeAction.focus();
      await expect(noticeAction).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(panel).toContainText(url);
      await expect(panel.locator(`[id="forge-${b}"]`)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(panel.getByRole("button", { name: "Disconnect" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(panel.getByRole("button", { name: "Disconnect" })).toHaveCount(0);
      expect(inputsOf(f, "projectRemotes.disconnectForgeAutomation")).toEqual([
        expect.objectContaining({ remoteId: b }),
      ]);
      expect(f.automation(peer.id, other).status.routingDefault?.eligible).toBe(false);
      await page.getByTestId("settings-modal-back").click();
      f.hookCleanup(project.id, "second", { kind: "pending", notBefore: null });
      await section.getByTestId("project-remote-remove-second").click();
      await page.getByTestId("project-remote-remove-submit").click();
      const retirement = section.getByTestId("project-remote-retirement");
      await expect(retirement).toContainText("Hook cleanup pending");
      // A second signal must refresh the drain even while get is already stale.
      const warm = f.hold("get");
      const firstCheck = f.hold("removalPreflight");
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await firstCheck.arrived;
      firstCheck.release();
      await warm.arrived;
      await expect(retirement).toContainText("Hook cleanup pending");
      const owner = { kind: "cleanup" as const, cleanupId: "actual-blocker" };
      const generation = crypto.randomUUID();
      hook.manualBlock = {
        generation: crypto.randomUUID(),
        owner: { kind: "cleanup", cleanupId: "different-owner" },
        code: "cleanup_unconfirmed",
      };
      if (!status.repositoryId) throw new Error("Missing repository ID");
      f.hookCleanup(project.id, "second", {
        kind: "manual",
        block: { code: "credential_unavailable", generation },
        owner,
        recovery: {
          provider: "gitlab",
          host: "gitlab.com",
          repositoryId: status.repositoryId,
          registrar: "git_pat",
          integrationId: "original",
          hookId: "987",
          marker: null,
          canRetry: false,
          canAcknowledge: false,
          notBefore: new Date("2099-01-02T03:04:05Z"),
        },
      });
      const secondCheck = f.hold("removalPreflight");
      const secondSignal = f.mark();
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await secondCheck.arrived;
      warm.release();
      secondCheck.release();
      await expect(retirement).toContainText("actual-blocker");
      await expect(retirement).not.toContainText("different-owner");
      // Finish the signal's batched refetch before simulating lease expiry.
      await expect
        .poll(() => callsFor(f, "projectRemotes.get", project.id, secondSignal)[0]?.outcome?.kind)
        .toBe("result");
      await finishLease(f, project, b, retirement, true);
      const retry = retirement.getByRole("button", { name: "Retry with original registrar" });
      await expect(retry).toBeEnabled();
      await retry.press("Enter");
      await expect(retirement).toContainText("Callback changed");
      await finishLease(f, project, b, retirement, false);
      await retirement.getByRole("button", { name: "Verify manually" }).press("Enter");
      const evidence = retirement.getByLabel("Verification evidence");
      await evidence.click();
      await page.keyboard.type("Audit reference 42");
      await expect(evidence).toBeFocused();
      const background = f.mark();
      const unchanged = f.hold("removalPreflight");
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await unchanged.arrived;
      const acknowledge = retirement.getByRole("button", { name: "Acknowledge cleanup" });
      await expect(acknowledge).toBeDisabled();
      await expect(evidence).toHaveValue("Audit reference 42");
      await expect(evidence).toBeFocused();
      unchanged.release();
      await expect(acknowledge).toBeEnabled();
      await expect(evidence).toHaveValue("Audit reference 42");
      await expect(evidence).toBeFocused();
      await page.keyboard.press("3");
      await expect(evidence).toHaveValue("Audit reference 423");
      await expect
        .poll(() => callsFor(f, "projectRemotes.get", project.id, background)[0]?.outcome?.kind)
        .toBe("result");
      await expect(evidence).toBeFocused();
      const old = f.remotesOf(project.id).find((row) => row.id === b)?.cleanup;
      if (old?.kind !== "manual") throw new Error("Missing manual recovery");
      f.hookCleanup(project.id, "second", {
        ...old,
        block: { ...old.block, generation: crypto.randomUUID() },
      });
      await retirement.getByRole("button", { name: "Acknowledge cleanup" }).click();
      await expect(retirement.getByLabel("Verification evidence")).toHaveCount(0);
      expect(f.callsTo("projectRemotes.acknowledgeHook")).toHaveLength(0);
      await retirement.getByRole("button", { name: "Verify manually" }).press("Enter");
      await expect(retirement.getByLabel("Verification evidence")).toHaveValue("");
      await retirement.getByLabel("Verification evidence").fill("Updated audit reference");
      await retirement.evaluate((el) => {
        el.scrollIntoView({ block: "center" });
      });
      await expect(acknowledge).toBeEnabled();
      await shot(page, "manual-cleanup", viewport);
      await retirement.getByRole("button", { name: "Acknowledge cleanup" }).press("Enter");
      await retirement.getByRole("button", { name: "Finish removal" }).press("Enter");
      await expect(section).toContainText("Delivered by GitHub App");
      expect(inputsOf(f, "projectRemotes.retryHook")).toEqual([
        expect.objectContaining({ remoteId: b, generation, owner }),
      ]);
      expect(inputsOf(f, "projectRemotes.acknowledgeHook")).toEqual([
        expect.objectContaining({ remoteId: b, owner }),
      ]);
      expect(inputsOf(f, "projectRemotes.registerHook")).toHaveLength(1);
      expect(inputsOf(f, "project.setupWebhook")).toEqual([]);
      expect(inputsOf(f, "project.connectForgeAutomation")).toEqual([]);
      expect(f.remotesOf(project.id).find((row) => row.id === a)?.isDefault).toBe(true);
      await section.getByTestId("project-remote-edit").click();
      await page.getByTestId("project-remote-remove-origin").click();
      await page.getByTestId("project-remote-remove-submit").click();
      await expect(section.getByTestId("project-repo-less-note")).toBeVisible();
    });

    test(`identity conflict requires served recovery and the reviewed admin version (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "identity");
      const url = repoUrl(project.slug);
      f.grant(url, APP);
      const remoteId = f.seedRemote(project, { name: "origin", repoUrl: url });
      const review = page.getByRole("button", { name: "Reverify original repository" });
      const confirm = page.getByRole("button", { name: "Reverify", exact: true });
      const blocked = page.getByText("Repository identity conflict", { exact: true });
      f.conflict(project.id, "origin", null);
      await openSettings(page, project.id, viewport);
      await expect(blocked).toBeVisible();
      await expect(review).toHaveCount(0);
      f.conflict(project.id, "origin", "a".repeat(64));
      f.surfaces.recovery = false;
      await openSettings(page, project.id, viewport);
      await expect(blocked).toBeVisible();
      await expect(review).toHaveCount(0);
      f.surfaces.recovery = true;
      await openSettings(page, project.id, viewport);
      await review.click();
      const dialog = page.getByRole("dialog").filter({ has: confirm }).last();
      await expect(dialog).toContainText(url);
      await expect(dialog).toContainText(f.remotesOf(project.id)[0]?.forgeRepoId ?? "missing");
      const version = "b".repeat(64);
      f.conflict(project.id, "origin", version);
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await expect(confirm).toBeHidden({ timeout: UI_TIMEOUT });
      expect(f.callsTo("projectRemotes.reverify")).toHaveLength(0);
      await review.click();
      await confirm.click();
      await expect(blocked).toBeHidden();
      expect(f.callsTo("projectRemotes.reverify").map((call) => call.input)).toEqual([
        {
          accountId: seed.organizationId,
          projectId: project.id,
          remoteId,
          recoveryVersion: version,
        },
      ]);
    });
    test(`Repository & Git: no Git, one remote, the Edit subview, several remotes (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "layout");
      const first = repoUrl(`${project.slug}-api`);
      const second = repoUrl(`${project.slug}-web`);
      f.grant(first, APP);
      f.grant(second, APP);
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await expect(section.getByTestId("project-repo-less-note")).toBeVisible();
      await shot(page, "settings-no-git", viewport, section);

      const attach = await openAttach(page);
      // The first remote needs no name, and no form here takes a Git token.
      await expect(attach.getByTestId("project-remote-name")).toHaveCount(0);
      await expect(page.locator('input[type="password"]')).toHaveCount(0);
      await attach.getByTestId("project-remote-url-input").fill(first);
      await expectCovered(attach, "project-remote-coverage");
      await attach.getByTestId("project-remote-submit").click();
      await expect(section.getByTestId("project-remote-url")).toHaveText(first, {
        timeout: UI_TIMEOUT,
      });
      await expect(section.getByTestId("project-remote-branch-input")).toHaveValue("main");
      await expect(section.getByTestId("settings-connection-label")).toHaveText(APP.label);
      await shot(page, "settings-single", viewport, section);

      await section.getByTestId("project-remote-edit").click();
      const subview = page.getByTestId("settings-subview-content");
      await expect(page.getByTestId("settings-subview-title")).toHaveText("Repository");
      const repository = subview.getByTestId("project-remote-repository");
      await expect(repository.getByTestId("project-remote-row-origin")).toContainText(
        first.replace("https://", ""),
      );
      const add = repository.getByTestId("project-remote-form");
      await expect(add.getByTestId("project-remote-name")).toBeVisible();
      await expect(add.getByTestId("project-remote-url-input")).toBeVisible();
      await shot(page, "settings-edit-subview", viewport);

      await add.getByTestId("project-remote-name").fill("upstream");
      await add.getByTestId("project-remote-url-input").fill(second);
      await expectCovered(add, "project-remote-coverage");
      await add.getByTestId("project-remote-submit").click();
      await expect(section.getByTestId("project-remote-row-upstream")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect(section.getByTestId("project-remote-row-origin")).toContainText("Default");
      await shot(page, "settings-multi", viewport, section);

      await section.getByTestId("project-remote-add-open").click();
      await expect(page.getByTestId("settings-subview-title")).toHaveText("Add remote");
      await expect(
        subview.getByTestId("project-remote-form").getByTestId("project-remote-name"),
      ).toBeVisible();
      await page.getByTestId("settings-modal-back").click();

      await section.getByTestId("project-remote-remove-upstream").click();
      const dialog = page.getByTestId("project-remote-remove-dialog");
      await expect(dialog).toContainText(
        `New work stops using ${second.replace("https://", "")}. ${TASK_HISTORY}`,
      );
      await expect(dialog.getByTestId("project-remote-remove-submit")).toBeEnabled({
        timeout: UI_TIMEOUT,
      });
      await shot(page, "remove-dialog", viewport);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();

      const adds = inputsOf(f, "projectRemotes.add");
      expect(adds).toHaveLength(2);
      expect(adds[0]).not.toHaveProperty("name");
      expect(adds[1]).toMatchObject({ name: "upstream", projectId: project.id });
      expectNoGitToken(f);
    });

    test(`New project: covered and blocked URLs, no Git token, Open Integrations (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const slug = uniqueSlug("covered");
      const covered = repoUrl(slug);
      const blocked = repoUrl(`${slug}-elsewhere`);
      f.grant(covered, APP);
      const form = await openNewProject(page, viewport);
      await expect(form.getByTestId("new-project-token")).toHaveCount(0);
      await expect(form.locator('input[type="password"]')).toHaveCount(0);

      await form.getByTestId("new-project-repo").fill(blocked);
      const blockedStatus = form.getByTestId("new-project-coverage-blocked");
      await expect(blockedStatus).toContainText(NOT_COVERED, { timeout: UI_TIMEOUT });
      await expect(
        blockedStatus.getByTestId("new-project-coverage-open-integrations"),
      ).toBeVisible();
      await expect(form.getByTestId("new-project-save")).toBeDisabled();
      await shot(page, "new-project-blocked", viewport);

      await form.getByTestId("new-project-repo").fill(covered);
      await form.getByTestId("new-project-slug").fill(slug);
      await expectCovered(form, "new-project-coverage");
      await expect(form.getByTestId("new-project-save")).toBeEnabled();
      await shot(page, "new-project-covered", viewport);
      await form.getByTestId("new-project-save").click();
      await expect(page.getByText("Project created")).toBeVisible({ timeout: UI_TIMEOUT });
      const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
      await expect(row).toContainText(covered, { timeout: UI_TIMEOUT });
      await expect(row).toContainText("main");

      const creates = inputsOf(f, "projectRemotes.createForAccount");
      expect(creates).toHaveLength(1);
      expect(creates[0]).toMatchObject({
        accountId: seed.organizationId,
        slug,
        preview: { repoUrl: covered, gitProvider: "github", defaultBranch: "main" },
      });
      expectNoGitToken(f);

      await page.getByTestId("org-add-project").click();
      await form.getByTestId("new-project-repo").fill(blocked);
      await blockedStatus.getByTestId("new-project-coverage-open-integrations").click();
      await expect(page.getByTestId("settings-account-integrations")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
    });

    test(`a Selected-project integration covers only its granted project (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const granted = await realProject(page, "granted");
      const other = await realProject(page, "ungranted");
      const url = repoUrl(`${granted.slug}-selected`);
      f.grant(url, { ...APP, label: "GitHub App · acme-rf (selected)", projects: [granted.id] });

      await openSettings(page, other.id, viewport);
      const otherForm = await openAttach(page);
      await otherForm.getByTestId("project-remote-url-input").fill(url);
      await expect(otherForm.getByTestId("project-remote-coverage-blocked")).toContainText(
        NOT_COVERED,
        { timeout: UI_TIMEOUT },
      );
      await expect(otherForm.getByTestId("project-remote-submit")).toBeDisabled();

      const create = await openNewProject(page, viewport);
      await create.getByTestId("new-project-repo").fill(url);
      await expect(create.getByTestId("new-project-coverage-blocked")).toContainText(NOT_COVERED, {
        timeout: UI_TIMEOUT,
      });
      await expect(create.getByTestId("new-project-save")).toBeDisabled();

      await openSettings(page, granted.id, viewport);
      const form = await openAttach(page);
      await form.getByTestId("project-remote-url-input").fill(url);
      await expectCovered(form, "project-remote-coverage", "GitHub App · acme-rf (selected)");
      await form.getByTestId("project-remote-submit").click();
      await expect((await remotesSection(page)).getByTestId("project-remote-url")).toHaveText(url, {
        timeout: UI_TIMEOUT,
      });
      expect(inputsOf(f, "projectRemotes.add")).toEqual([
        expect.objectContaining({ projectId: granted.id }),
      ]);
      expect(inputsOf(f, "projectRemotes.createForAccount")).toEqual([]);
    });

    test(`a PAT-backed remote's Connection Open → opens its integration (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "pat");
      // A listed integration ID, so the deep link's focus shows on the Integrations tab.
      const integrationId = await seedGithubAppInstallation(page, {
        accountId: seed.organizationId,
        installationId: Number(String(Date.now()).slice(-8)) + 1,
        targetLogin: `acme-rf-${project.slug}`,
        targetType: "Organization",
        repositorySelection: "all",
        repositories: [],
        state: "active",
      });
      const url = repoUrl(`${project.slug}-pat`);
      f.seedRemote(project, {
        name: "origin",
        repoUrl: url,
        connection: {
          kind: "pat",
          integrationId,
          label: "Account PAT · acme-rf",
          ready: true,
          problems: [],
          warnings: [],
          branchRules: "unchecked",
          sshReady: true,
        },
      });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await expect(section.getByTestId("settings-connection-label")).toHaveText(
        "Account PAT · acme-rf",
      );
      await section.getByTestId("settings-connection-open").click();
      await expect(page.getByTestId("settings-account-integrations")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect(page.locator(`[data-integration-id="${integrationId}"]`)).toHaveAttribute(
        "data-highlighted",
        "true",
      );
    });

    test(`a credential-bearing URL is refused locally in New project and Attach (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const secret = `ghp_${crypto.randomUUID().replaceAll("-", "")}`;
      const credentialUrl = `https://x-access-token:${secret}@github.com/acme-rf/private`;
      const clean = repoUrl(uniqueSlug("clean"));
      f.grant(clean, APP);
      const project = await realProject(page, "credential");

      const create = await openNewProject(page, viewport);
      await create.getByTestId("new-project-repo").fill(credentialUrl);
      await expect(create.getByText(CREDENTIAL_URL)).toBeVisible();
      await expect(create.getByTestId("new-project-save")).toBeDisabled();
      // A clean URL's coverage read is the barrier: the debounce has passed.
      await create.getByTestId("new-project-repo").fill(clean);
      await expectCovered(create, "new-project-coverage");

      await openSettings(page, project.id, viewport);
      const form = await openAttach(page);
      await form.getByTestId("project-remote-url-input").fill(credentialUrl);
      await expect(form.getByText(CREDENTIAL_URL)).toBeVisible();
      await expect(form.getByTestId("project-remote-submit")).toBeDisabled();
      await form.getByTestId("project-remote-url-input").fill(clean);
      await expectCovered(form, "project-remote-coverage");

      expect(f.requestsContaining(secret)).toEqual([]);
      expect(f.calls.filter((call) => JSON.stringify(call.input ?? null).includes(secret))).toEqual(
        [],
      );
    });

    test(`with surfaces off, an http:// URL still reaches legacy coverage unchanged (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      f.surfaces = { ...SURFACES_OFF };
      const project = await realProject(page, "legacy");
      const url = `http://gitlab.example.com/acme-rf/${project.slug}`;

      await openSettings(page, project.id, viewport);
      await page.getByTestId("project-repo-attach-open").click();
      await page.getByTestId("project-repo-attach-url").fill(url);
      await expect
        .poll(() => inputsOf(f, "project.repositoryCoverage"), { timeout: UI_TIMEOUT })
        .toContainEqual(expect.objectContaining({ repoUrl: url, projectId: project.id }));

      const create = await openNewProject(page, viewport);
      await expect(create.getByTestId("new-project-token")).toBeVisible();
      const before = f.mark();
      await create.getByTestId("new-project-repo").fill(url);
      await expect
        .poll(() => inputsOf(f, "project.repositoryCoverage", before), { timeout: UI_TIMEOUT })
        .toContainEqual({ accountId: seed.organizationId, repoUrl: url });
      expect(f.callsTo("projectRemotes.coverage")).toEqual([]);
    });

    test(`refused verification keeps the draft and sends no create or add (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const slug = uniqueSlug("denied");
      const url = repoUrl(slug);
      f.grant(url, APP);
      const project = await realProject(page, "denied-attach");

      const create = await openNewProject(page, viewport);
      await create.getByTestId("new-project-slug").fill(slug);
      await create.getByTestId("new-project-repo").fill(url);
      await expectCovered(create, "new-project-coverage");
      const save = create.getByTestId("new-project-save");
      f.denyNextProbe("runtime");
      await save.click();
      const runtime = create.getByTestId("repository-runtime-required");
      await expect(runtime).toContainText("Connect a runtime to verify the repository.", {
        timeout: UI_TIMEOUT,
      });
      await expect(runtime.getByRole("button", { name: "Connect a runtime" })).toBeVisible();
      await expect(create.getByTestId("new-project-slug")).toHaveValue(slug);
      await expect(create.getByTestId("new-project-repo")).toHaveValue(url);

      f.denyNextProbe("access");
      await save.click();
      const denied = create.getByTestId("new-project-verification-error");
      await expect(denied).toContainText(ACCESS_DENIED_MESSAGE, { timeout: UI_TIMEOUT });
      await expect(
        denied.getByTestId("new-project-verification-error-open-integrations"),
      ).toBeVisible();
      await expect(create.getByTestId("new-project-slug")).toHaveValue(slug);
      await expect(create.getByTestId("new-project-repo")).toHaveValue(url);

      // From Ready again: a generic setup conflict, and coverage now blocked.
      await expect(save).toBeEnabled({ timeout: UI_TIMEOUT });
      f.refuseNext("probe", "CONFLICT", SETUP_CHANGED_MESSAGE);
      f.revoke(url);
      await save.click();
      await expect(denied).toContainText(SETUP_CHANGED_MESSAGE, { timeout: UI_TIMEOUT });
      const blocked = create.getByTestId("new-project-coverage-blocked");
      await expect(blocked).toContainText(NOT_COVERED, { timeout: UI_TIMEOUT });
      await expect(blocked.getByTestId("new-project-coverage-open-integrations")).toBeVisible();
      await expect(create.getByTestId("new-project-coverage")).toHaveCount(0);
      await expect(save).toBeDisabled();
      expect(f.callsTo("projectRemotes.probe")).toHaveLength(3);
      expect(f.callsTo("projectRemotes.createForAccount")).toEqual([]);

      f.grant(url, APP);
      await openSettings(page, project.id, viewport);
      const form = await openAttach(page);
      await form.getByTestId("project-remote-url-input").fill(url);
      await expectCovered(form, "project-remote-coverage");
      const submit = form.getByTestId("project-remote-submit");
      f.denyNextProbe("runtime");
      await submit.click();
      await expect(form.getByTestId("repository-runtime-required")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect(form.getByTestId("project-remote-url-input")).toHaveValue(url);
      f.denyNextProbe("access");
      await submit.click();
      const attachDenied = form.getByTestId("project-remote-verification-error");
      await expect(attachDenied).toContainText(ACCESS_DENIED_MESSAGE, { timeout: UI_TIMEOUT });
      await expect(
        attachDenied.getByTestId("project-remote-verification-error-open-integrations"),
      ).toBeVisible();
      await expect(form.getByTestId("project-remote-url-input")).toHaveValue(url);

      await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
      f.refuseNext("probe", "CONFLICT", SETUP_CHANGED_MESSAGE);
      f.revoke(url);
      await submit.click();
      await expect(attachDenied).toContainText(SETUP_CHANGED_MESSAGE, { timeout: UI_TIMEOUT });
      const attachBlocked = form.getByTestId("project-remote-coverage-blocked");
      await expect(attachBlocked).toContainText(NOT_COVERED, { timeout: UI_TIMEOUT });
      await expect(form.getByTestId("project-remote-coverage")).toHaveCount(0);
      await expect(submit).toBeDisabled();
      expect(callsFor(f, "projectRemotes.probe", project.id)).toHaveLength(3);
      expect(f.callsTo("projectRemotes.add")).toEqual([]);

      await attachBlocked.getByTestId("project-remote-coverage-open-integrations").click();
      await expect(page.getByTestId("settings-account-integrations")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
    });

    test(`adding another remote: name required, invalid, duplicate and case-folded (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "names");
      const first = repoUrl(`${project.slug}-api`);
      const second = repoUrl(`${project.slug}-docs`);
      f.grant(first, APP);
      f.grant(second, APP);
      f.seedRemote(project, { name: "origin", repoUrl: first });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-edit").click();
      const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
      const name = form.getByTestId("project-remote-name");
      const submit = form.getByTestId("project-remote-submit");
      await form.getByTestId("project-remote-url-input").fill(second);
      await expectCovered(form, "project-remote-coverage");

      await submit.click();
      await expect(form.getByText("Name this remote.")).toBeVisible();
      await name.fill("-docs");
      await expect(
        form.getByText(
          "Use lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
        ),
      ).toBeVisible();
      await expect(submit).toBeDisabled();
      await name.fill("ORIGIN");
      await expect(form.getByText("Another remote already uses this name.")).toBeVisible();
      await expect(submit).toBeDisabled();
      await name.fill("Docs");
      await form.getByTestId("project-remote-url-input").fill(first);
      await expect(
        form.getByText("This repository is already a remote of this project."),
      ).toBeVisible();
      await expect(submit).toBeDisabled();
      expect(f.callsTo("projectRemotes.add")).toEqual([]);

      await form.getByTestId("project-remote-url-input").fill(second);
      await expectCovered(form, "project-remote-coverage");
      await submit.click();
      await expect(section.getByTestId("project-remote-row-docs")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      expect(inputsOf(f, "projectRemotes.add")).toEqual([
        expect.objectContaining({ name: "docs", projectId: project.id }),
      ]);
    });

    test(`a quarantined-only project shows its recovery row and names the new remote (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "quarantined");
      const stuck = repoUrl(`${project.slug}-stuck`);
      const fresh = repoUrl(`${project.slug}-fresh`);
      f.grant(fresh, APP);
      f.seedRemote(project, { name: "origin", repoUrl: stuck, state: "quarantined" });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await expect(section.getByTestId("project-repo-less-note")).toBeVisible();
      await expect(section.getByTestId("project-remote-recovery-origin")).toContainText(
        `${stuck.replace("https://", "")} · Quarantined`,
      );
      const form = await openAttach(page);
      await form.getByTestId("project-remote-url-input").fill(fresh);
      await expectCovered(form, "project-remote-coverage");
      await form.getByTestId("project-remote-submit").click();
      await expect(form.getByText("Name this remote.")).toBeVisible();
      expect(f.callsTo("projectRemotes.add")).toEqual([]);
      await form.getByTestId("project-remote-name").fill("primary");
      await form.getByTestId("project-remote-submit").click();
      await expect(section.getByTestId("project-remote-url")).toHaveText(fresh, {
        timeout: UI_TIMEOUT,
      });
      await expect(section.getByTestId("project-remote-recovery-origin")).toBeVisible();
      expect(inputsOf(f, "projectRemotes.add")).toEqual([
        expect.objectContaining({ name: "primary", projectId: project.id }),
      ]);
    });

    test(`managing a remote: branch saved against the version, default switched (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "manage");
      f.grant(repoUrl(`${project.slug}-api`), APP);
      f.grant(repoUrl(`${project.slug}-web`), APP);
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
      const upstream = f.seedRemote(project, {
        name: "upstream",
        repoUrl: repoUrl(`${project.slug}-web`),
      });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-manage-upstream").click();
      const manage = page
        .getByTestId("settings-subview-content")
        .getByTestId("project-remote-manage");
      const branch = manage.getByTestId("project-remote-branch-input");
      await expect(branch).toHaveValue("main", { timeout: UI_TIMEOUT });
      const version = f.versionOf(project.id);
      await branch.fill("develop");
      await branch.press("Enter");
      await expect
        .poll(() => inputsOf(f, "projectRemotes.updateBranch"), { timeout: UI_TIMEOUT })
        .toEqual([
          {
            accountId: seed.organizationId,
            projectId: project.id,
            version,
            remoteId: upstream,
            defaultBranch: "develop",
          },
        ]);
      await expect(branch).toHaveValue("develop");
      await page.getByTestId("settings-modal-back").click();
      const upstreamRow = section.getByTestId("project-remote-row-upstream");
      await expect(upstreamRow).toContainText("develop", { timeout: UI_TIMEOUT });

      const current = f.versionOf(project.id);
      await upstreamRow.getByTestId("project-remote-set-default-upstream").click();
      await expect(upstreamRow).toContainText("Default", { timeout: UI_TIMEOUT });
      await expect(
        section
          .getByTestId("project-remote-row-origin")
          .getByTestId("project-remote-set-default-origin"),
      ).toBeVisible();
      expect(inputsOf(f, "projectRemotes.setDefault")).toEqual([
        {
          accountId: seed.organizationId,
          projectId: project.id,
          version: current,
          remoteId: upstream,
        },
      ]);
    });

    test(`a stale write gets CONFLICT: reads refetch, the message shows, nothing is retargeted (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "stale");
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
      f.seedRemote(project, { name: "upstream", repoUrl: repoUrl(`${project.slug}-web`) });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      const upstreamRow = section.getByTestId("project-remote-row-upstream");
      await expect(upstreamRow).toContainText("main");
      f.changeBranch(project.id, "upstream", "release");
      await upstreamRow.getByTestId("project-remote-set-default-upstream").click();
      await expect(page.getByText(SETUP_CHANGED_MESSAGE)).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(upstreamRow).toContainText("release", { timeout: UI_TIMEOUT });
      await expect(upstreamRow).not.toContainText("Default");
      await expect(section.getByTestId("project-remote-row-origin")).toContainText("Default");
      expect(f.callsTo("projectRemotes.setDefault")).toHaveLength(1);
    });

    test(`removal: blocked, a blocker after a clean preflight, the last remote to no Git without a signal (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "removal");
      const mirrorUrl = repoUrl(`${project.slug}-mirror`);
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
      f.seedRemote(project, { name: "upstream", repoUrl: repoUrl(`${project.slug}-web`) });
      f.seedRemote(project, { name: "mirror", repoUrl: mirrorUrl });
      f.block(project.id, "upstream", "Disconnect Forge automation before removal.");
      const last = await realProject(page, "removal-last");
      f.seedRemote(last, { name: "origin", repoUrl: repoUrl(`${last.slug}-only`) });

      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      const dialog = page.getByTestId("project-remote-remove-dialog");
      const submit = dialog.getByTestId("project-remote-remove-submit");
      await section.getByTestId("project-remote-remove-upstream").click();
      await expect(dialog.getByTestId("project-remote-remove-blockers")).toHaveText(
        "Disconnect Forge automation before removal.",
        { timeout: UI_TIMEOUT },
      );
      await expect(dialog).toContainText(TASK_HISTORY);
      await expect(submit).toBeDisabled();
      await dialog.getByRole("button", { name: "Cancel" }).click();

      await section.getByTestId("project-remote-remove-mirror").click();
      await expect(dialog).toContainText(
        `New work stops using ${mirrorUrl.replace("https://", "")}. ${TASK_HISTORY}`,
      );
      await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
      const version = f.versionOf(project.id);
      f.block(project.id, "mirror", "Resolve webhook registration and teardown before removal.");
      expect(f.versionOf(project.id)).toBe(version);
      const before = f.mark();
      await submit.click();
      await expect(dialog.getByTestId("project-remote-remove-blockers")).toContainText(
        "Resolve webhook registration and teardown before removal.",
        { timeout: UI_TIMEOUT },
      );
      await expect(dialog).toBeVisible();
      await expect(submit).toBeDisabled();
      await expect
        .poll(() => callsFor(f, "projectRemotes.removalPreflight", project.id, before).length, {
          timeout: UI_TIMEOUT,
        })
        .toBeGreaterThan(0);
      expect(f.callsTo("projectRemotes.remove")).toHaveLength(1);
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(section.getByTestId("project-remote-row-mirror")).toBeVisible();

      await openSettings(page, last.id, viewport);
      const lastSection = await remotesSection(page);
      await lastSection.getByTestId("project-remote-edit").click();
      await page
        .getByTestId("settings-subview-content")
        .getByTestId("project-remote-remove-origin")
        .click();
      await expect(dialog).toContainText(LAST_REMOTE_COPY);
      await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
      const signals = f.signals.length;
      await submit.click();
      await expect(lastSection.getByTestId("project-repo-less-note")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect(page.getByTestId("settings-subview-content")).toHaveCount(0);
      expect(
        f.signals
          .slice(signals)
          .filter(
            (signal) => signal.type === "projectChanged" || signal.type === "projectListChanged",
          ),
      ).toEqual([]);
      expect(callsFor(f, "projectRemotes.remove", last.id)).toHaveLength(1);
    });

    test(`installed hook removal can be finished after reload or a lost reply (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "hooked");
      const remoteId = f.seedRemote(project, { name: "origin", repoUrl: repoUrl(project.slug) });
      f.hookCleanup(project.id, "origin", {
        kind: "pending",
        notBefore: new Date("2031-02-04T20:00:00Z"),
      });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-edit").click();
      await page.getByTestId("project-remote-remove-origin").click();
      if (viewport === "390") f.failAfterCommit("remove", "abort");
      await page.getByTestId("project-remote-remove-submit").click();
      const retiring = section.getByTestId("project-remote-retirement");
      await expect(retiring).toContainText("Hook cleanup pending");
      await expect(retiring).toContainText("2031");
      const generation = crypto.randomUUID();
      f.hookCleanup(project.id, "origin", {
        kind: "manual",
        block: { code: "callback_changed", generation },
        owner: { kind: "cleanup", cleanupId: "hook-owner" },
      });
      // Settings consumes the deep link. Reload the page and reopen the same project.
      await page.reload();
      await openSettings(page, project.id, viewport);
      await expect(retiring).toContainText("Manual review required");
      for (const text of [generation, "callback_changed", "hook-owner"])
        await expect(retiring).toContainText(text);
      await expect(retiring.getByRole("button")).toHaveCount(1);
      const check = retiring.getByRole("button", { name: "Check again" });
      f.refuseNext("get", "INTERNAL_SERVER_ERROR", "Could not read settings.");
      await check.click();
      await expect(retiring.getByRole("alert")).toBeVisible();
      f.hookCleanup(project.id, "origin", { kind: "settled" });
      await check.click();
      const finish = retiring.getByRole("button", { name: "Finish removal" });
      await expect(finish).toBeEnabled();
      expect(f.callsTo("projectRemotes.remove")).toHaveLength(1);
      const version = f.versionOf(project.id);
      f.failAfterCommit("remove", "error");
      await finish.click();
      await expect(retiring).toHaveCount(0);
      await expect(section.getByTestId("project-repo-less-note")).toBeVisible();
      expect(f.callsTo("projectRemotes.remove").map((call) => call.input)).toEqual([
        expect.objectContaining({ projectId: project.id, remoteId }),
        expect.objectContaining({ projectId: project.id, remoteId, version }),
      ]);
      expect(f.remotesOf(project.id)).toMatchObject([{ id: remoteId, state: "retired" }]);
    });

    test(`the last removal committed without an acknowledgement reconciles to no Git; a refusal keeps the dialog (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const dialog = page.getByTestId("project-remote-remove-dialog");
      for (const outcome of ["abort", "error"] as const) {
        const project = await realProject(page, `unacked-${outcome}`);
        f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-only`) });
        await openSettings(page, project.id, viewport);
        const section = await remotesSection(page);
        await section.getByTestId("project-remote-edit").click();
        await page
          .getByTestId("settings-subview-content")
          .getByTestId("project-remote-remove-origin")
          .click();
        await expect(dialog.getByTestId("project-remote-remove-submit")).toBeEnabled({
          timeout: UI_TIMEOUT,
        });
        f.failAfterCommit("remove", outcome);
        if (outcome === "error")
          f.refuseNext("get", "INTERNAL_SERVER_ERROR", "Could not read settings.");
        const signals = f.signals.length;
        await dialog.getByTestId("project-remote-remove-submit").click();
        if (outcome === "error") {
          await expect(dialog.getByTestId("project-remote-remove-submit")).toBeDisabled();
          await expect(dialog).not.toContainText("Current settings are shown");
          await dialog.getByTestId("project-remote-remove-recheck").click();
        }
        await expect(section.getByTestId("project-repo-less-note")).toBeVisible({
          timeout: UI_TIMEOUT,
        });
        await expect(dialog).toBeHidden();
        expect(callsFor(f, "projectRemotes.remove", project.id), outcome).toHaveLength(1);
        expect(
          f.signals.slice(signals).filter((signal) => signal.type === "projectChanged"),
        ).toEqual([]);
      }

      const refused = await realProject(page, "refused");
      f.seedRemote(refused, { name: "origin", repoUrl: repoUrl(`${refused.slug}-only`) });
      await openSettings(page, refused.id, viewport);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-edit").click();
      await page
        .getByTestId("settings-subview-content")
        .getByTestId("project-remote-remove-origin")
        .click();
      await expect(dialog.getByTestId("project-remote-remove-submit")).toBeEnabled({
        timeout: UI_TIMEOUT,
      });
      f.refuseNext("remove", "CONFLICT", SETUP_CHANGED_MESSAGE);
      await dialog.getByTestId("project-remote-remove-submit").click();
      await expect(dialog.getByTestId("project-remote-remove-notice")).toHaveText(
        SETUP_CHANGED_MESSAGE,
        { timeout: UI_TIMEOUT },
      );
      await expect(dialog).toBeVisible();
      expect(callsFor(f, "projectRemotes.remove", refused.id)).toHaveLength(1);
      expect(f.remotesOf(refused.id).map((remote) => remote.state)).toEqual(["attached"]);
    });

    test(`the library is invalidated by attach and last removal without a signal or an observer (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const library = page.getByTestId("settings-workflow-library-list");
      async function openLibrary() {
        await switchTab(page, viewport, "workflows", "Workflows & Roles");
        await page.getByTestId("settings-workflow-library").click();
        await expect(library).toBeVisible({ timeout: UI_TIMEOUT });
      }
      for (const variant of [
        { write: "add", outcome: "respond" },
        { write: "add", outcome: "abort" },
        { write: "remove", outcome: "respond" },
        { write: "remove", outcome: "abort" },
      ] as const) {
        const project = await realProject(page, `library-${variant.write}`);
        const url = repoUrl(`${project.slug}-lib`);
        f.grant(url, APP);
        if (variant.write === "remove") f.seedRemote(project, { name: "origin", repoUrl: url });
        await openSettings(page, project.id, viewport);
        await openLibrary();
        expect(callsFor(f, "playbook.listForProject", project.id).length).toBeGreaterThan(0);

        await switchTab(page, viewport, "general", "General");
        const held = f.hold(variant.write, variant.outcome);
        if (variant.write === "add") {
          const form = await openAttach(page);
          await form.getByTestId("project-remote-url-input").fill(url);
          await expectCovered(form, "project-remote-coverage");
          await form.getByTestId("project-remote-submit").click();
        } else {
          await (await remotesSection(page)).getByTestId("project-remote-edit").click();
          await page
            .getByTestId("settings-subview-content")
            .getByTestId("project-remote-remove-origin")
            .click();
          const submit = page.getByTestId("project-remote-remove-submit");
          await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
          await submit.click();
        }
        await held.arrived;
        if (variant.write === "remove") {
          const dialog = page.getByTestId("project-remote-remove-dialog");
          await dialog.getByRole("button", { name: "Cancel" }).click();
          await expect(dialog).toBeHidden();
        }
        // Primed again while the write is held, so only its settlement can
        // make the cached library stale before the default stale time.
        await openLibrary();
        await switchTab(page, viewport, "memories", "Memory");
        const signals = f.signals.length;
        const released = held.release();
        // The modal's own project read refetches when the write settles; the
        // library was invalidated in the same settlement, with no observer.
        await expect
          .poll(() => callsFor(f, "project.get", project.id, released).length, {
            timeout: UI_TIMEOUT,
          })
          .toBeGreaterThan(0);
        const settled = f.mark();
        await openLibrary();
        await expect
          .poll(() => callsFor(f, "playbook.listForProject", project.id, settled).length, {
            timeout: UI_TIMEOUT,
          })
          .toBeGreaterThan(0);
        expect(
          f.signals.slice(signals).filter((signal) => signal.type === "projectChanged"),
          `${variant.write} ${variant.outcome}`,
        ).toEqual([]);
      }
    });

    test(`a create committed with a coded internal error shows unconfirmed, lists the project, replays nothing (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const slug = uniqueSlug("unconfirmed");
      const url = repoUrl(slug);
      f.grant(url, APP);
      f.failAfterCommit("createForAccount", "error");
      const form = await openNewProject(page, viewport);
      await form.getByTestId("new-project-repo").fill(url);
      await form.getByTestId("new-project-slug").fill(slug);
      await expectCovered(form, "new-project-coverage");
      await form.getByTestId("new-project-save").click();
      await expect(form.getByTestId("new-project-unconfirmed")).toHaveText(UNCONFIRMED_PROJECT, {
        timeout: UI_TIMEOUT,
      });
      await page.getByTestId("settings-modal-back").click();
      const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
      await expect(row).toContainText(url, { timeout: UI_TIMEOUT });
      expect(f.callsTo("projectRemotes.createForAccount")).toHaveLength(1);
      expect(f.callsTo("projectRemotes.probe")).toHaveLength(1);
    });

    test(`a grant made in Integrations turns a blocked Attach covered after returning, without reload (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "grant");
      const url = repoUrl(`${project.slug}-later`);
      await openSettings(page, project.id, viewport);
      await page.evaluate(() => {
        document.documentElement.dataset.remoteFixtureSession = "kept";
      });
      const blockedForm = await openAttach(page);
      await blockedForm.getByTestId("project-remote-url-input").fill(url);
      const blocked = blockedForm.getByTestId("project-remote-coverage-blocked");
      await expect(blocked).toContainText(NOT_COVERED, { timeout: UI_TIMEOUT });
      await blocked.getByTestId("project-remote-coverage-open-integrations").click();
      await expect(page.getByTestId("settings-account-integrations")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      f.grant(url, { ...APP, projects: [project.id] });

      await switchTab(page, viewport, "projects", "Projects");
      await page.getByTestId(`org-project-row-${project.id}`).click();
      const form = await openAttach(page);
      await form.getByTestId("project-remote-url-input").fill(url);
      await expectCovered(form, "project-remote-coverage");
      await form.getByTestId("project-remote-submit").click();
      await expect((await remotesSection(page)).getByTestId("project-remote-url")).toHaveText(url, {
        timeout: UI_TIMEOUT,
      });
      expect(await page.evaluate(() => document.documentElement.dataset.remoteFixtureSession)).toBe(
        "kept",
      );
    });

    test(`held-open legacy forms send no legacy write once surfaces flip (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      f.surfaces = { ...SURFACES_OFF };
      const project = await realProject(page, "held");
      const url = `https://gitlab.example.com/acme-rf/${project.slug}`;

      await openSettings(page, project.id, viewport);
      await page.getByTestId("project-repo-attach-open").click();
      const panel = page.getByTestId("project-repo-attach-panel");
      await panel.getByTestId("project-repo-attach-url").fill(url);
      await panel.getByTestId("project-repo-attach-token").fill("glpat-held-open-fixture");
      f.surfaces = {
        remotes: true,
        removal: true,
        recovery: true,
        branchEditing: true,
        hooks: false,
        forge: false,
      };
      await panel.getByTestId("project-repo-attach-next").click();
      await expect(page.getByTestId("stale-repository-form")).toContainText(STALE_FORM, {
        timeout: UI_TIMEOUT,
      });

      f.surfaces = { ...SURFACES_OFF };
      const create = await openNewProject(page, viewport);
      await create.getByTestId("new-project-slug").fill(uniqueSlug("held"));
      await create.getByTestId("new-project-repo").fill(url);
      await create.getByTestId("new-project-token").fill("glpat-held-open-fixture");
      f.surfaces = {
        remotes: true,
        removal: true,
        recovery: true,
        branchEditing: true,
        hooks: false,
        forge: false,
      };
      await create.getByTestId("new-project-save").click();
      await expect(create.getByTestId("new-project-path-changed")).toHaveText(PATH_CHANGED, {
        timeout: UI_TIMEOUT,
      });
      await expect(create.getByTestId("new-project-token")).toHaveCount(0);

      for (const path of [
        "project.probeRepository",
        "project.update",
        "project.createForAccount",
        "projectRemotes.probe",
        "projectRemotes.createForAccount",
        "projectRemotes.add",
      ])
        expect(f.callsTo(path), path).toEqual([]);
    });

    test(`a branch draft typed before another change is refused at the Save check, then saves against the new version (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "branch-tab");
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
      await openSettings(page, project.id, viewport);
      await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
      const section = await remotesSection(page);
      const branch = section.getByTestId("project-remote-branch-input");
      const saveCheck = section.getByRole("button", { name: "Save" });
      await expect(branch).toHaveValue("main", { timeout: UI_TIMEOUT });
      await expect.poll(() => f.pendingCalls).toBe(0);

      await branch.fill("develop");
      // Another writer moves the settings while the draft is open.
      f.changeBranch(project.id, "origin", "release");
      const before = f.mark();
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await expect
        .poll(() => f.callsTo("projectRemotes.get", before).length, { timeout: UI_TIMEOUT })
        .toBe(1);
      await expect.poll(() => f.pendingCalls).toBe(0);
      await expect(branch).toHaveValue("develop");
      await expect(saveCheck).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(saveCheck).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(
        section.getByRole("alert").filter({
          hasText: "Settings changed while you were editing. Review and save again.",
        }),
      ).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(branch).toHaveValue("release");
      expect(f.callsTo("projectRemotes.updateBranch")).toEqual([]);
      // The refused Save button is gone, and the dialog takes focus back from it
      // on the next frame: typing waits for that frame, or the dialog steals the field.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));

      await branch.fill("develop");
      await expect(saveCheck).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(saveCheck).toBeFocused();
      await page.keyboard.press("Enter");
      await expect
        .poll(() => inputsOf(f, "projectRemotes.updateBranch"), { timeout: UI_TIMEOUT })
        .toEqual([
          {
            accountId: seed.organizationId,
            projectId: project.id,
            version: f.versionOf(project.id),
            remoteId: expect.any(String),
            defaultBranch: "develop",
          },
        ]);
      await expect(branch).toHaveValue("develop");
    });

    test(`an unconfirmed add stays open while only its name matches another writer's remote (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "unsettled");
      const first = repoUrl(`${project.slug}-api`);
      const second = repoUrl(`${project.slug}-docs`);
      f.grant(first, APP);
      f.grant(second, APP);
      f.seedRemote(project, { name: "origin", repoUrl: first });
      await openSettings(page, project.id, viewport);
      await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-edit").click();
      const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
      await form.getByTestId("project-remote-name").fill("docs");
      await form.getByTestId("project-remote-url-input").fill(second);
      await expectCovered(form, "project-remote-coverage");
      // The add is not applied, and its reply cannot say so.
      f.refuseNext("add", "INTERNAL_SERVER_ERROR", "Synthetic add failure.");
      await form.getByTestId("project-remote-submit").click();
      await expect(form.getByTestId("project-remote-unconfirmed")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => f.pendingCalls).toBe(0);

      // Another writer adds a remote of that name for another repository.
      f.seedRemote(project, { name: "docs", repoUrl: repoUrl(`${project.slug}-other`) });
      const before = f.mark();
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await expect(form.getByText("Another remote already uses this name.")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => f.pendingCalls).toBe(0);
      expect(f.callsTo("projectRemotes.get", before)).toHaveLength(1);
      await expect(form).toBeVisible();
      await expect(form.getByTestId("project-remote-unconfirmed")).toBeVisible();
      expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
      expect(f.remotesOf(project.id).map((remote) => remote.repoUrl)).not.toContain(second);
    });

    test(`keyboard only: attach a covered URL, add a second remote, remove with confirmation (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "keyboard");
      const first = repoUrl(`${project.slug}-api`);
      const second = repoUrl(`${project.slug}-web`);
      f.grant(first, APP);
      f.grant(second, APP);
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      const subview = page.getByTestId("settings-subview-content");

      const attach: string[] = [];
      await section.getByTestId("project-remote-attach-open").focus();
      attach.push(await focused(page));
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("settings-modal-back")).toBeFocused({ timeout: UI_TIMEOUT });
      attach.push(await focused(page));
      await tabTo(page, "project-remote-url-input", attach);
      await page.keyboard.type(first);
      await expectCovered(subview, "project-remote-coverage");
      await tabTo(page, "project-remote-submit", attach);
      await page.keyboard.press("Enter");
      await expect(section.getByTestId("project-remote-url")).toHaveText(first, {
        timeout: UI_TIMEOUT,
      });

      const add: string[] = [];
      await section.getByTestId("project-remote-edit").focus();
      add.push(await focused(page));
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("settings-modal-back")).toBeFocused({ timeout: UI_TIMEOUT });
      add.push(await focused(page));
      await tabTo(page, "project-remote-name", add);
      await page.keyboard.type("upstream");
      await tabTo(page, "project-remote-url-input", add);
      await page.keyboard.type(second);
      await expectCovered(subview, "project-remote-coverage");
      await tabTo(page, "project-remote-submit", add);
      await page.keyboard.press("Space");
      await expect(section.getByTestId("project-remote-row-upstream")).toBeVisible({
        timeout: UI_TIMEOUT,
      });

      const remove: string[] = [];
      await section.getByTestId("project-remote-remove-upstream").focus();
      remove.push(await focused(page));
      await page.keyboard.press("Space");
      const dialog = page.getByTestId("project-remote-remove-dialog");
      await expect(dialog).toBeVisible({ timeout: UI_TIMEOUT });
      await expect
        .poll(() => dialog.evaluate((element) => element.contains(document.activeElement)))
        .toBe(true);
      remove.push(await focused(page));
      await expect(dialog.getByTestId("project-remote-remove-submit")).toBeEnabled({
        timeout: UI_TIMEOUT,
      });
      await tabTo(page, "project-remote-remove-submit", remove);
      await page.keyboard.press("Enter");
      await expect(dialog).toBeHidden({ timeout: UI_TIMEOUT });
      await expect(section.getByTestId("project-remote-row-upstream")).toHaveCount(0);
      await expect(section.getByTestId("project-remote-url")).toHaveText(first);

      expect(inputsOf(f, "projectRemotes.add")).toEqual([
        expect.not.objectContaining({ name: expect.anything() }),
        expect.objectContaining({ name: "upstream" }),
      ]);
      expect(inputsOf(f, "projectRemotes.remove")).toHaveLength(1);
      const file = evidencePath("keyboard-evidence.txt");
      await mkdir(dirname(file), { recursive: true });
      await appendFile(
        file,
        [
          `[${viewport}] attach: ${attach.join(" > ")}`,
          `[${viewport}] add: ${add.join(" > ")}`,
          `[${viewport}] remove: ${remove.join(" > ")}`,
          "",
        ].join("\n"),
      );
    });
  }

  for (const viewport of VIEWPORTS) {
    test(`New project: Cancel during a held probe sends nothing; Git off by keyboard clears the probe failure and creates once (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const cancelled = uniqueSlug("cancelled");
      const covered = repoUrl(cancelled);
      f.grant(covered, APP);
      const form = await openNewProject(page, viewport);
      await form.getByTestId("new-project-slug").fill(cancelled);
      await form.getByTestId("new-project-repo").fill(covered);
      await expectCovered(form, "new-project-coverage");
      const probe = f.hold("probe");
      await form.getByTestId("new-project-save").click();
      await probe.arrived;
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByTestId("org-add-project")).toBeVisible({ timeout: UI_TIMEOUT });
      probe.release();
      const [held] = f.callsTo("projectRemotes.probe");
      if (!held) throw new Error("New project sent no probe");
      await expect.poll(() => held.outcome?.kind, { timeout: UI_TIMEOUT }).toBe("result");

      // Keyboard only from here: focus moves by focus(), every action is a key press.
      const slug = uniqueSlug("git-off");
      await page.getByTestId("org-add-project").focus();
      await page.keyboard.press("Enter");
      const slugInput = form.getByTestId("new-project-slug");
      await expect(slugInput).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(slugInput).toHaveValue("");
      await slugInput.focus();
      await page.keyboard.type(slug);
      await form.getByTestId("new-project-repo").focus();
      await page.keyboard.type(covered);
      await expectCovered(form, "new-project-coverage");
      f.denyNextProbe("access");
      const save = form.getByTestId("new-project-save");
      await save.focus();
      await page.keyboard.press("Enter");
      const denied = form.getByTestId("new-project-verification-error");
      await expect(denied).toContainText(ACCESS_DENIED_MESSAGE, { timeout: UI_TIMEOUT });
      const git = form.getByTestId("new-project-connect-repository");
      await git.focus();
      await page.keyboard.press("Space");
      await expect(git).toHaveAttribute("aria-checked", "false");
      // A project without a repository shows no repository refusal.
      await expect(denied).toHaveCount(0);
      await expect(form.getByTestId("new-project-repo")).toHaveCount(0);
      await shot(page, "new-project-git-off", viewport);
      await save.focus();
      await page.keyboard.press("Enter");
      const row = page.locator('[data-testid^="org-project-row-"]').filter({ hasText: slug });
      await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(row).toContainText("—");
      await shot(page, "new-project-git-off-listed", viewport);

      const creates = inputsOf(f, "projectRemotes.createForAccount");
      expect(creates).toEqual([expect.objectContaining({ accountId: seed.organizationId, slug })]);
      expect(creates[0]).not.toHaveProperty("preview");
      expect(f.callsTo("projectRemotes.probe")).toHaveLength(2);
      expect(f.callsTo("project.createForAccount")).toEqual([]);
      expectNoGitToken(f);
    });

    test(`remote summaries keep each branch and connection word on one line (${viewport})`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "words");
      const first = repoUrl(`${project.slug}-api-gateway-service`);
      const second = repoUrl(`${project.slug}-web`);
      f.grant(first, APP);
      f.grant(second, APP);
      f.seedRemote(project, {
        name: "origin",
        repoUrl: first,
        defaultBranch: "release-candidate-2026",
      });
      f.seedRemote(project, { name: "upstream", repoUrl: second, defaultBranch: "main" });
      await openSettings(page, project.id, viewport);
      const section = await remotesSection(page);
      const words = section.locator(
        '[data-testid="project-remote-summary-branch"], [data-testid="project-remote-summary-connection"]',
      );
      await expect(words).toHaveCount(4, { timeout: UI_TIMEOUT });
      await expect(section.getByTestId("project-remote-summary-origin")).toContainText(
        "release-candidate-2026",
      );
      // Each word of a branch or connection label sits on exactly one line.
      const split = await words.evaluateAll((spans) =>
        spans.flatMap((span) => {
          const text = span.firstChild;
          if (!(text instanceof Text)) return [`${span.textContent}: not one text node`];
          const broken: string[] = [];
          for (const match of text.data.matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(text, match.index);
            range.setEnd(text, match.index + match[0].length);
            const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
            if (lines.size !== 1) broken.push(match[0]);
          }
          return broken;
        }),
      );
      expect(split).toEqual([]);
      await shot(page, "remote-summaries", viewport, section);
    });
  }

  test("projectListChanged refreshes the open Projects table with exactly one projectRemotes.list", async ({
    page,
  }) => {
    const f = await start(page);
    // Real metadata first, before the page subscribes: its own signal is not under test.
    const project = await realProject(page, "list-signal");
    const multi = await realProject(page, "list-multi");
    f.seedRemote(multi, { name: "origin", repoUrl: repoUrl(`${multi.slug}-api`) });
    f.seedRemote(multi, { name: "upstream", repoUrl: repoUrl(`${multi.slug}-web`) });
    await page.goto("/home");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    const row = page.getByTestId(`org-project-row-${project.id}`);
    await expect(row).toContainText("—", { timeout: UI_TIMEOUT });
    await expect(page.getByTestId(`org-project-row-${multi.id}`)).toContainText(
      `${repoUrl(`${multi.slug}-api`)}+1`,
    );
    await expect.poll(() => f.pendingCalls).toBe(0);

    const url = repoUrl(`${project.slug}-signal`);
    f.seedRemote(project, { name: "origin", repoUrl: url });
    const before = f.mark();
    const signals = f.signals.length;
    await publishUserSignal(page, { kind: "projectListChanged", accountId: seed.organizationId });
    await expect(row).toContainText(url, { timeout: UI_TIMEOUT });
    await expect.poll(() => f.pendingCalls).toBe(0);
    expect(f.callsTo("projectRemotes.list", before)).toHaveLength(1);
    expect(f.callsTo("projectRemotes.get", before)).toEqual([]);
    expect(
      f.signals
        .slice(signals)
        .filter(
          (signal) => signal.type === "projectListChanged" || signal.type === "projectChanged",
        )
        .map((signal) => signal.type),
    ).toEqual(["projectListChanged"]);
  });

  test("a Projects table held open across a rollback returns to the scalar columns", async ({
    page,
  }) => {
    const f = await start(page);
    const multi = await realProject(page, "rollback");
    f.seedRemote(multi, { name: "origin", repoUrl: repoUrl(`${multi.slug}-api`) });
    f.seedRemote(multi, { name: "upstream", repoUrl: repoUrl(`${multi.slug}-web`) });
    // A project the scalar contract created, with its own URL and branch, now shown through one remote.
    const legacySlug = uniqueSlug("rollback-scalar");
    const legacyUrl = repoUrl(`${legacySlug}-legacy`);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const scalar = await createRealProject(page, {
      accountId: seed.organizationId,
      slug: legacySlug,
      repoUrl: legacyUrl,
      defaultBranch: LEGACY_BRANCH,
      gitProvider: "github",
      gitToken: await sealForAccount(
        client,
        seed.organizationId,
        "synthetic-rollback-legacy-pat",
        legacyUrl,
      ),
    });
    f.seedRemote(scalar, { name: "origin", repoUrl: repoUrl(`${legacySlug}-remote`) });
    await page.goto("/home");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    const row = page.getByTestId(`org-project-row-${multi.id}`);
    await expect(row).toContainText(`${repoUrl(`${multi.slug}-api`)}+1`, {
      timeout: UI_TIMEOUT,
    });
    const scalarRow = page.getByTestId(`org-project-row-${scalar.id}`);
    await expect(scalarRow).toContainText(repoUrl(`${legacySlug}-remote`));
    await expect(scalarRow).toContainText("main");
    await expect.poll(() => f.pendingCalls).toBe(0);

    // The router is unmounted again: its reads are gone, with no signal about the switch.
    f.surfaces = { ...SURFACES_OFF };
    f.refuseNext("list", "NOT_FOUND", 'No procedure found on path "projectRemotes.list"');
    const before = f.mark();
    await publishUserSignal(page, { kind: "projectListChanged", accountId: seed.organizationId });
    await expect(row).not.toContainText("+1", { timeout: UI_TIMEOUT });
    await expect(row).toContainText("—");
    // The persisted scalar URL and branch come back, not the remote's.
    await expect(scalarRow).toContainText(legacyUrl);
    await expect(scalarRow).not.toContainText(repoUrl(`${legacySlug}-remote`));
    await expect(scalarRow).toContainText(LEGACY_BRANCH);
    await expect.poll(() => f.pendingCalls).toBe(0);
    const [listed, ...again] = f.callsTo("projectRemotes.list", before);
    if (!listed) throw new Error("The Projects table did not read projectRemotes.list");
    // The missing procedure is not retried; the served contract is read again instead.
    expect(again).toEqual([]);
    expect(f.callsTo("remoteCutover.surfaces", listed.seq)).not.toHaveLength(0);
  });

  test("Back during a held attach, then reopen: the release keeps the new draft open and the remote persists", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "held-add");
    const first = repoUrl(`${project.slug}-api`);
    const draft = repoUrl(`${project.slug}-draft`);
    f.grant(first, APP);
    f.grant(draft, APP);
    await openSettings(page, project.id, "desktop");
    const form = await openAttach(page);
    await form.getByTestId("project-remote-url-input").fill(first);
    await expectCovered(form, "project-remote-coverage");
    const add = f.hold("add");
    await form.getByTestId("project-remote-submit").click();
    await add.arrived;
    await page.getByTestId("settings-modal-back").click();
    const reopened = await openAttach(page);
    await reopened.getByTestId("project-remote-url-input").fill(draft);
    await expectCovered(reopened, "project-remote-coverage");
    const released = add.release();
    // The settled add refreshes the remotes; the reopened form takes a name beside them.
    await expect
      .poll(() => callsFor(f, "projectRemotes.get", project.id, released).length, {
        timeout: UI_TIMEOUT,
      })
      .toBeGreaterThan(0);
    await expect(reopened.getByTestId("project-remote-name")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect.poll(() => f.pendingCalls).toBe(0);
    await expect(reopened).toBeVisible();
    await expect(reopened.getByTestId("project-remote-url-input")).toHaveValue(draft);
    expect(inputsOf(f, "projectRemotes.add")).toEqual([
      expect.objectContaining({
        projectId: project.id,
        preview: expect.objectContaining({ repoUrl: first }),
      }),
    ]);
    expect(
      f.remotesOf(project.id).map(({ name, repoUrl, state }) => ({ name, repoUrl, state })),
    ).toEqual([{ name: "origin", repoUrl: first, state: "attached" }]);
    await page.getByTestId("settings-modal-back").click();
    await expect((await remotesSection(page)).getByTestId("project-remote-url")).toHaveText(first, {
      timeout: UI_TIMEOUT,
    });
  });

  test("an out-of-band removal during a held probe: the single Edit view closes, the multi Add view stays with its notice, and no add is sent", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "detached");
    const second = repoUrl(`${project.slug}-web`);
    f.grant(second, APP);
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await openSettings(page, project.id, "desktop");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    const section = await remotesSection(page);
    await section.getByTestId("project-remote-edit").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await form.getByTestId("project-remote-name").fill("upstream");
    await form.getByTestId("project-remote-url-input").fill(second);
    await expectCovered(form, "project-remote-coverage");
    const probe = f.hold("probe");
    await form.getByTestId("project-remote-submit").click();
    await probe.arrived;
    f.retire(project.id, "origin");
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect(page.getByTestId("project-remote-repository")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    await expect(section.getByTestId("project-remote-attach-open")).toBeVisible();
    probe.release();
    const [singleProbe] = callsFor(f, "projectRemotes.probe", project.id);
    if (!singleProbe) throw new Error("The Edit view sent no probe");
    await expect.poll(() => singleProbe.outcome?.kind, { timeout: UI_TIMEOUT }).toBe("result");

    const multi = await realProject(page, "detached-multi");
    const docs = repoUrl(`${multi.slug}-docs`);
    f.grant(docs, APP);
    f.seedRemote(multi, { name: "origin", repoUrl: repoUrl(`${multi.slug}-api`) });
    f.seedRemote(multi, { name: "upstream", repoUrl: repoUrl(`${multi.slug}-web`) });
    await openSettings(page, multi.id, "desktop");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    const multiSection = await remotesSection(page);
    await multiSection.getByTestId("project-remote-add-open").click();
    const add = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await add.getByTestId("project-remote-name").fill("docs");
    await add.getByTestId("project-remote-url-input").fill(docs);
    await expectCovered(add, "project-remote-coverage");
    const held = f.hold("probe");
    await add.getByTestId("project-remote-submit").click();
    await held.arrived;
    f.retire(multi.id, "origin");
    f.retire(multi.id, "upstream");
    await publishUserSignal(page, { kind: "projectChanged", projectId: multi.id });
    const notice = add.getByTestId("project-remote-add-context");
    await expect(notice).toHaveText(NO_REMOTE_TO_ADD_BESIDE, { timeout: UI_TIMEOUT });
    held.release();
    const [multiProbe] = callsFor(f, "projectRemotes.probe", multi.id);
    if (!multiProbe) throw new Error("The Add view sent no probe");
    await expect.poll(() => multiProbe.outcome?.kind, { timeout: UI_TIMEOUT }).toBe("result");
    // With nothing to add beside, the form offers no Add.
    await expect(add.getByTestId("project-remote-submit")).toBeDisabled();
    await expect(notice).toHaveText(NO_REMOTE_TO_ADD_BESIDE);
    await expect(add.getByTestId("project-remote-unconfirmed")).toHaveCount(0);
    await shot(page, "add-without-remote", "desktop");
    expect(f.callsTo("projectRemotes.add")).toEqual([]);
  });

  test("a rename after an unconfirmed add survives the read that finds the add", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "rename");
    const second = repoUrl(`${project.slug}-docs`);
    f.grant(second, APP);
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await openSettings(page, project.id, "desktop");
    const section = await remotesSection(page);
    await section.getByTestId("project-remote-edit").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await form.getByTestId("project-remote-name").fill("docs");
    await form.getByTestId("project-remote-url-input").fill(second);
    await expectCovered(form, "project-remote-coverage");
    await expect.poll(() => f.pendingCalls).toBe(0);
    // The add lands but its reply is lost, and the read that would settle it fails.
    f.failAfterCommit("add", "abort");
    f.refuseNext("get", "INTERNAL_SERVER_ERROR", "Synthetic remotes read failure.");
    await form.getByTestId("project-remote-submit").click();
    await expect(form.getByTestId("project-remote-unconfirmed")).toHaveText(
      UNCONFIRMED_REMOTE_CHANGE,
      { timeout: UI_TIMEOUT },
    );
    const failed = form.getByTestId("project-remote-reconcile-failed");
    await expect(failed).toBeVisible({ timeout: UI_TIMEOUT });
    const name = form.getByTestId("project-remote-name");
    await expect(name).toBeEditable();
    await name.fill("docs-renamed");
    const before = f.mark();
    await failed.getByTestId("project-remote-reconcile-failed-retry").click();
    // The read landed: the added repository is now one of this project's remotes.
    await expect(
      form.getByText("This repository is already a remote of this project."),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(failed).toHaveCount(0);
    await expect.poll(() => f.pendingCalls).toBe(0);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(1);
    // The read shows the add; the edited draft is not that add, so it stays.
    await expect(form).toBeVisible();
    await expect(name).toHaveValue("docs-renamed");
    await expect(form.getByTestId("project-remote-url-input")).toHaveValue(second);
    expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
    expect(
      f
        .remotesOf(project.id)
        .filter((remote) => remote.state === "attached")
        .map((remote) => remote.name),
    ).toEqual(["origin", "docs"]);
  });

  for (const failedReads of [0, 1]) {
    test(`an unconfirmed add closes from the read that finds it after the settings refresh failed${failedReads ? ", on Retry once that read failed too" : ""}`, async ({
      page,
    }) => {
      const f = await start(page);
      const project = await realProject(page, "refresh-failed");
      const second = repoUrl(`${project.slug}-docs`);
      f.grant(second, APP);
      f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
      await openSettings(page, project.id, "desktop");
      await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
      const section = await remotesSection(page);
      await section.getByTestId("project-remote-edit").click();
      const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
      await form.getByTestId("project-remote-name").fill("docs");
      await form.getByTestId("project-remote-url-input").fill(second);
      await expectCovered(form, "project-remote-coverage");
      await expect.poll(() => f.pendingCalls).toBe(0);
      // The add lands on arrival; its reply is held, then lost.
      const sent = f.hold("add", "abort");
      const before = f.mark();
      await form.getByTestId("project-remote-submit").click();
      await sent.arrived;
      // The add's settings signal refreshes the view shown, and that refresh fails.
      for (let read = 0; read <= failedReads; read += 1)
        f.refuseNext("get", "INTERNAL_SERVER_ERROR", "Synthetic remotes read failure.");
      await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
      await expect
        .poll(() => callsFor(f, "projectRemotes.get", project.id, before).length, {
          timeout: UI_TIMEOUT,
        })
        .toBe(1);
      // The failed refresh shares its batch with project metadata. Finish
      // that response before the lost Add starts a new metadata refresh.
      await expect
        .poll(() => callsFor(f, "projectRemotes.get", project.id, before)[0]?.outcome?.kind)
        .toBe("error");
      sent.release();
      await expect(form.getByTestId("project-remote-unconfirmed")).toHaveText(
        UNCONFIRMED_REMOTE_CHANGE,
        { timeout: UI_TIMEOUT },
      );
      if (failedReads) {
        const failed = form.getByTestId("project-remote-reconcile-failed");
        await expect(failed).toBeVisible({ timeout: UI_TIMEOUT });
        await expect(form.getByTestId("project-remote-submit")).toBeDisabled();
        await expect(page.getByTestId("project-remote-summary-docs")).toHaveCount(0);
        await failed.getByTestId("project-remote-reconcile-failed-retry").click();
      }
      // The read finds the add: the settings shown take it, and the unchanged draft closes.
      await expect(form).toHaveCount(0, { timeout: UI_TIMEOUT });
      await expect(page.getByTestId("project-remote-summary-docs")).toBeVisible({
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => f.pendingCalls).toBe(0);
      expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(2 + failedReads);
      expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
    });
  }

  test("an unconfirmed add stays open when the read finds it removed, over a failed refresh that still showed it", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "removed-again");
    const second = repoUrl(`${project.slug}-docs`);
    f.grant(second, APP);
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await openSettings(page, project.id, "desktop");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    const section = await remotesSection(page);
    await section.getByTestId("project-remote-edit").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await form.getByTestId("project-remote-name").fill("docs");
    await form.getByTestId("project-remote-url-input").fill(second);
    await expectCovered(form, "project-remote-coverage");
    await expect.poll(() => f.pendingCalls).toBe(0);
    const sent = f.hold("add", "abort");
    const before = f.mark();
    await form.getByTestId("project-remote-submit").click();
    await sent.arrived;
    // The add's signal refreshes the view shown, which now has the add.
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect(page.getByTestId("project-remote-summary-docs")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    // Another tab removes it again, and the refresh after that fails.
    f.retire(project.id, "docs");
    f.refuseNext("get", "INTERNAL_SERVER_ERROR", "Synthetic remotes read failure.");
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect
      .poll(() => callsFor(f, "projectRemotes.get", project.id, before).length, {
        timeout: UI_TIMEOUT,
      })
      .toBe(2);
    sent.release();
    // The read finds the add gone: the settings shown take that, and the draft stays.
    await expect(page.getByTestId("project-remote-summary-docs")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    const submit = form.getByTestId("project-remote-submit");
    await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect.poll(() => f.pendingCalls).toBe(0);
    await expect(form.getByTestId("project-remote-unconfirmed")).toHaveText(
      UNCONFIRMED_REMOTE_CHANGE,
    );
    await expect(form.getByTestId("project-remote-name")).toHaveValue("docs");
    await expect(form.getByTestId("project-remote-url-input")).toHaveValue(second);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(3);
    expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
    // Sent again, it carries the version the settings show, and lands.
    const version = f.versionOf(project.id);
    await submit.click();
    await expect(form).toHaveCount(0, { timeout: UI_TIMEOUT });
    expect(inputsOf(f, "projectRemotes.add")).toEqual([
      expect.objectContaining({ name: "docs" }),
      expect.objectContaining({ name: "docs", version }),
    ]);
    await expect(page.getByTestId("project-remote-summary-docs")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
  });

  test("a delayed read after an unconfirmed add waits for the newer read queued behind it and publishes nothing older", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "late-read");
    const second = repoUrl(`${project.slug}-docs`);
    f.grant(second, APP);
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await openSettings(page, project.id, "desktop");
    const section = await remotesSection(page);
    await section.getByTestId("project-remote-edit").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await form.getByTestId("project-remote-name").fill("docs");
    await form.getByTestId("project-remote-url-input").fill(second);
    await expectCovered(form, "project-remote-coverage");
    await expect.poll(() => f.pendingCalls).toBe(0);
    // The add lands but its reply is lost; the read that settles it sees the add, then waits.
    f.failAfterCommit("add", "abort");
    const late = f.hold("get");
    const before = f.mark();
    await form.getByTestId("project-remote-submit").click();
    await late.arrived;
    // Another tab removes the added remote, and this tab reads the remotes again on return.
    f.retire(project.id, "docs");
    const refreshed = f.mark();
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await expect
      .poll(() => f.callsTo("remoteCutover.surfaces", refreshed).length, { timeout: UI_TIMEOUT })
      .toBeGreaterThan(0);
    // The refresh of the same view queues behind the held read: nothing more is sent yet.
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(1);
    late.release();
    // The held answer waits for the queued read; they disagree, so one read sent after both decides.
    await expect
      .poll(() => callsFor(f, "projectRemotes.get", project.id, before).length, {
        timeout: UI_TIMEOUT,
      })
      .toBe(3);
    await expect.poll(() => f.pendingCalls).toBe(0);
    await expect(form.getByTestId("project-remote-submit")).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(form.getByTestId("project-remote-name")).toHaveValue("docs");
    await expect(form.getByTestId("project-remote-url-input")).toHaveValue(second);
    await expect(form.getByTestId("project-remote-unconfirmed")).toHaveText(
      UNCONFIRMED_REMOTE_CHANGE,
    );
    await expect(form.getByTestId("project-remote-reconcile-failed")).toHaveCount(0);
    await expect(page.getByTestId("project-remote-summary-docs")).toHaveCount(0);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(3);
    expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
    expect(f.remotesOf(project.id).find((remote) => remote.name === "docs")?.state).toBe("retired");
  });

  test("a delayed read after an unconfirmed add waits through a cancelled newer read for the one replacing it", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "late-cancelled");
    const second = repoUrl(`${project.slug}-docs`);
    f.grant(second, APP);
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await openSettings(page, project.id, "desktop");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    const section = await remotesSection(page);
    await section.getByTestId("project-remote-edit").click();
    const form = page.getByTestId("settings-subview-content").getByTestId("project-remote-form");
    await form.getByTestId("project-remote-name").fill("docs");
    await form.getByTestId("project-remote-url-input").fill(second);
    await expectCovered(form, "project-remote-coverage");
    await expect.poll(() => f.pendingCalls).toBe(0);
    // The add lands but its reply is lost; the read that settles it sees the add, then waits.
    f.failAfterCommit("add", "abort");
    const late = f.hold("get");
    const queued = f.hold("get");
    const before = f.mark();
    await form.getByTestId("project-remote-submit").click();
    await late.arrived;
    // This tab reads the remotes again on return; that read queues behind the held one.
    const refreshed = f.mark();
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await expect
      .poll(() => f.callsTo("remoteCutover.surfaces", refreshed).length, { timeout: UI_TIMEOUT })
      .toBeGreaterThan(0);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(1);
    late.release();
    await queued.arrived;
    // Another tab removes the added remote; its signal cancels the read now out, and the
    // read replacing it queues behind that request.
    f.retire(project.id, "docs");
    const signalled = f.mark();
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect
      .poll(() => callsFor(f, "project.get", project.id, signalled).length, {
        timeout: UI_TIMEOUT,
      })
      .toBeGreaterThan(0);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(2);
    await expect(form.getByTestId("project-remote-submit")).toBeDisabled();
    // The cancelled read's answer reaches nobody; the replacing read and one read sent after
    // it decide, and the add is not in the settings.
    queued.release();
    await expect
      .poll(() => callsFor(f, "projectRemotes.get", project.id, before).length, {
        timeout: UI_TIMEOUT,
      })
      .toBe(4);
    await expect(form.getByTestId("project-remote-submit")).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(form.getByTestId("project-remote-name")).toHaveValue("docs");
    await expect(form.getByTestId("project-remote-url-input")).toHaveValue(second);
    await expect(form.getByTestId("project-remote-unconfirmed")).toHaveText(
      UNCONFIRMED_REMOTE_CHANGE,
    );
    await expect(form.getByTestId("project-remote-reconcile-failed")).toHaveCount(0);
    await expect(page.getByTestId("project-remote-summary-docs")).toHaveCount(0);
    await expect.poll(() => f.pendingCalls).toBe(0);
    expect(callsFor(f, "projectRemotes.get", project.id, before)).toHaveLength(4);
    expect(f.callsTo("projectRemotes.add")).toHaveLength(1);
  });

  test("a failed removal check: Check again reads the remotes, checks the new version, and Remove sends it once", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "stale-remove");
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    f.seedRemote(project, { name: "upstream", repoUrl: repoUrl(`${project.slug}-web`) });
    await openSettings(page, project.id, "desktop");
    const section = await remotesSection(page);
    await expect(section.getByTestId("project-remote-row-upstream")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect.poll(() => f.pendingCalls).toBe(0);
    const shown = f.versionOf(project.id);
    // Another writer moves the settings without a signal, and the first check fails.
    f.changeBranch(project.id, "origin", "release");
    const current = f.versionOf(project.id);
    f.refuseNext("removalPreflight", "INTERNAL_SERVER_ERROR", "Synthetic removal check failure.");
    const opened = f.mark();
    await section.getByTestId("project-remote-remove-upstream").click();
    const dialog = page.getByTestId("project-remote-remove-dialog");
    const recheck = dialog.getByTestId("project-remote-remove-recheck");
    const submit = dialog.getByTestId("project-remote-remove-submit");
    await expect(recheck).toBeEnabled({ timeout: UI_TIMEOUT });
    await expect(submit).toBeDisabled();
    expect(inputsOf(f, "projectRemotes.removalPreflight", opened)).toEqual([
      expect.objectContaining({ version: shown }),
    ]);

    const again = f.mark();
    await recheck.click();
    await expect(submit).toBeEnabled({ timeout: UI_TIMEOUT });
    const [read, ...moreReads] = callsFor(f, "projectRemotes.get", project.id, again);
    const [check, ...moreChecks] = f.callsTo("projectRemotes.removalPreflight", again);
    if (!read || !check) throw new Error("Check again did not read and check");
    expect(moreReads).toEqual([]);
    expect(moreChecks).toEqual([]);
    expect(read.seq).toBeLessThan(check.seq);
    expect(check.input).toMatchObject({ version: current });

    await submit.click();
    await expect(dialog).toBeHidden({ timeout: UI_TIMEOUT });
    await expect(section.getByTestId("project-remote-url")).toContainText(
      repoUrl(`${project.slug}-api`),
      { timeout: UI_TIMEOUT },
    );
    expect(inputsOf(f, "projectRemotes.remove")).toEqual([
      expect.objectContaining({ projectId: project.id, version: current }),
    ]);
  });

  for (const move of [
    {
      label: "the scalar contract to remotes",
      opened: { ...SURFACES_OFF },
      moved: {
        remotes: true,
        removal: true,
        recovery: true,
        branchEditing: true,
        hooks: false,
        forge: false,
      },
    },
    {
      label: "remotes back to the scalar contract",
      opened: {
        remotes: true,
        removal: true,
        recovery: true,
        branchEditing: true,
        hooks: false,
        forge: false,
      },
      moved: { ...SURFACES_OFF },
    },
  ]) {
    test(`a create held at its last path check sends nothing once a focus read queued behind it shows a move from ${move.label}`, async ({
      page,
    }) => {
      const f = await start(page);
      f.surfaces = { ...move.opened };
      const create = await openNewProject(page, "desktop");
      await create.getByTestId("new-project-slug").fill(uniqueSlug("fence"));
      // Without Git the path check is the only await before the create.
      await create.getByTestId("new-project-connect-repository").click();
      await expect.poll(() => f.pendingCalls).toBe(0);
      // The check's answer is taken when it arrives, then held.
      const held = f.holdSurfaces("arrival");
      const before = f.mark();
      await create.getByTestId("new-project-save").click();
      await held.arrived;
      // The served path moves, and returning to the tab reads it again: the
      // request link queues that read behind the held check.
      f.surfaces = { ...move.moved };
      await page.evaluate(() => {
        document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
      });
      expect(f.callsTo("remoteCutover.surfaces", before)).toHaveLength(1);
      held.release();
      // The held answer waits for the newer read; they disagree, so one read sent after both decides.
      await expect
        .poll(() => f.callsTo("remoteCutover.surfaces", before).length, { timeout: UI_TIMEOUT })
        .toBe(3);
      await expect(create.getByTestId("new-project-path-changed")).toHaveText(PATH_CHANGED, {
        timeout: UI_TIMEOUT,
      });
      await expect.poll(() => f.pendingCalls).toBe(0);
      for (const path of ["project.createForAccount", "projectRemotes.createForAccount"])
        expect(f.callsTo(path, before), path).toEqual([]);
    });
  }

  test("a credential URL typed on the scalar contract is never sent to remotes coverage after the switch", async ({
    page,
  }) => {
    const f = await start(page);
    f.surfaces = { ...SURFACES_OFF };
    const secret = `ghp_${crypto.randomUUID().replaceAll("-", "")}`;
    const credentialUrl = `https://x-access-token:${secret}@github.com/acme-rf/switched`;
    const clean = repoUrl(uniqueSlug("switched"));
    f.grant(clean, APP);
    // The scalar lookup refuses a credential URL server-side, as it always has.
    provokedByCase = [
      /^tRPC 400: .*\/api\/trpc\/project\.repositoryCoverage/,
      /^console: Failed to load resource: the server responded with a status of 400 \(Bad Request\)$/,
      /^tRPC error BAD_REQUEST: [\s\S]*Repository URLs must not contain a username or password[\s\S]*\/api\/trpc\/project\.repositoryCoverage/,
    ];
    const create = await openNewProject(page, "desktop");
    await expect(create.getByTestId("new-project-token")).toBeVisible();
    await create.getByTestId("new-project-repo").fill(credentialUrl);
    // The scalar lookup shows the URL settled on the contract it was typed under.
    await expect
      .poll(() => inputsOf(f, "project.repositoryCoverage"), { timeout: UI_TIMEOUT })
      .toContainEqual(expect.objectContaining({ repoUrl: credentialUrl }));
    f.surfaces = {
      remotes: true,
      removal: true,
      recovery: true,
      branchEditing: true,
      hooks: false,
      forge: false,
    };
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    });
    await expect(create.getByTestId("new-project-path-changed")).toHaveText(PATH_CHANGED, {
      timeout: UI_TIMEOUT,
    });
    await expect(create.getByTestId("new-project-token")).toHaveCount(0);
    await expect(create.getByText(CREDENTIAL_URL)).toBeVisible();
    // A clean URL's coverage read is the barrier: anything debounced before it was already sent.
    await create.getByTestId("new-project-repo").fill(clean);
    await expectCovered(create, "new-project-coverage");
    expect(inputsOf(f, "projectRemotes.coverage")).toEqual([
      expect.objectContaining({ repoUrl: clean }),
    ]);
    expect(
      f.requestsContaining(secret).filter((request) => request.includes("projectRemotes.coverage")),
    ).toEqual([]);
  });

  test("projectChanged refreshes the open settings with exactly one projectRemotes.get", async ({
    page,
  }) => {
    const f = await start(page);
    const project = await realProject(page, "get-signal");
    f.seedRemote(project, { name: "origin", repoUrl: repoUrl(`${project.slug}-api`) });
    await page.goto("/home");
    await expect.poll(() => f.userSocketReady, { timeout: UI_TIMEOUT }).toBe(true);
    await openProjectSettings(page, project.id);
    const section = await remotesSection(page);
    const branch = section.getByTestId("project-remote-branch-input");
    await expect(branch).toHaveValue("main", { timeout: UI_TIMEOUT });
    await expect.poll(() => f.pendingCalls).toBe(0);

    f.changeBranch(project.id, "origin", "release");
    const before = f.mark();
    const signals = f.signals.length;
    await publishUserSignal(page, { kind: "projectChanged", projectId: project.id });
    await expect(branch).toHaveValue("release", { timeout: UI_TIMEOUT });
    await expect.poll(() => f.pendingCalls).toBe(0);
    expect(f.callsTo("projectRemotes.get", before)).toHaveLength(1);
    expect(
      f.signals
        .slice(signals)
        .filter(
          (signal) => signal.type === "projectListChanged" || signal.type === "projectChanged",
        )
        .map((signal) => signal.type),
    ).toEqual(["projectChanged"]);
  });
});
