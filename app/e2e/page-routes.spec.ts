import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import superjson from "superjson";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { GithubAppPublicView } from "@/server/git/github-app/view";
import { openAccountSettings } from "./helpers/sidebar";
import { E2E_INSTANCE_ADMIN_EMAIL, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const STORED_APP: GithubAppPublicView = {
  configured: true,
  createdPublic: true,
  source: "db",
  appId: 42,
  slug: "unc-acme",
  name: "unc-acme",
  ownerLogin: "acme",
  ownerType: "Organization",
  htmlUrl: "https://github.com/apps/unc-acme",
  webhookUrl: "https://unc.test/api/webhooks/github-app",
  permissions: { contents: "write", emails: "read" },
  events: ["push"],
  metadataError: null,
};

async function captureAppState(page: Page, state: string) {
  const directory = path.join(
    process.env.UNC_AGENT_DIR ?? test.info().outputDir,
    "scratch",
    "validation-2184",
  );
  mkdirSync(directory, { recursive: true });
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => document.fonts.ready);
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
    const file = path.join(directory, `${state}-${width}.png`);
    await page.screenshot({ path: file, animations: "disabled", fullPage: true });
    await test.info().attach(`${state}-${width}`, { path: file, contentType: "image/png" });
    if (state === "not-configured" && width === 375) {
      await expect(
        page.getByTestId("github-app-not-configured").locator("p.shead-desc"),
      ).toBeInViewport();
      const section = await page.getByTestId("github-app-not-configured").boundingBox();
      if (!section) throw new Error("GitHub App section is missing");
      const control = await page.getByTestId("github-app-org").boundingBox();
      expect(control?.width).toBeCloseTo(section.width, 0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function mockInstanceApp(
  page: Page,
  options: {
    view: () => GithubAppPublicView;
    fail?: () => boolean;
    delay?: () => Promise<void> | undefined;
    remove?: () => void;
  },
) {
  await page.route("**/api/trpc/**", async (route) => {
    const procedures = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/api/trpc/")[1] ?? "",
    ).split(",");
    const index = procedures.indexOf("instanceAdmin.githubApp.get");
    const removeIndex = procedures.indexOf("instanceAdmin.githubApp.remove");
    if (index === -1 && removeIndex === -1) return route.continue();
    if (removeIndex !== -1) {
      options.remove?.();
      await route.fulfill({ json: [{ result: { data: superjson.serialize({ removed: true }) } }] });
      return;
    }
    await options.delay?.();
    // The context's fetch socket is not kept for reuse.
    const response = await route.fetch({
      headers: { ...route.request().headers(), connection: "close" },
    });
    const body = (await response.json()) as (
      | { result: { data: ReturnType<typeof superjson.serialize> } }
      | { error: ReturnType<typeof superjson.serialize> }
    )[];
    body[index] = options.fail?.()
      ? {
          error: superjson.serialize({
            message: "App lookup failed",
            code: -32603,
            data: {
              code: "INTERNAL_SERVER_ERROR",
              httpStatus: 500,
              path: "instanceAdmin.githubApp.get",
            },
          }),
        }
      : { result: { data: superjson.serialize(options.view()) } };
    await route.fulfill({ response, json: body });
  });
}

test("gated fixture-only task-state gallery renders frozen presentation primitives", async ({
  page,
}) => {
  await page.goto("/fixtures/task-state");
  await expect(page).toHaveURL(/\/fixtures\/task-state$/);
  await expect(
    page.getByRole("heading", { name: "Composite task states", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Standard width", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Constrained width", exact: true })).toBeVisible();

  const question = page.locator("article#user_question");
  await expect(
    question.getByRole("img", { name: "Task phase: execute", exact: true }),
  ).toBeVisible();
  await expect(
    question.getByText("execute · Question for you · Working", { exact: true }),
  ).toBeVisible();
});

test("gated fixture-only popups over a drawer take pointer and keyboard input", async ({
  page,
}) => {
  await page.goto("/fixtures/drawer-popups");
  await expect(page).toHaveURL(/\/fixtures\/drawer-popups$/);
  await page.getByRole("button", { name: "Open drawer", exact: true }).click();
  const drawer = page.locator('[data-slot="drawer-content"]');
  await expect(drawer.getByRole("heading", { name: "Drawer popups" })).toBeVisible();

  for (const name of ["Alert dialog", "Popover", "Kept popover", "Sheet", "Raw dialog"]) {
    const trigger = drawer.getByRole("button", { name, exact: true });
    await trigger.click();
    const field = page.getByRole("textbox", { name: `${name} field`, exact: true });
    await expect(field).toBeVisible();
    // A real press, then real keys: the drawer's trap must neither block the
    // pointer nor pull focus back into itself.
    await field.click();
    await expect(field).toBeFocused();
    await page.keyboard.type("typed");
    await expect(field).toHaveValue("typed");
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: `${name} next`, exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(field).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(drawer).toBeVisible();
  }

  // The trap is back once every popup is closed, the kept-mounted one too:
  // Tab wraps from the drawer's last control to its first, and back.
  const first = drawer.getByRole("button", { name: "Expand drawer", exact: true });
  const end = drawer.getByRole("button", { name: "Drawer end", exact: true });
  await end.focus();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(end).toBeFocused();
});

test("page route contract: home, project, and task pages navigate", async ({ page, request }) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const suffix = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-routes-${suffix}@example.com`,
    password: "password12345",
    handle: `pwroutes-${suffix}`,
    organizationHandle: `routes-e2e-${suffix}`,
  });
  await loginViaApi(page, { email: seed.email, password: seed.password });
  const cookieHeader = (await page.context().cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  const client = createTrpcClient(baseURL, cookieHeader);
  const projectSlug = `route-project-${suffix}`;
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: seed.organizationId,
    slug: projectSlug,
  });
  if (!project) throw new Error("failed to create route-contract project");
  const coordinator = await client.role.create.mutate({
    projectId: project.id,
    name: "route-coordinator",
    description: "Route contract fixture",
    systemPrompt: "Coordinate the route fixture",
    agent: { type: "claude", model: "claude" },
  });
  if (!coordinator) throw new Error("failed to create route-contract role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "route-workflow",
    coordinatorRoleId: coordinator.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("failed to create route-contract workflow");
  const taskRow = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `route-task-${suffix}`,
    title: "Page route contract task",
    content: "Browser route inventory fixture.",
    deliverable: "answer",
    requirePlanApproval: false,
  });

  await page.goto("/home");
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByText("Select a project from the sidebar")).toBeVisible();

  await page.goto(`/${seed.organizationHandle}/${projectSlug}`);
  await expect(page).toHaveURL(new RegExp(`/${seed.organizationHandle}/${projectSlug}$`));
  // A new project's onboarding Manager tasks hold "Getting started" back while open.
  await expect(page.getByTestId("project-manager-tasks")).toContainText(
    "Propose initial roles and workflows for this project",
  );
  await expect(page.getByRole("heading", { name: "Getting started" })).toHaveCount(0);
  await expect(page.getByTestId("project-manager-send")).toBeVisible();

  await page.goto(`/${seed.organizationHandle}/${projectSlug}/${String(taskRow.number)}`);
  await expect(page).toHaveURL(
    new RegExp(`/${seed.organizationHandle}/${projectSlug}/${String(taskRow.number)}$`),
  );
  await expect(page.getByTestId("task-setup-title")).toHaveValue("Page route contract task");
});

test("the custom server answers Next's image optimizer route with a bare 404", async ({
  request,
}) => {
  // Next would answer 400 for a remote URL outside its allowlist, after it has
  // already tried to create its on-disk image cache.
  const response = await request.get(
    "/_next/image?url=http%3A%2F%2Fexample.invalid%2Fx.png&w=256&q=75",
  );
  expect(response.status()).toBe(404);
  expect(await response.text()).toBe("");
});

async function loginAsInstanceAdmin(page: Page, request: APIRequestContext) {
  const password = "password12345";
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  // A reused local server keeps the fixed admin from an earlier run.
  await seedAuthUserAndOrg(request, {
    email: E2E_INSTANCE_ADMIN_EMAIL,
    password,
    handle: `pwadmin-${suffix}`,
    organizationHandle: `admin-e2e-${suffix}`,
  }).catch(() => null);
  await loginViaApi(page, { email: E2E_INSTANCE_ADMIN_EMAIL, password });
}

test("instance admin sees read-only telemetry under unc cloud", async ({ page, request }) => {
  await loginAsInstanceAdmin(page, request);
  await page.goto("/home");
  await openAccountSettings(page, "instance-unc-cloud");
  await expect(page.getByTestId("settings-modal-tab-instance-unc-cloud")).toHaveText("unc cloud");
  await expect(page.getByTestId("settings-instance-unc-cloud")).toBeVisible();
  const telemetry = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Telemetry", exact: true }) })
    .last();
  await expect(telemetry).toContainText("Anonymous telemetry");
  await expect(telemetry).toContainText("Last sent:");
  await expect(telemetry.getByRole("switch")).toHaveCount(0);
});

test("instance admin manages the GitHub App inside Profile settings", async ({ page, request }) => {
  await loginAsInstanceAdmin(page, request);
  await page.goto("/home");
  await openAccountSettings(page, "instance-github-app");
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("dialog", { name: "Profile settings", exact: true })).toBeVisible();
  await expect(page.getByTestId("settings-modal-tab-instance-github-app")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("instance-github-app-settings")).toBeVisible();
  if (process.env.GITHUB_APP_ID) {
    await expect(page.getByTestId("github-app-configured")).toBeVisible();
    await expect(page.getByTestId("github-app-env-override")).toHaveText("Env override active");
    await expect(page.getByTestId("github-app-create")).toHaveCount(0);
    await expect(page.getByTestId("github-app-remove")).toHaveCount(0);
    await expect(page.getByTestId("github-app-not-configured")).toHaveCount(0);
  } else {
    await expect(page.getByTestId("github-app-not-configured")).toBeVisible();
  }
});

test("manifest returns show a single toast and clean the URL", async ({ page, request }) => {
  test.setTimeout(60_000);
  await loginAsInstanceAdmin(page, request);
  await mockInstanceApp(page, { view: () => STORED_APP });
  await page.goto("/home?settings=instance-github-app&created=1&keep=1");
  await expect(page).toHaveURL(/\/home\?keep=1$/);
  await expect(page.getByTestId("settings-modal-tab-instance-github-app")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const success = page
    .locator('[data-sonner-toast][data-type="success"]')
    .filter({ hasText: "GitHub App created and stored." });
  await expect(success).toBeVisible();
  await expect(success).toHaveCount(1);
  await expect(page.getByTestId("github-app-configured")).toBeVisible();
  await captureAppState(page, "success-toast");
  await expect(success).toHaveCount(0, { timeout: 10_000 });
  await page.getByTestId("settings-modal-tab-profile").click();
  await page.getByTestId("settings-modal-tab-instance-github-app").click();
  await expect(success).toHaveCount(0);
  await expect(page.getByTestId("instance-github-app-settings")).not.toContainText(
    "GitHub App created and stored.",
  );
  await page.keyboard.press("Escape");
  await openAccountSettings(page, "instance-github-app");
  await expect(success).toHaveCount(0);

  const failures = {
    invalid_state:
      "The GitHub round trip expired or started in another session. Start again from GitHub App settings.",
    forbidden: "Only an instance admin can create the GitHub App.",
    env_override: "The GitHub App comes from environment variables; nothing was stored.",
    already_configured: "A GitHub App is already configured. Remove it before creating another.",
    github_exchange_failed:
      "GitHub did not hand over the App credentials. The App may exist on GitHub; delete it there and try again.",
    untrusted_provider_payload: "Creating the GitHub App failed.",
    toString: "Creating the GitHub App failed.",
  };
  for (const [error, message] of Object.entries(failures)) {
    await page.goto(`/home?settings=instance-github-app&error=${error}`);
    await expect(page).toHaveURL(/\/home$/);
    const notice = page
      .locator('[data-sonner-toast][data-type="error"]')
      .filter({ hasText: message });
    await expect(notice).toBeVisible();
    await expect(notice).toHaveCount(1);
    await expect(page.getByTestId("instance-github-app-settings")).not.toContainText(message);
    if (error === "invalid_state") await captureAppState(page, "error-toast");
  }
  await page.reload();
  await expect(page.getByRole("dialog", { name: "Profile settings", exact: true })).toHaveCount(0);
  await page.goto("/api/admin/github-app/manifest/callback?code=untrusted&state=invalid");
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.locator('[data-sonner-toast][data-type="error"]')).toContainText(
    "The GitHub round trip expired",
  );
});

test("GitHub App tab supports loading, failure, owner selection and stored App removal", async ({
  page,
  request,
}) => {
  await loginAsInstanceAdmin(page, request);
  let view: GithubAppPublicView = {
    configured: false,
    webhookUrl: "https://unc.test/api/webhooks/github-app",
  };
  let release: (() => void) | undefined;
  let delay: Promise<void> | undefined = new Promise<void>((resolve) => {
    release = resolve;
  });
  test.setTimeout(90_000);
  await mockInstanceApp(page, {
    view: () => view,
    delay: () => delay,
    remove: () => {
      view = { configured: false, webhookUrl: view.webhookUrl };
    },
  });
  await page.goto("/home");
  await openAccountSettings(page, "instance-github-app");
  await expect(page.getByTestId("instance-github-app-settings")).toBeVisible();
  await expect(page.getByTestId("instance-github-app-settings").getByRole("status")).toContainText(
    "Loading",
  );
  await expect(page.getByTestId("github-app-not-configured")).toHaveCount(0);
  await expect(page.getByTestId("instance-github-app-settings").locator("h3.shead")).toHaveCount(0);
  await captureAppState(page, "loading");
  release?.();
  delay = undefined;
  await expect(page.getByTestId("github-app-not-configured")).toBeVisible();
  await expect(page.getByTestId("github-app-create")).toBeDisabled();
  await expect(page.getByTestId("instance-github-app-settings").locator("h3.shead")).toHaveCount(1);
  await captureAppState(page, "not-configured");
  await page.getByTestId("github-app-org").fill("acme");
  await expect(page.getByTestId("github-app-create")).toBeEnabled();
  await page
    .getByTestId("github-app-owner")
    .getByRole("button", { name: "My GitHub account", exact: true })
    .click();
  await expect(page.getByTestId("github-app-org")).toHaveCount(0);
  await expect(page.getByTestId("github-app-create")).toBeEnabled();
  await captureAppState(page, "personal-owner");

  view = STORED_APP;
  await page.reload();
  await openAccountSettings(page, "instance-github-app");
  await expect(page.getByTestId("github-app-id")).toHaveText("42");
  await expect(page.getByTestId("instance-github-app-settings").locator("h3.shead")).toHaveCount(1);
  await expect(
    page.getByTestId("github-app-permissions").getByText("Email addresses · read", { exact: true }),
  ).toHaveCount(1);
  await captureAppState(page, "configured");
  view = { ...STORED_APP, permissions: { email_addresses: "read" } };
  await page.reload();
  await openAccountSettings(page, "instance-github-app");
  await expect(page.getByTestId("github-app-permissions")).toHaveText("Email addresses · read");
  view = STORED_APP;
  await page.goto("/home?settings=instance-github-app&created=1");
  const createdToast = page.locator('[data-sonner-toast][data-type="success"]');
  await expect(createdToast).toBeVisible();
  await expect(createdToast).toHaveCount(0, { timeout: 10_000 });
  await page.getByTestId("github-app-remove").click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await captureAppState(page, "remove-confirmation");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByTestId("github-app-configured")).toBeVisible();
  await page.getByTestId("github-app-remove").click();
  await page.getByTestId("github-app-remove-confirm").click();
  await expect(page.getByTestId("github-app-not-configured")).toBeVisible();
  await expect(page.getByTestId("instance-github-app-settings")).not.toContainText(
    "GitHub App created and stored.",
  );

  await page.getByTestId("settings-modal-tab-profile").click();
  await page.getByTestId("settings-modal-tab-instance-github-app").click();
  await expect(createdToast).toHaveCount(0);
  await expect(page.getByTestId("github-app-not-configured")).toBeVisible();
  await page.goto("/home?settings=instance-github-app&error=invalid_state");
  const expiredToast = page.locator('[data-sonner-toast][data-type="error"]');
  await expect(expiredToast).toBeVisible();
  await expect(expiredToast).toHaveCount(0, { timeout: 10_000 });
  await page.getByTestId("github-app-org").fill("acme");
  await expect(page.getByTestId("github-app-create")).toBeEnabled();
  await page.getByTestId("settings-modal-tab-profile").click();
  await page.getByTestId("settings-modal-tab-instance-github-app").click();
  await expect(expiredToast).toHaveCount(0);
  await expect(page.getByTestId("instance-github-app-settings")).not.toContainText(
    "The GitHub round trip expired",
  );

  view = { ...STORED_APP, source: "env" };
  await page.reload();
  await openAccountSettings(page, "instance-github-app");
  await expect(page.getByTestId("github-app-env-override")).toBeVisible();
  await expect(page.getByTestId("github-app-remove")).toHaveCount(0);
  await expect(page.getByTestId("instance-github-app-settings").locator("h3.shead")).toHaveCount(1);
  await captureAppState(page, "env-override");

  view = { ...STORED_APP, source: "env", metadataError: "GitHub App lookup failed" };
  await page.reload();
  await openAccountSettings(page, "instance-github-app");
  await expect(
    page.getByRole("alert").filter({ hasText: "GitHub App lookup failed" }),
  ).toBeVisible();
  await captureAppState(page, "env-metadata-error");
});

test("GitHub App lookup failure renders without a page heading", async ({ page, request }) => {
  await loginAsInstanceAdmin(page, request);
  await mockInstanceApp(page, { view: () => STORED_APP, fail: () => true });
  await page.goto("/home?settings=instance-github-app");
  await expect(page.getByRole("alert").filter({ hasText: "App lookup failed" })).toBeVisible();
  await expect(page.getByTestId("instance-github-app-settings").locator("h3.shead")).toHaveCount(0);
  await captureAppState(page, "query-error");
});

test("GitHub App settings use the mobile section picker", async ({ page, request }) => {
  await loginAsInstanceAdmin(page, request);
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto("/home?settings=instance-github-app&created=1");
  await expect(page).toHaveURL(/\/home$/);
  const toast = page.locator('[data-sonner-toast][data-type="success"]');
  await expect(toast).toBeVisible();
  // At this width the toast covers the picker's options, and a pointer resting
  // on it pauses its dismissal, so a click aimed through it never lands.
  await expect(toast).toHaveCount(0);
  const section = page.getByRole("combobox", { name: "Settings section" });
  await expect(section).toContainText("GitHub App");
  await section.click();
  await page.getByRole("option", { name: "Profile", exact: true }).click();
  await section.click();
  await page.getByRole("option", { name: "Instance: GitHub App", exact: true }).click();
  await expect(page.getByTestId("instance-github-app-settings")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByTestId("settings-modal-close").click();
  await expect(page.getByRole("dialog", { name: "Profile settings", exact: true })).toHaveCount(0);
});

test("cold GitHub App entry waits for admin status and focuses its tab", async ({
  page,
  request,
}) => {
  await loginAsInstanceAdmin(page, request);
  let release: (() => void) | undefined;
  const statusReady = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/trpc/**", async (route) => {
    const procedures = decodeURIComponent(
      new URL(route.request().url()).pathname.split("/api/trpc/")[1] ?? "",
    ).split(",");
    if (!procedures.includes("instanceAdmin.status")) return route.continue();
    const response = await route.fetch();
    await statusReady;
    await route.fulfill({ response });
  });
  await page.goto("/home?settings=instance-github-app");
  await expect(page.getByTestId("instance-admin-loading")).toBeVisible();
  await expect(page.getByTestId("settings-modal-tab-profile")).toHaveCount(0);
  await expect(page.getByTestId("settings-modal-tab-instance-github-app")).toHaveCount(0);
  await captureAppState(page, "admin-status-loading");
  release?.();
  const tab = page.getByTestId("settings-modal-tab-instance-github-app");
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(tab).toBeFocused();
  await expect(tab.locator("svg")).toHaveAttribute("fill", "currentColor");
  await expect(page).toHaveURL(/\/home$/);
});

test("non-admins have no instance GitHub App tab", async ({ page, request }) => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-nonadmin-${suffix}@example.com`,
    password: "password12345",
    handle: `pwnonadmin-${suffix}`,
    organizationHandle: `nonadmin-${suffix}`,
  });
  await loginViaApi(page, seed);
  await page.goto("/home?settings=instance-github-app&created=1");
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByTestId("settings-modal-tab-profile")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("settings-modal-tab-instance-github-app")).toHaveCount(0);
  await expect(page.getByTestId("instance-github-app-settings")).toHaveCount(0);
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const client = createTrpcClient(
    baseURL,
    (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
  );
  await expect(client.instanceAdmin.githubApp.get.query()).rejects.toMatchObject({
    data: { code: "FORBIDDEN" },
  });
});
