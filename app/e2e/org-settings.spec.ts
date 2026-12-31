import { test, expect } from "@playwright/test";
import { cssColorAlpha } from "@/lib/popup-cover";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { openAccountSettings } from "./helpers/sidebar";
import { expectStablePopupHover } from "./helpers/popup-hover";
import { expectCutSaveLifecycle } from "./helpers/popup-save";
import { expectAlignedPopup } from "./helpers/popup-geometry";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { scriptForgeIdentity } from "./helpers/fake-forge-oauth";
import { createTrpcClient } from "./helpers/trpc-client";
import {
  FAKE_GITLAB_BOT_LOGIN,
  FAKE_GITLAB_BOT_LONG_GROUP,
  startFakeGitLabProvider,
  type FakeGitLabProvider,
} from "./helpers/fake-gitlab";
import {
  FAKE_GITLAB_RUNTIME_CAPABILITIES,
  fakeGitLabRuntimeResults,
} from "./helpers/fake-gitlab-runtime";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import type { Page, APIRequestContext, Browser } from "@playwright/test";

import { forgeClient, seedForgeUser } from "./helpers/forge-oauth";
import {
  cloudIdentity,
  cloudRequests,
  linkCloudAccount,
  scriptCloudIdentity,
  setCloudBilling,
  waitForCloudCapabilities,
} from "./helpers/unc-cloud-oauth";
import { unroute } from "./helpers/routes";

const UI_TIMEOUT = 20_000;

/**
 * The installation id unique index spans all accounts, so every seed takes a
 * random id and repeated runs against one database do not collide.
 */
function randomInstallationId(): number {
  const [value = 0] = crypto.getRandomValues(new Uint32Array(1));
  return value + 1;
}

test("invitation role keeps native hover and keyboard highlights in its cut popup", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const unique = crypto.randomUUID().slice(0, 12);
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-invite-${unique}@example.com`,
    password: "password12345",
    handle: `pwinvite-${unique}`,
    organizationHandle: `invite-org-${unique}`,
  });
  await loginViaApi(page, seed);
  await page.goto("/home");
  await suppressToastPointerEvents(page);
  await openAccountSettings(page, "organizations");
  await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
  await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible();
  await page.getByTestId("settings-modal-tab-members").click();
  await page.getByTestId("invitation-create-open").click();
  await expectStablePopupHover(
    page.getByTestId("invite-role"),
    '[data-slot="select-content"][data-open]',
  );
  await expectCutSaveLifecycle(
    page.getByTestId("invite-role"),
    '[data-slot="select-content"][data-open]',
    "border",
  );
});

test.describe("Org settings — Runtimes", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-org-rt-${unique}@example.com`,
      password: "password12345",
      handle: `pworgrt-${unique}`,
      organizationHandle: `org-rt-e2e-org-${unique}`,
    });
  });

  test("create a Shared runtime, edit its settings and toolchains, then remove it", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const client = createTrpcClient(
      test.info().project.use.baseURL ?? "",
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    await client.user.updateUiPrefs.mutate({ theme: "bw", darkMode: "dark" });
    await page.goto("/home");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    await suppressToastPointerEvents(page);
    // A projectless org isn't in the sidebar, so enter its settings modal via
    // Account → Organizations. Gate on the org-only Projects tab to confirm the
    // account→org modal swap before clicking Runtimes (the account modal also
    // has a Runtimes tab).
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await page.getByTestId("settings-modal-tab-runtimes").click();
    await expect(page.getByTestId("org-add-runtime")).toBeVisible({ timeout: UI_TIMEOUT });

    // ── Create via the add-button dialog ──
    await page.getByTestId("org-add-runtime").click();
    const dialog = page.getByTestId("org-runtime-dialog");
    await expect(dialog).toBeVisible({ timeout: UI_TIMEOUT });
    await dialog.getByTestId("settings-runtime-name").fill("Org-Runtime-E2E");
    await expect(
      dialog.getByTestId("settings-runtime-dedicated-to").locator('[data-slot="select-value"]'),
    ).toHaveText("Shared");
    await dialog.getByTestId("settings-runtime-submit").click();

    // Two-phase create: capture the new runtime id from the reveal panel (the
    // org row/delete testids are id-suffixed) before dismissing the dialog.
    await expect(page.getByText("Runtime created")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(dialog.getByTestId("settings-runtime-api-key")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    const runtimeId = await dialog.getByTestId("settings-runtime-id").inputValue();
    expect(runtimeId).toBeTruthy();
    const methods = dialog.getByTestId("settings-runtime-connect-method");
    await expect(methods.getByRole("button")).toHaveText(["Docker Compose", "Install"]);
    await expect(methods.getByRole("button", { name: "Docker Compose" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(
      dialog.getByText("docker compose --profile runtime up -d", { exact: true }),
    ).toBeVisible();
    await methods.getByRole("button", { name: "Install" }).click();
    await expect(
      dialog.locator("pre").filter({ hasText: "cargo install --path runtime" }),
    ).toBeVisible();
    await expect(dialog.locator("pre").filter({ hasText: "runtime connect" })).toBeVisible();
    await dialog.getByTestId("settings-runtime-done").click();
    await expect(dialog).toBeHidden({ timeout: UI_TIMEOUT });

    // ── Row appears in the org runtimes table ──
    await expect(page.getByTestId("org-runtimes-table")).toBeVisible({ timeout: UI_TIMEOUT });
    const row = page.getByTestId(`org-runtime-row-${runtimeId}`);
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row).toContainText("Org-Runtime-E2E");
    await expect(row.getByTestId(`org-runtime-assignee-${runtimeId}`)).toHaveText("Shared");

    // ── The row opens the runtime's view (a subview, so page scope) ──
    await row.getByTestId("runtime-row-name").click();
    await expect(page.getByTestId("runtime-view")).toBeVisible({ timeout: UI_TIMEOUT });
    const detail = page.getByTestId("runtime-view");
    const cli = page.getByTestId("runtime-connect-hint");
    await cli.click();
    const cliPopup = page.locator('[data-slot="popover-content"][data-open]');
    await expectAlignedPopup(cli, cliPopup, "end", true);
    await page.keyboard.press("Escape");
    await expect(cliPopup).toHaveCount(0);
    await expect(detail.getByRole("heading", { level: 4 })).toHaveText([
      "Settings",
      "Toolchains",
      "Environment",
    ]);
    await expect(detail.getByTestId("runtime-settings-dedicated-to")).toHaveText("Shared");
    const name = detail.getByTestId("runtime-settings-name");
    await expect(name).toHaveValue("Org-Runtime-E2E");
    await name.fill("Org-Runtime-Renamed");
    await name.press("Enter");
    await expect(name.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(name.locator("..").getByRole("button", { name: "Save" })).toBeHidden();
    const maxAgents = detail.getByTestId("runtime-settings-max-agents");
    const idleTimeout = detail.getByTestId("runtime-settings-idle-timeout");
    await expect(idleTimeout).toHaveValue("2");
    await maxAgents.fill("7");
    const maxCheck = maxAgents.locator("..").getByRole("button", { name: "Save" });
    await expect(maxCheck).toBeEnabled();
    await maxCheck.click();
    await expect(maxAgents.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(maxCheck).toBeHidden();
    await idleTimeout.fill("2.5");
    await idleTimeout.press("Enter");
    await expect(idleTimeout.locator("..")).toHaveAttribute("data-async", "saved");
    await expect(idleTimeout.locator("..").getByRole("button", { name: "Save" })).toBeHidden();
    await expect(detail.getByTestId("runtime-settings-save")).toHaveCount(0);

    // Toolchain subviews must preserve the saved settings.
    const addToolchain = detail.getByTestId("runtime-toolchain-add");
    const toolchainForm = page.getByTestId("runtime-toolchain-form");
    await addToolchain.click();
    await expect(toolchainForm).toBeVisible();
    await expect(detail).toBeHidden();
    await toolchainForm.getByRole("button", { name: "Cancel" }).click();
    await expect(detail).toBeVisible();
    await expect(name).toHaveValue("Org-Runtime-Renamed");
    await expect(maxAgents).toHaveValue("7");
    await expect(idleTimeout).toHaveValue("2.5");

    await addToolchain.click();
    const tool = toolchainForm.getByTestId("runtime-toolchain-tool");
    await page.mouse.move(1, 1);
    // The standalone boxed Combobox keeps its intentional dark tint; only
    // inline/chrome AgentPicker controls are transparent.
    const resting = await tool.evaluate(async (el) => {
      await Promise.allSettled(el.getAnimations().map((a) => a.finished));
      return getComputedStyle(el).backgroundColor;
    });
    expect(cssColorAlpha(resting)).toBeGreaterThan(0);
    expect(cssColorAlpha(resting)).toBeLessThan(1);
    await tool.click();
    const toolPopup = page.locator('[data-slot="combobox-content"][data-open]');
    await expectAlignedPopup(tool, toolPopup, "start");
    const toolPaint = toolPopup.locator("..").locator('[data-slot="popup-cover-paint"]');
    await expect(toolPaint).toHaveAttribute("data-ready", "");
    const ground = await toolPaint.evaluate((el) => {
      const style = getComputedStyle(el);
      const surface = el.querySelector('[data-slot="popup-cover-surface"]');
      if (!surface) throw new Error("Missing standalone field surface");
      const s = getComputedStyle(surface);
      return {
        rest: style.getPropertyValue("--cover-rest").trim(),
        color: s.backgroundColor,
        image: s.backgroundImage,
        page: el.getAttribute("data-surface"),
      };
    });
    expect(ground.rest).toBe(resting);
    expect(cssColorAlpha(ground.color)).toBe(1);
    expect(ground.image).toContain("linear-gradient(");
    expect(ground.page).toBeNull();
    await page.getByRole("combobox", { name: "Search mise registry" }).fill("jq");
    await page.getByRole("option", { name: /jq Command-line JSON processor/i }).click();
    await toolchainForm.getByTestId("runtime-toolchain-version").fill("1.7.1");
    await toolchainForm.getByTestId("runtime-toolchain-save").click();
    await expect(detail.getByTestId("runtime-toolchain-row-jq@1.7.1")).toBeVisible();
    await expect(name).toHaveValue("Org-Runtime-Renamed");
    await expect(maxAgents).toHaveValue("7");
    await expect(idleTimeout).toHaveValue("2.5");

    await expect(name).toHaveValue("Org-Runtime-Renamed");
    await expect(maxAgents).toHaveValue("7");
    await expect(idleTimeout).toHaveValue("2.5");
    await expect(page.getByTestId("settings-subview-title")).toHaveText("Org-Runtime-Renamed");
    await page.getByTestId("settings-modal-back").click();
    await expect(row).toContainText("Org-Runtime-Renamed");
    await row.getByTestId("runtime-row-name").click();
    await expect(detail).toBeVisible({ timeout: UI_TIMEOUT });

    // ── Delete via the AlertDialog confirm ──
    await page.getByTestId(`org-runtime-delete-${runtimeId}`).click();
    // The confirm nests in the Settings dialog: an outside press closes only it.
    const confirmDelete = page.getByTestId("org-runtime-delete-confirm");
    await expect(confirmDelete).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(page.getByRole("alertdialog")).toHaveCount(0);
    await expect(row).toBeVisible();
    await page.getByTestId(`org-runtime-delete-${runtimeId}`).click();
    await confirmDelete.click();
    await expect(page.getByText("Runtime removed")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row).toHaveCount(0, { timeout: UI_TIMEOUT });
  });
});

test.describe("Org settings — unc cloud runtimes", () => {
  test.use({ ignoreHTTPSErrors: true });
  test.describe.configure({ timeout: 120_000 });

  async function openCloudRuntimes(page: Page, organizationHandle: string) {
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: organizationHandle }).click();
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible();
    await page.getByTestId("settings-modal-tab-runtimes").click();
    await expect(page.getByText(/Use a Shared runtime for any member/)).toBeVisible();
  }

  async function joinCloudRuntimeOrg(
    browser: Browser,
    page: Page,
    request: APIRequestContext,
    role: "member" | "admin",
  ) {
    const actor = await seedForgeUser(request, `cloud-local-${role}`);
    const owner = await seedForgeUser(request, "cloud-local-owner");
    const ownerContext = await browser.newContext();
    let token: string;
    try {
      const ownerPage = await ownerContext.newPage();
      await loginViaApi(ownerPage, owner);
      await ownerPage.goto("/home");
      await (
        await forgeClient(ownerPage)
      ).invitation.create.mutate({
        accountId: owner.organizationId,
        identifier: actor.email,
        role,
      });
      token = await readInvitationToken(actor.email);
    } finally {
      await ownerContext.close();
    }
    await loginViaApi(page, actor);
    await page.goto("/home");
    const client = await forgeClient(page);
    await client.invitation.accept.mutate({ token });
    await page.reload();
    return { owner, client };
  }

  test("a local member can link unc cloud but cannot add a cloud runtime", async ({
    browser,
    page,
    request,
  }) => {
    const { owner, client } = await joinCloudRuntimeOrg(browser, page, request, "member");
    await waitForCloudCapabilities(page);
    await linkCloudAccount(page, cloudIdentity("cloud-member-org", "member"));
    await expect(page.getByTestId("linked-account-unlink-unc_cloud")).toBeEnabled();
    await suppressToastPointerEvents(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await openCloudRuntimes(page, owner.organizationHandle);
    expect(await client.uncCloud.status.query({ accountId: owner.organizationId })).toMatchObject({
      account: { state: "enabled" },
      runtimes: { state: "hidden" },
      link: { orgSlug: "cloud-member-org" },
    });
    await expect(page.getByTestId("org-add-cloud-runtime")).toHaveCount(0);
    await expect(page.getByTestId("org-add-runtime")).toHaveCount(0);
  });

  test("a local admin consents to unc cloud runtimes and sees the billing stub", async ({
    browser,
    page,
    request,
  }) => {
    const { owner, client } = await joinCloudRuntimeOrg(browser, page, request, "admin");
    await waitForCloudCapabilities(page);
    const identity = cloudIdentity("cloud-billing-org", "admin");
    await scriptCloudIdentity(page, identity);
    await setCloudBilling(page.request, identity.consentOrgId, false);
    await openCloudRuntimes(page, owner.organizationHandle);

    await page.getByTestId("org-add-cloud-runtime").click();
    await expect(page.getByText("unc cloud linked", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("dialog", { name: `${owner.organizationHandle} settings`, exact: true }),
    ).toBeVisible();
    expect(
      (await client.uncCloud.status.query({ accountId: owner.organizationId })).link?.scopes,
    ).toContain("unc.runtimes");
    await suppressToastPointerEvents(page);
    await page.getByTestId("org-add-cloud-runtime").click();

    const stub = page.getByTestId("org-cloud-runtime-stub");
    await expect(stub.getByTestId("org-cloud-runtime-org")).toHaveText("cloud-billing-org");
    await expect(stub.getByTestId("org-cloud-runtime-billing")).toHaveText(
      "Add balance on unc cloud",
    );
    await expect(stub.getByTestId("org-cloud-runtime-size")).toBeDisabled();
    await expect(stub.getByTestId("org-cloud-runtime-create")).toBeDisabled();
  });

  for (const otherSubject of [false, true]) {
    test(`unc cloud runtimes refuses the upgrade for ${otherSubject ? "a different subject" : "an insufficient cloud org role"}`, async ({
      page,
      request,
    }) => {
      const owner = await seedForgeUser(request, otherSubject ? "cloud-switch" : "cloud-role");
      await loginViaApi(page, owner);
      await page.goto("/home");
      await waitForCloudCapabilities(page);
      const original = cloudIdentity("cloud-original-org", "member");
      await linkCloudAccount(page, original);
      await suppressToastPointerEvents(page);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await openCloudRuntimes(page, owner.organizationHandle);
      if (otherSubject) await scriptCloudIdentity(page, cloudIdentity("cloud-other-org"));
      const client = await forgeClient(page);
      const before = (await client.uncCloud.status.query()).link;
      expect(before).toMatchObject({ orgSlug: "cloud-original-org", reauthRequired: false });
      expect(before?.scopes).not.toContain("unc.runtimes");
      const requests = await cloudRequests(page.request);

      await page.getByTestId("org-add-cloud-runtime").click();
      await expect(
        page.getByText(
          otherSubject
            ? "Unlink first to switch unc cloud account"
            : "You need admin or owner in your unc cloud org",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.getByTestId("org-add-cloud-runtime")).toBeEnabled();
      expect((await client.uncCloud.status.query()).link).toEqual(before);
      const endpoints = (await cloudRequests(page.request))
        .slice(requests.length)
        .map((entry) => entry.endpoint);
      if (otherSubject) expect(endpoints).toContain("token");
      else expect(endpoints).not.toContain("token");
      expect(endpoints).not.toContain("ack");
    });
  }
});

test.describe("Org settings GitLab instance", () => {
  test("add, inspect and remove a self-hosted instance", async ({ page, request }) => {
    test.setTimeout(90_000);
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-gitlab-org-${unique}@example.com`,
      password: "password12345",
      handle: `glorg-${unique}`,
      organizationHandle: `gl-org-${unique}`,
    });
    await loginViaApi(page, seed);
    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await expect(page.getByTestId("settings-modal-tab-projects")).toBeVisible();
    await page.getByTestId("settings-modal-tab-integrations").click();
    await expect(page.getByTestId("settings-account-integrations")).toContainText(
      "Operator-managed",
    );
    await page.getByTestId("settings-add-integration").click();
    await page.getByTestId("settings-add-gitlab-instance").click();
    const form = page.getByTestId("settings-gitlab-instance-form");
    const redirect = page.getByTestId("gitlab-instance-redirect-uri");
    await expect(redirect).toHaveValue(/\/api\/auth\/callback\/gitlab:/);
    await expect(redirect).toHaveAttribute("readonly", "");
    const redirectUri = await redirect.inputValue();
    expect(new URL(redirectUri).origin).toBe(new URL(test.info().project.use.baseURL ?? "").origin);
    expect(new URL(redirectUri).pathname).toMatch(/\/api\/auth\/callback\/gitlab:[\da-f-]{36}$/);
    await expect(form).toContainText("openid, email, read_user, write_repository");
    const origin = process.env.UNC_E2E_FORGE_OAUTH_ORIGIN;
    if (!origin) throw new Error("Run through pnpm test:e2e for the loopback GitLab instance");
    const urlInput = form.getByLabel("GitLab URL", { exact: true });
    await urlInput.fill("https://replace-me.example.test");
    const selection = await urlInput.evaluate(async (el: HTMLInputElement) => {
      el.blur();
      el.setSelectionRange(0, 0);
      el.focus();
      el.select();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          resolve();
        }),
      );
      return [el.selectionStart, el.selectionEnd, el.value.length];
    });
    expect(selection).toEqual([0, selection[2], selection[2]]);
    await page.keyboard.insertText(origin);
    await expect(urlInput).toHaveValue(origin);
    await form.getByLabel("Application ID", { exact: true }).fill("e2e-self-hosted-client");
    const secret = "e2e-self-hosted-secret-8742";
    await form.getByLabel("Secret", { exact: true }).fill(secret);
    await expect(form.getByLabel("Secret", { exact: true })).toHaveAttribute("type", "password");
    // The form is submittable now, so a Copy that submitted would create the
    // instance and consume the reservation: the explicit submit below would
    // then fail instead of closing the form.
    const copy = form.getByTestId("gitlab-instance-redirect-copy");
    await expect(copy).toHaveAttribute("type", "button");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await copy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(redirectUri);
    await expect(form).toBeVisible();
    await expect(form.getByTestId("settings-gitlab-instance-submit")).toBeEnabled();
    await form.getByTestId("settings-gitlab-instance-submit").click();
    await expect(form).toBeHidden();
    const table = page.getByTestId("settings-account-integrations-table");
    const row = table.getByRole("row").filter({ hasText: new URL(origin).host });
    await expect(row).toContainText("Configured");
    await expect(row).toContainText("Sign-in only");
    await expect(row).toContainText("8742");
    await expect(table).not.toContainText(secret);
    await row.click();
    const detail = page.getByTestId("settings-gitlab-instance-detail");
    await expect(detail).toContainText(origin);
    await expect(detail).toContainText("e2e-self-hosted-client");
    await expect(detail).toContainText("8742");
    await expect(detail).not.toContainText(secret);
    await detail.getByTestId("settings-gitlab-instance-remove").click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("All linked accounts");
    await confirm.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(detail).toBeHidden();
    await expect(page.getByTestId("settings-account-integrations-table")).not.toContainText(
      new URL(origin).host,
    );
  });
});

test.describe("Org settings GitHub App installation", () => {
  test("lists, inspects, narrows access to and removes an installation", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-ghapp-org-${unique}@example.com`,
      password: "password12345",
      handle: `ghapp-${unique}`,
      organizationHandle: `gh-org-${unique}`,
    });
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      test.info().project.use.baseURL ?? "",
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const kept = `gh-kept-${unique}`;
    const dropped = `gh-dropped-${unique}`;
    for (const slug of [kept, dropped])
      await client.projectRemotes.createForAccount.mutate({ accountId: seed.organizationId, slug });
    const acmeInstallationId = randomInstallationId();
    await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId: acmeInstallationId,
      targetLogin: `acme-${unique}`,
      targetType: "Organization",
      repositorySelection: "selected",
      repositories: [`acme-${unique}/web`, `acme-${unique}/api`],
      state: "active",
    });
    await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId: randomInstallationId(),
      targetLogin: `labs-${unique}`,
      targetType: "User",
      repositorySelection: "all",
      repositories: [`labs-${unique}/tool`],
      state: "suspended",
    });

    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("settings-modal-tab-integrations").click();
    const table = page.getByTestId("settings-account-integrations-table");
    const row = table.getByRole("row").filter({ hasText: `acme-${unique} (org)` });
    await expect(row).toContainText("GitHub App");
    await expect(row).toContainText("2 selected repositories");
    await expect(row).toContainText(`bound by`);
    await expect(row).toContainText("Active");
    await expect(row).toContainText("All projects");
    const suspended = table.getByRole("row").filter({ hasText: `labs-${unique} (user)` });
    await expect(suspended).toContainText("All repositories (1)");
    await expect(suspended).toContainText("Suspended");

    await page.getByTestId("settings-add-integration").click();
    await expect(page.getByTestId("settings-add-github-app")).toBeVisible();
    await page.keyboard.press("Escape");

    await row.click();
    const detail = page.getByTestId("settings-github-app-detail");
    await expect(detail).toContainText(`acme-${unique} (organization)`);
    await expect(detail).toContainText("2 repositories");
    await expect(detail).toContainText(`acme-${unique}/api`);
    await expect(detail.getByTestId("settings-github-app-open")).toHaveAttribute(
      "href",
      `https://github.com/organizations/acme-${unique}/settings/installations/${String(acmeInstallationId)}`,
    );

    const access = detail.getByTestId("settings-github_app-project-access");
    await access.getByRole("button", { name: "Selected projects" }).click();
    await expect(access).toContainText("2 of 2 selected");
    await expect(access.getByRole("checkbox", { name: kept })).toBeChecked();
    await expect(access.getByRole("checkbox", { name: dropped })).toBeChecked();
    await access.getByText(dropped, { exact: true }).click();
    const preview = page.getByRole("alertdialog");
    await expect(preview).toContainText(
      `Git operations in ${dropped} stop using this installation's tokens.`,
    );
    await expect(preview).toContainText("Existing tasks and history stay.");
    await preview.getByRole("button", { name: "Remove access" }).click();
    await expect(preview).toBeHidden();
    await expect(access).toContainText("1 of 2 selected");

    await detail.getByTestId("settings-github-app-remove").click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "Remove installation" }).click();
    await expect(detail).toBeHidden();
    await expect(table).not.toContainText(`acme-${unique}`);
    await expect(table).toContainText(`labs-${unique}`);
  });

  test("keeps 40 repository rows readable and the row summary unclipped at 375px", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-ghapp-rows-${unique}@example.com`,
      password: "password12345",
      handle: `ghrows-${unique}`,
      organizationHandle: `gh-rows-${unique}`,
    });
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      test.info().project.use.baseURL ?? "",
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await client.e2e.seedGithubAppInstallation.mutate({
      accountId: seed.organizationId,
      installationId: randomInstallationId(),
      targetLogin: `acme-${unique}`,
      targetType: "Organization",
      repositorySelection: "selected",
      repositories: Array.from(
        { length: 40 },
        (_, index) => `acme-${unique}/service-${String(index).padStart(2, "0")}`,
      ),
      state: "active",
    });

    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("settings-modal-tab-integrations").click();
    // The sidebar collapses at phone width, so the modal opens first.
    await page.setViewportSize({ width: 375, height: 812 });
    const row = page
      .getByTestId("settings-account-integrations-table")
      .getByRole("row")
      .filter({ hasText: `acme-${unique}` });
    for (const label of ["40 selected repositories", "bound by"]) {
      const segment = row.getByText(label);
      await expect(segment).toBeVisible();
      expect(await segment.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
    }

    await row.click();
    const list = page.getByTestId("settings-github-app-repository-list");
    await expect(list).toContainText(`acme-${unique}/service-39`);
    const rows = list.locator("span");
    await expect(rows).toHaveCount(40);
    const heights = await rows.evaluateAll((elements) =>
      elements.map((element) => element.getBoundingClientRect().height),
    );
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(20);
    expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
      true,
    );
    expect(await rows.first().evaluate((element) => getComputedStyle(element).fontFamily)).toMatch(
      /mono/i,
    );
  });
});

test.describe("Org settings GitLab bot", () => {
  test.describe.configure({ mode: "serial" });
  let fakeGitLab: FakeGitLabProvider;
  const runtimes: FakeRuntime[] = [];

  test.beforeAll(async () => {
    fakeGitLab = await startFakeGitLabProvider();
  });

  test.afterAll(async () => {
    try {
      fakeGitLab.assertNoErrors();
      for (const runtime of runtimes) runtime.assertNoErrors();
    } finally {
      await Promise.all(runtimes.map((runtime) => runtime.close()));
      await fakeGitLab.close();
    }
  });

  /** A fresh org with a host-ops runtime, on its Integrations tab. */
  async function openIntegrations(page: Page, request: APIRequestContext, prefix: string) {
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-${prefix}-${unique}@example.com`,
      password: "password12345",
      handle: `${prefix}-${unique}`,
      organizationHandle: `${prefix}-org-${unique}`,
    });
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      test.info().project.use.baseURL ?? "",
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    runtimes.push(
      await connectFakeRuntime(client, test.info().project.use.baseURL ?? "", {
        ackCommands: true,
        capabilities: FAKE_GITLAB_RUNTIME_CAPABILITIES,
        results: { ProviderOp: fakeGitLabRuntimeResults(fakeGitLab) },
      }),
    );
    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("settings-modal-tab-integrations").click();
    await expect(page.getByTestId("settings-account-integrations")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    return { seed, client, unique };
  }

  /** Fills the Add GitLab bot form, waits for the probe, and saves. */
  async function addBot(page: Page, token: string) {
    await page.getByTestId("settings-add-integration").click();
    await page.getByTestId("settings-add-gitlab-bot").click();
    const form = page.getByTestId("settings-gitlab-bot-form");
    await expect(form.getByTestId("settings-gitlab-bot-token")).toHaveAttribute(
      "placeholder",
      "Project, group or service account token",
    );
    await form.getByTestId("settings-gitlab-bot-url").fill(new URL(fakeGitLab.repoUrl).origin);
    await form.getByTestId("settings-gitlab-bot-token").fill(token);
    await expect(form.getByTestId("settings-gitlab-bot-token")).toHaveAttribute("type", "password");
    await form.getByTestId("settings-gitlab-bot-token").blur();
    await expect(form.getByTestId("settings-gitlab-bot-login")).toHaveText(
      `@${FAKE_GITLAB_BOT_LOGIN}`,
      { timeout: UI_TIMEOUT },
    );
    const memberships = form.getByTestId("settings-gitlab-bot-membership");
    await expect(memberships).toHaveCount(3);
    const reporter = memberships.filter({ hasText: "docs" });
    await expect(reporter).toContainText("Reporter");
    await expect(reporter.locator(".chip.attention")).toHaveText("Cannot push");
    await expect(memberships.filter({ hasText: "fixture" })).toContainText("Maintainer");
    await expect(form.getByTestId("settings-gitlab-bot-probe-refresh")).toBeVisible();
    await expect(form.getByTestId("settings-gitlab-bot-add-count")).toHaveText(
      "Current and future projects",
    );
    await expect(memberships.filter({ hasText: FAKE_GITLAB_BOT_LONG_GROUP })).toContainText(
      "Developer",
    );
    return form;
  }

  test("adds a bot, then creates a covered project without a PAT", async ({ page, request }) => {
    test.setTimeout(90_000);
    const { seed, client, unique } = await openIntegrations(page, request, "glbot");
    const token = "glpat-e2e-bot-token-5150";
    const form = await addBot(page, token);
    await form.getByTestId("settings-gitlab-bot-submit").click();
    await expect(form).toBeHidden({ timeout: UI_TIMEOUT });

    const table = page.getByTestId("settings-account-integrations-table");
    const row = table.getByRole("row").filter({ hasText: FAKE_GITLAB_BOT_LOGIN });
    await expect(row).toContainText("Connected");
    await expect(row).toContainText("All projects");
    await expect(row).toContainText(`${new URL(fakeGitLab.repoUrl).host} · fixture`);
    await expect(table).not.toContainText(token);

    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `bot-covered-${unique}`,
      repo: {
        repoUrl: fakeGitLab.repoUrl,
        defaultBranch: "main",
        gitProvider: "gitlab",
        forgeRepoId: "1",
        gitToken: null,
      },
    });
    expect(project.connection).toMatchObject({
      kind: "gitlab_bot",
      label: `GitLab bot · @${FAKE_GITLAB_BOT_LOGIN} (group fixture)`,
      ready: true,
    });

    await row.click();
    const detail = page.getByTestId("settings-gitlab-bot-detail");
    await expect(detail).toContainText("Group access token");
    await expect(detail).toContainText("••••5150");
    await expect(detail).not.toContainText(token);
    await detail.getByTestId("settings-gitlab-bot-refresh").click();
    await expect(page.getByText("Memberships unchanged")).toBeVisible({ timeout: UI_TIMEOUT });
  });

  test("drops a probe result when the token changes while the probe runs", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    await openIntegrations(page, request, "glbotrace");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const held = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const probeRoute = "**/api/trpc/*accountGitlabBot.probe*";
    await page.route(probeRoute, async (route) => {
      reached();
      await gate;
      await route.continue().catch(() => undefined);
    });
    await page.getByTestId("settings-add-integration").click();
    await page.getByTestId("settings-add-gitlab-bot").click();
    const form = page.getByTestId("settings-gitlab-bot-form");
    const tokenInput = form.getByTestId("settings-gitlab-bot-token");
    await form.getByTestId("settings-gitlab-bot-url").fill(new URL(fakeGitLab.repoUrl).origin);
    await tokenInput.fill("glpat-e2e-token-a");
    await tokenInput.blur();
    await held;
    await tokenInput.focus();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        }),
    );
    await tokenInput.fill("glpat-e2e-token-b");
    const stale = page.waitForResponse((response) =>
      response.url().includes("accountGitlabBot.probe"),
    );
    release();
    await stale;
    await unroute(page, probeRoute);
    await expect(form.getByTestId("settings-gitlab-bot-login")).toBeHidden();
    await expect(form.getByTestId("settings-gitlab-bot-submit")).toBeDisabled();
    await expect(tokenInput).toHaveValue("glpat-e2e-token-b");

    await tokenInput.blur();
    await expect(form.getByTestId("settings-gitlab-bot-login")).toHaveText(
      `@${FAKE_GITLAB_BOT_LOGIN}`,
      { timeout: UI_TIMEOUT },
    );
    await expect(form.getByTestId("settings-gitlab-bot-submit")).toBeEnabled();
  });

  test("keeps the Add form, the row and the detail usable at 375px", async ({ page, request }) => {
    test.setTimeout(90_000);
    await openIntegrations(page, request, "glbot375");
    // The sidebar collapses at phone width, so the modal opens first.
    await page.setViewportSize({ width: 375, height: 812 });
    const fits = async (locator: ReturnType<Page["getByTestId"]>) => {
      expect(
        await locator.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
    };
    const form = await addBot(page, "glpat-e2e-narrow-0375");
    await fits(form);
    await fits(form.getByTestId("settings-gitlab-bot-memberships"));
    const submit = form.getByTestId("settings-gitlab-bot-submit");
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport();
    await submit.click();
    await expect(form).toBeHidden({ timeout: UI_TIMEOUT });

    const row = page
      .getByTestId("settings-account-integrations-table")
      .getByRole("row")
      .filter({ hasText: FAKE_GITLAB_BOT_LOGIN });
    const subtitle = row.getByText(`${new URL(fakeGitLab.repoUrl).host} · fixture`);
    await expect(subtitle).toBeVisible();
    await fits(subtitle);

    await row.click();
    const detail = page.getByTestId("settings-gitlab-bot-detail");
    await expect(detail).toContainText(FAKE_GITLAB_BOT_LONG_GROUP);
    await fits(detail);
    await fits(detail.getByTestId("settings-gitlab-bot-memberships"));
    await expect(
      detail.getByTestId("settings-gitlab-bot-membership").filter({ hasText: "docs" }),
    ).toContainText("Cannot push");
    const access = detail.getByTestId("settings-gitlab_bot-project-access");
    await fits(access);
    await access.getByRole("button", { name: "Selected projects" }).click();
    await expect(access.getByRole("checkbox")).toHaveCount(0);
    for (const action of ["settings-gitlab-bot-refresh", "settings-gitlab-bot-remove"]) {
      const button = detail.getByTestId(action);
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
    }
    await access.getByRole("button", { name: "All projects" }).click();
    await detail.getByTestId("settings-gitlab-bot-remove").click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toBeInViewport();
    await fits(confirm);
    await confirm.getByRole("button", { name: "Remove bot", exact: true }).click();
    await expect(detail).toBeHidden({ timeout: UI_TIMEOUT });
    await expect(row).toBeHidden();
  });
});

test.describe("GitHub-started installation connection", () => {
  test.use({ ignoreHTTPSErrors: true });
  test("connects an installation started on GitHub after login and explicit organization selection", async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-connect-${unique}@example.com`,
      password: "password12345",
      handle: `connect-${unique}`,
      organizationHandle: `connect-org-${unique}`,
    });
    const installationId = randomInstallationId();
    await page.goto(
      `/api/integrations/github-app/setup?installation_id=${String(installationId)}&setup_action=install`,
    );
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByLabel("Email").fill(seed.email);
    await page.getByLabel("Password", { exact: true }).fill(seed.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("Choose the unc organization");
    await page.getByRole("button", { name: seed.organizationHandle, exact: true }).click();
    const connect = page.getByTestId("settings-github-app-connect");
    await expect(connect).toContainText(seed.organizationHandle);
    await scriptForgeIdentity(page, {
      id: installationId,
      login: `connect-${unique}`,
      email: seed.email,
      githubInstallationId: installationId,
    });
    await connect.getByRole("button", { name: "Link GitHub", exact: true }).click();
    await expect(connect.getByRole("radio")).toBeChecked();
    const client = createTrpcClient(
      test.info().project.use.baseURL ?? "",
      (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    expect(
      (
        await client.directory.listAccountIntegrations.query({ accountId: seed.organizationId })
      ).filter((row) => row.provider === "github_app"),
    ).toHaveLength(0);
    await page.getByTestId("settings-github-app-connect-submit").click();
    await expect(page.getByTestId("settings-account-integrations-table")).toContainText(
      "e2e-owner",
    );
    await expect(page.getByTestId("settings-account-integrations-table")).toContainText("Active");
    for (const setupAction of ["request", "update"]) {
      await page.goto(
        `/api/integrations/github-app/setup?installation_id=${String(installationId)}&setup_action=${setupAction}`,
      );
      await page.getByRole("button", { name: seed.organizationHandle, exact: true }).click();
      await expect(connect.getByRole("radio")).toBeChecked();
      await expect(connect).toContainText(seed.organizationHandle);
    }
    // Once another organization has the installation, its choice turns off in
    // place and says why in a tooltip.
    const radio = connect.getByRole("radio");
    const row = connect.locator("label").filter({ has: page.getByRole("radio") });
    await expect(connect.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    await row.click({ trial: true });
    const free = await row.boundingBox();
    await page.route(
      /\/api\/trpc\/[^?]*accountGithubApp\.listAvailableInstallations/,
      async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replaceAll(
          '"boundElsewhere":false',
          '"boundElsewhere":true',
        );
        await route.fulfill({ response, body });
      },
    );
    await connect.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(radio).toBeDisabled();
    await expect(connect.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    expect(await row.boundingBox()).toEqual(free);
    const bound = connect.getByRole("group", { name: /^e2e-owner/ });
    await expect(bound).toHaveAccessibleDescription("Bound to another organization");
    await bound.hover();
    await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(
      "Bound to another organization",
    );
    await page.screenshot({ path: test.info().outputPath("github-installation-bound.png") });
    const installed = (
      await client.directory.listAccountIntegrations.query({ accountId: seed.organizationId })
    ).find((row) => row.provider === "github_app");
    if (installed) await client.accountGithubApp.remove.mutate({ integrationId: installed.id });
  });
});
