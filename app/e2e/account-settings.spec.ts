import {
  forgeClient,
  forgeIdentity,
  linkForge,
  registerGitlabInstance,
  seedForgeUser,
  signOutViaUi,
} from "./helpers/forge-oauth";
import { scriptForgeIdentity } from "./helpers/fake-forge-oauth";
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { expectAnchoredPopup } from "./helpers/popup-hover";
import { createTrpcClient } from "./helpers/trpc-client";
import { resolveBaseURL } from "./harness/server-identity";
import { loginViaApi } from "./helpers/login";
import { openAccountSettings, openOrgSettings, openProjectSettings } from "./helpers/sidebar";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { solidPng } from "./helpers/png";
import { gateCommandProcedure, REFUSAL_MESSAGE } from "./helpers/command-outbox";
import { trpcProcedures } from "./helpers/cache-first";
import { createE2eMcpClient } from "./helpers/mcp";
import { gotoResolved } from "./helpers/nav";
import { telemetryAppVersion } from "@/server/telemetry/env";
import { isJsonObject, type JsonValue } from "@/lib/json-value";

import {
  cloudIdentity,
  cloudRequests,
  linkCloudAccount,
  queueCloudFault,
  releaseCloudBarrier,
  archiveCloudUncoverItem,
  refuseCloudUncoverTopicRetract,
  seedCloudUncoverTopic,
  setCloudUncoverMeUnavailable,
  setCloudUncoverWritesQueued,
  waitForCloudBarrier,
  scriptCloudIdentity,
  waitForCloudCapabilities,
} from "./helpers/unc-cloud-oauth";

const UI_TIMEOUT = 20_000;

test("password success toast paints above the open phone settings dialog", async ({
  page,
  request,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-toast-${unique}@example.com`,
    password: "password12345",
    handle: `toast-${unique}`,
    organizationHandle: `toast-org-${unique}`,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await loginViaApi(page, seed);
  await page.goto("/home");
  await page.getByRole("button", { name: /^Open navigation/ }).click();
  await openAccountSettings(page);
  const profile = page.getByRole("tabpanel", { name: "Profile" });
  await profile.getByRole("button", { name: "Change password" }).click();
  const subview = page.getByTestId("settings-subview-content");
  await subview.getByLabel("Current password", { exact: true }).fill(seed.password);
  await subview.getByLabel("New password", { exact: true }).fill("updated-password123");
  await subview.getByLabel("Confirm new password", { exact: true }).fill("updated-password123");
  await subview.getByRole("button", { name: "Change password", exact: true }).click();
  await expect(subview).toBeHidden();
  await expect(profile).toBeVisible();

  // Visibility alone passes even when the fullscreen settings surface covers the toast.
  const toast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Password changed successfully." });
  await expect
    .poll(() =>
      toast.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    )
    .toBe(true);
});

test.describe("InlineEdit focus", () => {
  test.beforeEach(async ({ page, request }) => {
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-inline-edit-${unique}@example.com`,
      password: "password12345",
      handle: `inline-edit-${unique}`,
      organizationHandle: `inline-edit-org-${unique}`,
    });
    await loginViaApi(page, seed);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    await expect(page.getByRole("textbox", { name: "Username", exact: true })).toHaveValue(
      seed.handle,
    );
  });

  for (const touch of [false, true]) {
    test.describe(touch ? "touch focus" : "mouse focus", () => {
      test.use({ hasTouch: touch });
      test(`places the caret at the end after ${touch ? "a 375px touch tap" : "a held mouse click"}`, async ({
        page,
      }) => {
        const input = page.getByRole("textbox", { name: "Username", exact: true });
        const length = (await input.inputValue()).length;
        if (touch) {
          await page.setViewportSize({ width: 375, height: 812 });
          await expect
            .poll(() =>
              input.evaluate((element) => {
                const box = element.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth;
              }),
            )
            .toBe(true);
        }
        for (const fraction of [0.3, 0.6]) {
          await input.blur();
          await input.scrollIntoViewIfNeeded();
          const box = await input.boundingBox();
          if (!box) throw new Error("Username input has no bounding box");
          const x = box.x + box.width * fraction;
          const y = box.y + box.height / 2;
          if (touch) {
            await input.tap({ position: { x: box.width * fraction, y: box.height / 2 } });
          } else {
            await page.mouse.move(x, y);
            await page.mouse.down();
            await page.waitForTimeout(100);
            await page.mouse.up();
          }
          await expect(input).toBeFocused();
          await expect
            .poll(() =>
              input.evaluate((el: HTMLInputElement) => [
                el.selectionStart,
                el.selectionEnd,
                el.value.length,
              ]),
            )
            .toEqual([length, length, length]);
        }
        await input.press("ControlOrMeta+a");
        await page.keyboard.insertText("replacement-after-pointer-focus");
        await expect(input).toHaveValue("replacement-after-pointer-focus");
      });
    });
  }

  test("select-all after focus survives the frame and typing replaces the saved value", async ({
    page,
  }) => {
    const input = page.getByRole("textbox", { name: "Username", exact: true });
    const selection = await input.evaluate(async (el: HTMLInputElement) => {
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
    const replacement = `renamed-${crypto.randomUUID().slice(0, 8)}`;
    await page.keyboard.insertText(replacement);
    await expect(input).toHaveValue(replacement);
    await input.press("Enter");
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue(replacement);
    await expect(input.locator("..")).toHaveAttribute("data-async", /^(saved|idle)$/);
    await input.fill("discard-this-edit");
    await input.blur();
    await expect(input).toHaveValue(replacement);
  });

  test("places an untouched caret at the end and respects later caret, input and focus activity", async ({
    page,
  }) => {
    const input = page.getByRole("textbox", { name: "Username", exact: true });
    const positions = await input.evaluate(async (el: HTMLInputElement) => {
      const frame = () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => {
            resolve();
          }),
        );
      const focusAtStart = () => {
        el.blur();
        el.setSelectionRange(0, 0);
        el.focus();
      };
      focusAtStart();
      await frame();
      const untouched = [el.selectionStart, el.selectionEnd];
      focusAtStart();
      el.setSelectionRange(3, 3);
      await frame();
      const moved = [el.selectionStart, el.selectionEnd];
      focusAtStart();
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      await frame();
      const inputActivity = el.selectionStart;
      focusAtStart();
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
      await frame();
      const keyboardActivity = el.selectionStart;
      focusAtStart();
      el.blur();
      await frame();
      const blurred = el.selectionStart;
      focusAtStart();
      el.blur();
      el.setSelectionRange(4, 4);
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Home" }));
      await frame();
      return {
        untouched,
        end: el.value.length,
        moved,
        inputActivity,
        keyboardActivity,
        blurred,
        refocused: el.selectionStart,
      };
    });
    expect(positions.untouched).toEqual([positions.end, positions.end]);
    expect(positions.moved).toEqual([3, 3]);
    expect(positions.inputActivity).toBe(0);
    expect(positions.keyboardActivity).toBe(0);
    expect(positions.blurred).toBe(0);
    expect(positions.refocused).toBe(4);
  });

  test("keeps a refused Git email draft and saves the next edit on Enter", async ({ page }) => {
    const input = page.getByRole("textbox", { name: "Git email", exact: true });
    const field = page.locator(".iedit").filter({ has: input });
    const draft = `retry-${crypto.randomUUID().slice(0, 8)}@example.com`;
    const retried = draft.replace("retry-", "revised-");
    const procedure = "user.update";
    let writes = 0;
    page.on("request", (request) => {
      const procedures = decodeURIComponent(
        new URL(request.url()).pathname.split("/api/trpc/")[1] ?? "",
      ).split(",");
      if (request.method() === "POST")
        writes += procedures.filter((name) => name === procedure).length;
    });

    const first = await gateCommandProcedure(page, procedure);
    try {
      await expect(input).toHaveValue("");
      await input.click();
      await page.keyboard.insertText("unsubmitted@example.com");
      await input.blur();
      await expect(input).toHaveValue("");
      await input.click();
      await expect(input).toBeFocused();
      await page.keyboard.insertText(draft);
      await input.press("Enter");
      await expect(field).toHaveAttribute("data-async", "saving");
      await expect(input).toHaveValue(draft);
      await expect.poll(() => first.calls.length).toBe(1);
      first.release("refuse");
      await expect(field).toHaveAttribute("data-async", "error");
      await expect(field.getByRole("button", { name: "Save" })).toBeVisible();
      await expect(input).toHaveValue(draft);
      const toast = page.locator("[data-sonner-toast]").filter({ hasText: REFUSAL_MESSAGE });
      await expect(toast).toBeVisible();
      await expect(toast).toHaveCount(1);

      await input.click();
      await expect(input).toBeFocused();
      await input.press("ControlOrMeta+a");
      await page.keyboard.insertText(retried);
      await expect(input).toHaveValue(retried);
      expect(writes).toBe(1);
    } finally {
      await first.dispose();
    }

    const beforeRetry = writes;
    const retry = await gateCommandProcedure(page, procedure);
    try {
      await input.press("Enter");
      await expect(field).toHaveAttribute("data-async", "saving");
      await expect(input).toHaveValue(retried);
      await expect.poll(() => retry.calls.length).toBe(1);
      retry.release();
      await expect(field).toHaveAttribute("data-async", "saved");
      await expect(input).toHaveValue(retried);
    } finally {
      await retry.dispose();
    }

    const cookie = (await page.context().cookies())
      .map(({ name, value }) => `${name}=${value}`)
      .join("; ");
    const client = createTrpcClient(new URL(page.url()).origin, cookie);
    await expect(client.user.getSelf.query()).resolves.toMatchObject({ gitEmail: retried });
    await expect(field.getByRole("button", { name: "Save" })).toHaveCount(0);
    expect(writes - beforeRetry).toBe(1);
  });
});

test.describe("Account settings — Runtimes", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const w = testInfo.workerIndex;
    const unique = `${String(w)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-acct-rt-${unique}@example.com`,
      password: "password12345",
      handle: `pwacctrt-${unique}`,
      organizationHandle: `acct-rt-e2e-org-${unique}`,
    });
  });

  test("create a runtime Dedicated to the viewer, open its details, then remove it", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });

    await page.goto("/home");
    await suppressToastPointerEvents(page);
    await openAccountSettings(page, "runtimes");
    await expect(page.getByTestId("account-add-runtime")).toBeVisible({ timeout: UI_TIMEOUT });

    // ── Create via the add-button dialog ──
    await page.getByTestId("account-add-runtime").click();
    const dialog = page.getByTestId("account-runtime-dialog");
    await expect(dialog).toBeVisible({ timeout: UI_TIMEOUT });
    await dialog.getByTestId("settings-runtime-name").fill("Acct-Runtime-E2E");
    await dialog.getByTestId("settings-runtime-account").click();
    await page.getByRole("option", { name: seed.organizationHandle }).click();
    await expect(dialog.getByTestId("settings-runtime-dedicated-to")).not.toHaveText("Shared");
    await dialog.getByTestId("settings-runtime-submit").click();

    // Two-phase create: the dialog swaps to the reveal-once API-key panel,
    // marked by the `settings-runtime-api-key` field.
    await expect(page.getByText("Runtime created")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(dialog.getByTestId("settings-runtime-api-key")).toBeVisible({
      timeout: UI_TIMEOUT,
    });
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
    await expect(dialog.locator("pre").filter({ hasText: "unc connect" })).toBeVisible();
    await dialog.getByTestId("settings-runtime-done").click();
    await expect(dialog).toBeHidden({ timeout: UI_TIMEOUT });

    // ── Row appears (flat testid — filter by name) ──
    const row = page.getByTestId("account-runtime-row").filter({ hasText: "Acct-Runtime-E2E" });
    await expect(row).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row).toContainText(seed.organizationHandle);

    // ── The row opens the runtime's view (a subview, so page scope) ──
    await row.getByTestId("runtime-row-name").click();
    await expect(page.getByTestId("runtime-view")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(page.getByTestId("runtime-settings-idle-timeout")).toHaveValue("2");

    // ── Delete via the AlertDialog. The account scope has no deleteConfirm
    //    testid, so confirm through the dialog's Remove button. Remove sits in
    //    the view's header. ──
    await page.getByTestId("account-runtime-delete").click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
    await expect(page.getByText("Runtime removed")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(row).toHaveCount(0, { timeout: UI_TIMEOUT });
  });
});

test.describe("Account settings linked to unc cloud", () => {
  test.use({ ignoreHTTPSErrors: true });
  test.describe.configure({ timeout: 120_000 });

  test("Preferences explains why uncover is disabled on this instance", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "uncover-feature-off");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await waitForCloudCapabilities(page);

    // Simulate the disabled feature in this browser while preserving the shared capability cache.
    await page.route("**/api/trpc/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const procedures = decodeURIComponent(pathname.split("/api/trpc/")[1] ?? "").split(",");
      if (!procedures.includes("uncCloud.status")) return route.fallback();
      const response = await route.fetch();
      const results = (await response.json()) as object[];
      const off = { state: "disabled", reason: "feature_off" };
      await route.fulfill({
        response,
        json: results.map((result, index) =>
          procedures[index] === "uncCloud.status"
            ? {
                result: {
                  data: {
                    json: {
                      account: { state: "enabled" },
                      runtimes: { state: "hidden" },
                      link: null,
                      uncover: off,
                      uncoverLink: off,
                    },
                  },
                },
              }
            : result,
        ),
      });
    });
    await openAccountSettings(page, "preferences");
    const toggle = page.getByTestId("prefs-uncover-switch");
    await expect(toggle).toBeVisible();
    await expect(toggle).toBeDisabled();
    await expect(page.getByTestId("prefs-uncover-link")).toHaveCount(0);
    const reason = page.getByTestId("prefs-uncover-reason");
    const tooltip = page.locator('[data-slot="tooltip-content"]').filter({
      hasText: /^uncover isn't available on unc cloud yet$/,
    });
    await reason.hover();
    await expect(tooltip).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeHidden();
    await page.keyboard.press("Tab");
    await reason.focus();
    await expect(reason).toBeFocused();
    await expect(tooltip).toBeVisible();
  });

  test("Preferences offers an enabled uncover Link on a warmed instance for an unlinked user", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "uncover-not-linked");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await waitForCloudCapabilities(page);
    await openAccountSettings(page, "preferences");

    await expect(page.getByTestId("prefs-uncover-switch")).toBeDisabled();
    const link = page.getByTestId("prefs-uncover-link");
    await expect(link).toBeVisible();
    await expect(link).toHaveAccessibleName("Link");
    await expect(link).toBeEnabled();
    await page.getByTestId("prefs-uncover-reason").hover();
    await expect(
      page.locator('[data-slot="tooltip-content"]').filter({
        hasText: /^Link your unc cloud account with uncover access$/,
      }),
    ).toBeVisible();
  });

  test("links an unc cloud account from Linked accounts through registration and proof", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "cloud-account");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await waitForCloudCapabilities(page);

    const before = await cloudRequests(page.request);
    const identity = cloudIdentity("cloud-settings-org");
    await linkCloudAccount(page, identity);
    await expect(page.getByText("unc cloud linked", { exact: true })).toBeVisible();
    await expect(page.getByTestId("linked-account-unlink-unc_cloud")).toBeEnabled();
    const client = await forgeClient(page);
    const { link } = (await client.linkedAccounts.list.query()).uncCloud;
    expect(link).toEqual({
      orgSlug: "cloud-settings-org",
      scopes: expect.arrayContaining(["openid", "profile", "email", "offline_access"]),
      reauthRequired: false,
    });
    expect(link?.scopes).toHaveLength(4);

    const requests = await cloudRequests(page.request);
    const journey = requests.slice(before.length);
    const clientId = journey.find((entry) => entry.endpoint === "token")?.clientId;
    expect(clientId).toBeTruthy();
    const endpoints = requests
      .filter((entry) => entry.clientId === clientId || entry.endpoint === "register")
      .map((entry) => entry.endpoint);
    expect(endpoints.indexOf("register")).toBeGreaterThanOrEqual(0);
    expect(endpoints.indexOf("verify")).toBeGreaterThan(endpoints.indexOf("register"));
    expect(journey.map((entry) => entry.endpoint)).toEqual(
      expect.arrayContaining(["authorize", "token", "jwks", "ack"]),
    );
  });

  for (const canceled of [true, false]) {
    test(`unc cloud ${canceled ? "canceled consent" : "state mismatch"} does not link`, async ({
      page,
      request,
    }) => {
      const seed = await seedForgeUser(request, canceled ? "cloud-cancel" : "cloud-state");
      await loginViaApi(page, seed);
      await page.goto("/home");
      await waitForCloudCapabilities(page);
      await scriptCloudIdentity(page, {
        ...cloudIdentity("cloud-refused-org"),
        cancel: canceled,
        tamperState: !canceled,
      });
      await openAccountSettings(page, "profile");

      const before = await cloudRequests(page.request);
      const callback = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/api/auth/callback/unc_cloud",
      );
      await page.getByTestId("linked-account-link-unc_cloud").click();
      const response = await callback;
      expect(response.status()).toBe(302);
      if (!canceled) expect(new URL(response.url()).searchParams.get("code")).toBeTruthy();
      await expect(
        page.getByText(canceled ? "unc cloud linking was canceled" : "Couldn't link unc cloud", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.getByTestId("linked-account-unc_cloud")).toContainText("Not linked");
      await expect(page.getByTestId("linked-account-link-unc_cloud")).toBeEnabled();
      expect(
        (await (await forgeClient(page)).linkedAccounts.list.query()).uncCloud.link,
      ).toBeNull();
      expect(
        (await cloudRequests(page.request)).slice(before.length).map((entry) => entry.endpoint),
      ).not.toContain("token");
    });
  }
});

test.describe("Account settings linked forge accounts", () => {
  test.use({ ignoreHTTPSErrors: true });
  test.describe.configure({ timeout: 120_000 });

  test("link and unlink a GitHub account while a password remains available", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "linked-github");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    const row = page.getByTestId("linked-account-github");
    await expect(row).toContainText("Not linked");
    await linkForge(page, "github", forgeIdentity(null, "linked-octocat"));
    await suppressToastPointerEvents(page);
    await page
      .getByTestId("linked-account-github")
      .getByRole("button", { name: "Unlink", exact: true })
      .click();
    await expect(row).toContainText("Not linked");
    await expect(
      page.getByTestId("linked-account-github").getByRole("button", { name: "Link", exact: true }),
    ).toBeEnabled();
    expect((await (await forgeClient(page)).linkedAccounts.list.query()).hasPassword).toBe(true);
  });

  for (const selfHosted of [false, true]) {
    const providerName = selfHosted ? "self-hosted GitLab" : "gitlab.com";
    test(`unlinks ${providerName} and refuses sign-in with the removed identity`, async ({
      page,
      request,
    }) => {
      const seed = await seedForgeUser(request, selfHosted ? "unlink-self" : "unlink-gitlab");
      await loginViaApi(page, seed);
      await page.goto("/home");
      const instance = selfHosted ? await registerGitlabInstance(page, seed.organizationId) : null;
      const providerId = instance?.providerId ?? "gitlab";
      const identity = forgeIdentity(
        null,
        selfHosted ? "unlinked-self-tanuki" : "unlinked-com-tanuki",
      );
      await openAccountSettings(page, "profile");
      await linkForge(page, providerId, identity);
      await suppressToastPointerEvents(page);
      const row = page.getByTestId(`linked-account-${providerId}`);
      await expect(row.getByRole("button", { name: "Unlink", exact: true })).toBeEnabled();
      await row.getByRole("button", { name: "Unlink", exact: true }).click();
      await expect(row).toContainText("Not linked");
      await expect(row.getByRole("button", { name: "Link", exact: true })).toBeEnabled();
      const methods = await (await forgeClient(page)).linkedAccounts.list.query();
      expect(methods.hasPassword).toBe(true);
      expect(methods.rows.find((method) => method.providerId === providerId)?.link).toBeNull();
      await signOutViaUi(page);
      await scriptForgeIdentity(page, identity);
      if (instance) {
        await page.getByRole("button", { name: "Self-hosted?", exact: true }).click();
        const form = page.getByTestId("login-self-hosted-form");
        await form.getByLabel("Organization", { exact: true }).fill(seed.organizationHandle);
        await form.getByLabel("GitLab URL", { exact: true }).fill(instance.origin);
        await form
          .getByRole("button", { name: "Continue with self-hosted GitLab", exact: true })
          .click();
      } else {
        await page.getByRole("button", { name: "Continue with GitLab", exact: true }).click();
      }
      await expect(page.getByRole("alert").filter({ hasText: "Could not sign in" })).toContainText(
        "No unc user is linked to this GitLab account. Sign in to unc and link it in Profile settings. If you don’t have an account, ask an admin for an invitation.",
      );
      expect(await (await page.request.get("/api/auth/get-session")).json()).toBeNull();
    });
  }

  test("sets a password from the Password row with exactly one guarded forge link", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "one-link-password");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    await linkForge(page, "gitlab", forgeIdentity(null, "one-link-tanuki"));
    const removed = await page.request.post("/api/e2e/forge-oauth");
    expect(removed.ok(), await removed.text()).toBe(true);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    const client = await forgeClient(page);
    const before = await client.linkedAccounts.list.query();
    expect(before.hasPassword).toBe(false);
    expect(
      before.rows.filter((method) => method.link !== null).map((method) => method.providerId),
    ).toEqual(["gitlab"]);
    const row = page.getByTestId("linked-account-gitlab");
    await expect(row.getByRole("button", { name: "Unlink", exact: true })).toBeDisabled();
    await expect(row).toContainText("This is your only way to sign in.");
    await expect(
      client.linkedAccounts.unlink.mutate({ providerId: "gitlab" }),
    ).rejects.toMatchObject({
      data: { code: "PRECONDITION_FAILED" },
    });
    expect(
      (await client.linkedAccounts.list.query()).rows.find(
        (method) => method.providerId === "gitlab",
      )?.link,
    ).not.toBeNull();
    await page
      .getByTestId("settings-linked-accounts")
      .getByRole("button", { name: "Set password", exact: true })
      .click();
    const form = page.getByTestId("settings-set-password-form");
    const password = "one-forge-link-password-12345";
    await form.getByLabel("New password", { exact: true }).fill(password);
    await form.getByLabel("Confirm password", { exact: true }).fill(password);
    await form.getByRole("button", { name: "Set password", exact: true }).click();
    await expect(form).toBeHidden();
    await expect(row.getByRole("button", { name: "Unlink", exact: true })).toBeEnabled();
    const after = await (await forgeClient(page)).linkedAccounts.list.query();
    expect(after.hasPassword).toBe(true);
    expect(
      after.rows.filter((method) => method.link !== null).map((method) => method.providerId),
    ).toEqual(["gitlab"]);
    await signOutViaUi(page);
    await page.getByLabel("Email", { exact: true }).fill(seed.email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL("/home");
    expect((await (await forgeClient(page)).account.get.query()).slug).toBe(
      seed.organizationHandle,
    );
  });

  test("protects the last OAuth method and offers Password row setup with two links", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "oauth-only");
    await loginViaApi(page, seed);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    await linkForge(page, "github", forgeIdentity(seed.email, "only-octocat"));
    const removed = await page.request.post("/api/e2e/forge-oauth");
    expect(removed.ok(), await removed.text()).toBe(true);
    await page.goto("/home");
    await openAccountSettings(page, "profile");
    await expect(
      page
        .getByTestId("linked-account-github")
        .getByRole("button", { name: "Unlink", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText("This is your only way to sign in.", { exact: false }),
    ).toBeVisible();
    const client = await forgeClient(page);
    await expect(
      client.linkedAccounts.unlink.mutate({ providerId: "github" }),
    ).rejects.toMatchObject({ data: { code: "PRECONDITION_FAILED" } });
    expect(
      (await client.linkedAccounts.list.query()).rows.find((row) => row.providerId === "github")
        ?.link,
    ).not.toBeNull();
    await linkForge(page, "gitlab", forgeIdentity(seed.email, "second-tanuki"));
    await suppressToastPointerEvents(page);
    await expect(
      page
        .getByTestId("linked-account-github")
        .getByRole("button", { name: "Unlink", exact: true }),
    ).toBeEnabled();
    await expect(
      page
        .getByTestId("linked-account-gitlab")
        .getByRole("button", { name: "Unlink", exact: true }),
    ).toBeEnabled();
    await expect(page.getByText("This is your only way to sign in.", { exact: false })).toHaveCount(
      0,
    );
    const settings = page.getByTestId("settings-linked-accounts");
    await expect(settings).toContainText("Password");
    await page
      .getByTestId("settings-linked-accounts")
      .getByRole("button", { name: "Set password", exact: true })
      .click();
    const form = page.getByTestId("settings-set-password-form");
    const password = "a-new-oauth-password-12345";
    await form.getByLabel("New password", { exact: true }).fill(password);
    await form.getByLabel("Confirm password", { exact: true }).fill(password);
    await form.getByRole("button", { name: "Set password", exact: true }).click();
    await expect(form).toBeHidden();
    await expect(
      page
        .getByTestId("settings-linked-accounts")
        .getByRole("button", { name: "Set password", exact: true }),
    ).toHaveCount(0);
    expect((await (await forgeClient(page)).linkedAccounts.list.query()).hasPassword).toBe(true);
    await signOutViaUi(page);
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    expect((await (await forgeClient(page)).account.get.query()).slug).toBe(
      seed.organizationHandle,
    );
  });

  test("links self-hosted GitLab explicitly, then signs out and signs in with that identity", async ({
    page,
    request,
  }) => {
    const seed = await seedForgeUser(request, "linked-self");
    await loginViaApi(page, seed);
    await page.goto("/home");
    const instance = await registerGitlabInstance(page, seed.organizationId);
    await openAccountSettings(page, "profile");
    const identity = forgeIdentity(null, "self-hosted-tanuki");
    await linkForge(page, instance.providerId, identity);
    await expect(page.getByTestId(`linked-account-${instance.providerId}`)).toContainText(
      seed.organizationHandle,
    );
    await signOutViaUi(page);
    await scriptForgeIdentity(page, identity);
    await page.getByRole("button", { name: "Self-hosted?", exact: true }).click();
    const form = page.getByTestId("login-self-hosted-form");
    await form.getByLabel("Organization", { exact: true }).fill(seed.organizationHandle);
    await form.getByLabel("GitLab URL", { exact: true }).fill(instance.origin);
    await form
      .getByRole("button", { name: "Continue with self-hosted GitLab", exact: true })
      .click();
    await page.waitForURL("/home");
    await expect(page.getByText("Select a project from the sidebar")).toBeVisible();
    expect((await (await forgeClient(page)).account.get.query()).slug).toBe(
      seed.organizationHandle,
    );
    await openAccountSettings(page, "profile");
    await expect(page.getByTestId(`linked-account-${instance.providerId}`)).toContainText(
      `@${identity.login}`,
    );
  });
});

test("organization order survives dragging and reload", async ({ page, request }) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `org-order-${unique}@example.com`,
    password: "password12345",
    handle: `order-${unique}`,
    organizationHandle: `aaa-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookie = (await page.context().cookies())
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  const client = createTrpcClient(resolveBaseURL(), cookie);
  // Before the first page load: creation publishes nothing, so a sidebar that
  // already read `account.listMine` would keep its single-org answer fresh.
  await client.account.create.mutate({ slug: `zzz-${unique}` });
  await page.goto("/home");
  await openAccountSettings(page, "organizations");
  const rows = page.getByTestId("account-org-row");
  await expect(rows).toHaveCount(2);
  async function dragFirstToLast() {
    const first = await rows.first().boundingBox();
    const last = await rows.last().boundingBox();
    if (!first || !last) throw new Error("Organization rows missing");
    await page.mouse.move(first.x + 12, first.y + first.height / 2);
    await page.mouse.down();
    await page.mouse.move(last.x + 12, last.y + last.height / 2, { steps: 12 });
    await page.mouse.up();
  }
  await expect(rows.first()).toContainText(`aaa-${unique}`);
  await dragFirstToLast();
  await expect(rows.first()).toContainText(`zzz-${unique}`);
  // The list reorders optimistically; reload only once the server has the order.
  await expect
    .poll(async () => (await client.account.listMine.query())[0]?.slug)
    .toBe(`zzz-${unique}`);
  await page.reload();
  await openAccountSettings(page, "organizations");
  await expect(rows.first()).toContainText(`zzz-${unique}`);
  await dragFirstToLast();
  await expect(rows.first()).toContainText(`aaa-${unique}`);
  await expect
    .poll(async () => (await client.account.listMine.query())[0]?.slug)
    .toBe(`aaa-${unique}`);
});

test("an org project deletion shows Deleting… until its lease ends, and a blocked one stays listed", async ({
  page,
  request,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `org-deletion-${unique}@example.com`,
    password: "password12345",
    handle: `deletion-${unique}`,
    organizationHandle: `deletion-org-${unique}`,
  });
  await loginViaApi(page, seed);
  await page.goto("/home");
  await suppressToastPointerEvents(page);
  const { createTrpcClient } = await import("./helpers/trpc-client");
  const cookie = (await page.context().cookies())
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  const client = createTrpcClient(new URL(page.url()).origin, cookie);
  const accountId = seed.organizationId;
  const leased = await client.project.createForAccount.mutate({
    accountId,
    slug: `leased-${unique}`,
  });
  const blocked = await client.project.createForAccount.mutate({
    accountId,
    slug: `blocked-${unique}`,
  });
  if (!leased || !blocked) throw new Error("fixture projects missing");
  const { leaseId } = await client.e2e.holdProjectDispatchLease.mutate({
    accountId,
    projectId: leased.id,
    leaseMs: 600_000,
  });

  await openOrgSettings(page, seed.organizationHandle, "projects");
  await page.getByTestId(`org-project-delete-${leased.id}`).click();
  await page.getByTestId("org-project-delete-confirm").click();
  await expect(page.getByText("Project is being deleted")).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(page.getByTestId(`org-project-deleting-${leased.id}`)).toHaveText("Deleting…", {
    timeout: UI_TIMEOUT,
  });
  await expect(page.getByTestId(`org-project-delete-${leased.id}`)).toHaveCount(0);

  // No reload: the completion's projectListChanged signal removes the row.
  await client.e2e.releaseProjectDispatchLease.mutate({
    accountId,
    projectId: leased.id,
    leaseId,
  });
  await expect
    .poll(
      async () =>
        (await client.e2e.runProjectDeletionCompletion.mutate({ accountId, projectId: leased.id }))
          .deleted,
      { timeout: UI_TIMEOUT },
    )
    .toBe(true);
  await expect(page.getByTestId(`org-project-row-${leased.id}`)).toHaveCount(0, {
    timeout: UI_TIMEOUT,
  });

  await client.e2e.seedBlockedProjectDeletion.mutate({
    accountId,
    projectId: blocked.id,
    reason: "canvas_cleanup_permanent",
  });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal-tab-projects")).toBeHidden();
  // With every project deleting or blocked the sidebar lists no org group, so
  // reopen through the account's organization list.
  await openAccountSettings(page, "organizations");
  await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
  await page.getByTestId("settings-modal-tab-projects").click();
  await expect(page.getByTestId(`org-project-deletion-blocked-${blocked.id}`)).toHaveText(
    "Slack canvas cleanup failed — remove again to force",
    { timeout: UI_TIMEOUT },
  );
  await expect(page.getByTestId(`org-project-delete-${blocked.id}`)).toBeEnabled();
  // Resubmitting names what blocked it, beside the consent copy.
  await page.getByTestId(`org-project-delete-${blocked.id}`).click();
  await expect(page.getByTestId("org-project-delete-blocked-reason")).toContainText(
    "Slack canvas cleanup failed — remove again to force",
  );
});

test("an organization deletion refused for canvases, then tokens, completes under one combined consent", async ({
  page,
  request,
}) => {
  const unique = crypto.randomUUID().slice(0, 8);
  const seed = await seedAuthUserAndOrg(request, {
    email: `consent-${unique}@example.com`,
    password: "password12345",
    handle: `consent-${unique}`,
    organizationHandle: `consent-org-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookie = (await page.context().cookies())
    .map((item) => `${item.name}=${item.value}`)
    .join("; ");
  const client = createTrpcClient(resolveBaseURL(), cookie);
  const accountId = seed.organizationId;
  // Seed the refusal before the first account.listMine query so the initial response includes it.
  await client.e2e.seedBlockedAccountDeletion.mutate({
    accountId,
    reason: "canvas_cleanup_permanent",
  });
  await page.goto("/home");
  await suppressToastPointerEvents(page);

  // The first resubmit meets a token refusal, recorded as the server records
  // one after an attempt under Canvas consent; the second reaches the server.
  const submitted: {
    accountId?: string;
    forceAbandonSlackCanvases?: boolean;
    forceAbandonSlackTokens?: boolean;
  }[] = [];
  await page.route(/\/api\/trpc\/account\.delete(\?|$)/, async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<
      string,
      { json?: (typeof submitted)[number] }
    >;
    submitted.push(body["0"]?.json ?? {});
    if (submitted.length > 1) {
      await route.continue();
      return;
    }
    await client.e2e.seedBlockedAccountDeletion.mutate({
      accountId,
      reason: "slack_token_revoke_blocked",
      consent: { canvases: true, tokens: false },
    });
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify([
        {
          result: {
            data: {
              json: {
                status: "blocked",
                reason: "slack_token_revoke_blocked",
                ownerForceAvailable: true,
              },
            },
          },
        },
      ]),
    });
  });

  const openDangerZone = async () => {
    await openAccountSettings(page, "organizations");
    await page.getByTestId("account-org-link").filter({ hasText: seed.organizationHandle }).click();
    await page.getByTestId("settings-modal-tab-settings").click();
  };
  await openDangerZone();
  await expect(page.getByTestId("org-delete-blocked-reason")).toHaveText(
    "Slack canvas cleanup failed — remove again to force",
    { timeout: UI_TIMEOUT },
  );
  await page.getByTestId("org-delete-start").click();
  await page.getByTestId("org-delete-confirm-input").fill(seed.organizationHandle);
  await expect(page.getByTestId("org-delete-submit")).toHaveText(
    "Remove anyway and abandon canvases",
  );
  await page.getByTestId("org-delete-submit").click();

  // The token refusal keeps the confirmed Canvas consent and asks for both at once.
  const form = page.locator("form", { has: page.getByTestId("org-delete-confirm-input") });
  await expect(form).toContainText("Slack token revocation failed — remove again to force", {
    timeout: UI_TIMEOUT,
  });
  await expect(form).toContainText(
    "Slack can no longer clean up one or more canvases and is not revoking one or more access tokens right now.",
  );
  await expect(page.getByTestId("org-delete-submit")).toHaveText(
    "Remove anyway and abandon canvases and tokens",
  );

  // Reopening restores every confirmed consent from the stored request.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal-tab-settings")).toBeHidden();
  await openDangerZone();
  await expect(page.getByTestId("org-delete-blocked-reason")).toHaveText(
    "Slack token revocation failed — remove again to force",
    { timeout: UI_TIMEOUT },
  );
  await page.getByTestId("org-delete-start").click();
  await page.getByTestId("org-delete-confirm-input").fill(seed.organizationHandle);
  await expect(page.getByTestId("org-delete-submit")).toHaveText(
    "Remove anyway and abandon canvases and tokens",
  );
  await page.getByTestId("org-delete-submit").click();
  await expect(page.getByText(/^Organization (deleted|is being deleted)$/)).toBeVisible({
    timeout: UI_TIMEOUT,
  });
  expect(submitted).toEqual([
    { accountId, forceAbandonSlackCanvases: true },
    { accountId, forceAbandonSlackCanvases: true, forceAbandonSlackTokens: true },
  ]);
  await expect
    .poll(async () => (await client.account.listMine.query()).some((org) => org.id === accountId), {
      timeout: UI_TIMEOUT,
    })
    .toBe(false);
});

test("changes the login email from Profile once the new address is confirmed", async ({
  page,
  request,
}) => {
  const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const seed = await seedAuthUserAndOrg(request, {
    email: `pw-email-${unique}@example.com`,
    password: "password12345",
    handle: `email-${unique}`,
    organizationHandle: `email-org-${unique}`,
  });
  const newEmail = `pw-email-new-${unique}@example.com`;
  await loginViaApi(page, seed);
  await page.goto("/home");
  await suppressToastPointerEvents(page);

  await openAccountSettings(page, "profile");
  await expect(page.getByTestId("account-email")).toHaveText(seed.email);
  await page.getByTestId("account-change-email").click();
  await page.getByLabel("New email").fill(newEmail);
  // A password user must re-enter it, so submit waits for the field.
  await expect(page.getByTestId("change-email-submit")).toBeDisabled();
  const password = page.getByLabel("Current password");
  const address = page.getByLabel("New email");
  await password.fill("password12345");
  const gate = await gateCommandProcedure(page, "user.changeEmail");
  try {
    const submit = page.getByTestId("change-email-submit");
    await submit.click();
    await expect.poll(() => gate.calls.length).toBe(1);
    await expect(submit).toBeDisabled();
    await expect(password).toBeEditable();
    await expect(password).toHaveAttribute("data-async", "saving");
    await expect(address).toBeEditable();
    await expect(address).toHaveAttribute("data-async", "saving");
    const nextDraft = `pw-email-draft-${unique}@example.com`;
    await address.fill(nextDraft);
    gate.release();
    await expect(page.getByText(`Check ${newEmail} for a confirmation link.`)).toBeVisible({
      timeout: UI_TIMEOUT,
    });
    await expect(address).toHaveValue(nextDraft);
    await expect(address).toHaveAttribute("data-async", "saved");
  } finally {
    await gate.dispose();
  }
  await expect(page.getByTestId("account-email")).toHaveText(seed.email);

  const sent = await createTrpcClient(resolveBaseURL()).e2e.sentEmails.query({
    to: newEmail,
    tag: "email-change",
  });
  const link = /^Confirm email: (\S+)$/m.exec(sent.at(-1)?.text ?? "")?.[1];
  if (!link) throw new Error("no email-change link");
  await page.goto(link);
  await expect(page.getByText("Email changed.")).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(page.getByTestId("account-email")).toHaveText(newEmail, { timeout: UI_TIMEOUT });
  await expect(page).toHaveURL(/\/home$/);

  // A refused link opened signed out reports its outcome after sign-in.
  await page.context().clearCookies();
  await page.goto("/email-change?error=EMAIL_TAKEN");
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByTestId("login-email").fill(newEmail);
  await page.getByTestId("login-password").fill("password12345");
  await page.getByTestId("login-submit").click();
  await expect(
    page.getByText("That email address is already used by another account."),
  ).toBeVisible({ timeout: UI_TIMEOUT });
  await expect(page.getByTestId("account-email")).toHaveText(newEmail);
});

test.describe("Account settings — avatar and organization logo", () => {
  test("upload and remove the user avatar and the org logo by clicking the image", async ({
    page,
    request,
  }) => {
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const seed = await seedAuthUserAndOrg(request, {
      email: `pw-avatar-${unique}@example.com`,
      password: "password12345",
      handle: `avatar-${unique}`,
      organizationHandle: `avatar-org-${unique}`,
    });
    await loginViaApi(page, seed);
    await page.goto("/home");
    await suppressToastPointerEvents(page);
    // Wider than tall: the browser center-crops to a 256px square before upload.
    const picture = { name: "me.png", mimeType: "image/png", buffer: solidPng(600, 300) };

    await openAccountSettings(page, "profile");
    const avatar = page.getByTestId("account-avatar");
    await page.getByTestId("account-avatar-input").setInputFiles(picture);
    await expect(page.getByText("Avatar saved.")).toBeVisible({ timeout: UI_TIMEOUT });
    await expect(avatar.locator("img")).toHaveAttribute("src", /^\/api\/images\/.+\.png$/, {
      timeout: UI_TIMEOUT,
    });
    await avatar.hover();
    await page.getByTestId("account-avatar-remove").click();
    await expect(avatar.locator("img")).toHaveCount(0, { timeout: UI_TIMEOUT });
    await expect(page.getByTestId("account-avatar-remove")).toHaveCount(0);

    // The org row opens its settings; the Logo row sits on the Settings tab.
    await page.getByTestId("settings-modal-tab-organizations").click();
    const orgLogo = page.getByTestId(`account-org-logo-${seed.organizationId}`);
    await expect(orgLogo).toHaveAttribute("data-has-logo", "false");
    await orgLogo.click();
    await page.getByTestId("settings-modal-tab-settings").click();
    await page.getByTestId("org-logo-input").setInputFiles(picture);
    await expect(page.getByText("Logo saved.")).toBeVisible({ timeout: UI_TIMEOUT });
    const logoImg = page.getByTestId("org-logo").locator("img");
    await expect(logoImg).toHaveAttribute("src", /^\/api\/images\/[0-9a-f-]{36}\.png$/);
    const logoSrc = (await logoImg.getAttribute("src")) ?? "";
    const served = await page.request.get(logoSrc);
    expect(served.status()).toBe(200);
    expect(served.headers()["content-type"]).toBe("image/png");
    const size = (await served.body()).subarray(16, 24);
    expect([size.readUInt32BE(0), size.readUInt32BE(4)]).toEqual([256, 256]);
    await page.keyboard.press("Escape");

    await openAccountSettings(page, "organizations");
    await expect(orgLogo).toHaveAttribute("data-has-logo", "true");
    await orgLogo.click();
    await page.getByTestId("settings-modal-tab-settings").click();
    await page.getByTestId("org-logo").hover();
    await page.getByTestId("org-logo-remove").click();
    await expect(page.getByTestId("org-logo").locator("img")).toHaveCount(0, {
      timeout: UI_TIMEOUT,
    });
    expect((await page.request.get(logoSrc)).status()).toBe(404);
  });
});

const reportDialog = (page: Page) => page.getByTestId("uncover-report-dialog");

async function openBugReport(page: Page) {
  await page.getByRole("button", { name: "Report unc bug", exact: true }).click();
  const dialog = reportDialog(page);
  await expect(dialog).toBeVisible();
  for (const name of ["Issues", "Discussions"]) {
    const link = dialog.getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute(
      "href",
      `https://github.com/uncooks/unc/${name.toLowerCase()}`,
    );
    await expect(link).toHaveAttribute("target", "_blank");
  }
  return dialog;
}

async function typeBugReport(page: Page, markdown: string) {
  const dialog = reportDialog(page);
  const editor = dialog.getByTestId("uncover-report-editor").getByRole("textbox");
  await editor.click();
  await page.keyboard.insertText(markdown);
  await expect(dialog.getByTestId("uncover-report-length")).toHaveText(`${markdown.length}/333`);
  await expect(dialog.getByTestId("uncover-create-issue")).toBeEnabled();
}

async function connectForUncover(
  page: Page,
  identity: ReturnType<typeof cloudIdentity> & {
    githubLinked?: boolean;
  },
) {
  await scriptCloudIdentity(page, identity);
  const dialog = await openBugReport(page);
  const checklist = dialog.getByTestId("uncover-connect-checklist");
  await expect(checklist.locator('[aria-current="step"]')).toContainText("1. Connect unc.sh");
  await expect(checklist.getByTestId("uncover-link-github")).toHaveCount(0);
  await expect(dialog.getByTestId("uncover-create-issue")).toHaveCount(0);
  await checklist.getByTestId("uncover-connect").click();
  await expect(page.getByTestId("prefs-uncover-switch")).toBeEnabled({ timeout: UI_TIMEOUT });
  await page.goto("/home");
}

async function seedUncoverReporter(
  page: Page,
  request: APIRequestContext,
  label: string,
  githubLinked = true,
) {
  const seed = await seedForgeUser(request, label);
  const identity = { ...cloudIdentity(label), githubLinked };
  await loginViaApi(page, seed);
  await page.goto("/home");
  await waitForCloudCapabilities(page);
  await connectForUncover(page, identity);
  return { seed, identity };
}

function observeBrowserUncoverTraffic(page: Page) {
  const forbidden: string[] = [];
  page.context().on("request", (request) => {
    const url = new URL(request.url());
    if (url.hostname === "t.unc.sh" || url.pathname.startsWith("/over/api/v1/")) {
      forbidden.push(request.url());
    }
  });
  return forbidden;
}

async function subjectUncoverRequests(page: Page, subject: string) {
  return (await cloudRequests(page.request)).filter(
    (request) => request.subject === subject && request.endpoint.startsWith("uncover"),
  );
}

function waitForUncoverQuery(page: Page, procedure: "uncover.me") {
  return page.waitForResponse((response) => trpcProcedures(response.url()).includes(procedure));
}

async function expectNullUncoverQuery(
  responsePromise: ReturnType<typeof waitForUncoverQuery>,
  procedure: "uncover.me",
) {
  const response = await responsePromise;
  const procedures = trpcProcedures(response.url());
  const result = (await response.json()) as JsonValue;
  expect(Array.isArray(result) ? result[procedures.indexOf(procedure)] : result).toEqual({
    result: { data: { json: null } },
  });
}

async function seedUncoverActivityTask(
  client: Awaited<ReturnType<typeof forgeClient>>,
  input: { baseURL: string; accountId: string; slug: string; title: string },
) {
  const project = await client.project.createForAccount.mutate({
    accountId: input.accountId,
    slug: input.slug,
  });
  if (!project) throw new Error("Missing activity project");
  const role = await client.role.create.mutate({
    projectId: project.id,
    name: "Coordinator",
    description: "Coordinate the issue investigation",
    systemPrompt: "Coordinate tasks",
    agent: { type: "claude", model: "claude" },
  });
  if (!role) throw new Error("Missing coordinator role");
  const workflow = await client.workflow.create.mutate({
    projectId: project.id,
    name: "Default",
    coordinatorRoleId: role.id,
    roleIds: [],
  });
  if (!workflow) throw new Error("Missing activity workflow");
  const task = await client.task.create.mutate({
    projectId: project.id,
    workflowId: workflow.id,
    slug: `${input.slug}-task`,
    title: input.title,
    content: "Check the sidebar's position.",
    deliverable: "answer",
    requirePlanApproval: false,
  });
  await client.e2e.setTaskStatePreset.mutate({
    projectId: project.id,
    taskId: task.id,
    preset: "executing",
  });
  await client.e2e.injectAgent.mutate({
    projectId: project.id,
    taskId: task.id,
    roleId: role.id,
    wireName: "coordinator",
    state: "idle",
  });
  const mcp = await createE2eMcpClient(input.baseURL, {
    projectId: project.id,
    task: `task_${task.number}`,
    sub: "coordinator",
    role: "coordinator",
    executionGeneration: 0,
  });
  return { project, task, mcp, taskLink: `${input.baseURL}/api/go/task/${task.id}` };
}

test.describe("Uncover bug reports and task activity", () => {
  test.use({ ignoreHTTPSErrors: true });
  test.describe.configure({ timeout: 120_000 });
  const browserRequests = new WeakMap<Page, string[]>();

  test.beforeEach(({ page }) => {
    browserRequests.set(page, observeBrowserUncoverTraffic(page));
  });
  test.afterEach(({ page }) => {
    expect(browserRequests.get(page), "Uncover API traffic must stay server-side").toEqual([]);
  });

  test("retries issue creation as the linked reporter and shows a lint rejection inline", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "bug-report");

    const dialog = await openBugReport(page);
    const version = telemetryAppVersion(process.env);
    await expect(dialog).toContainText("First line becomes the title.");
    const intro = dialog.getByTestId("uncover-report-intro");
    await expect(intro).toHaveText(`Post as yourself on unc’s uncover issues board · v${version}`);
    await expect(intro.getByRole("link")).toHaveAttribute("target", "_blank");
    await expect(dialog.getByTestId("uncover-create-issue")).toBeDisabled();
    const report = "Filter badge disappears";
    await typeBugReport(page, report);
    // The popup itself never scrolls, so the editor's hidden slash menu can't stretch it past
    // the footer: its title and footer stay in view around the scrolling body.
    expect(
      await dialog.evaluate((element) => {
        element.scrollTop = 1000;
        return element.scrollTop;
      }),
    ).toBe(0);
    await expect(dialog.getByRole("heading", { name: "Report unc bug" })).toBeInViewport();
    await expect(dialog.getByTestId("uncover-create-issue")).toBeInViewport();
    const serviceUnavailable = {
      endpoint: "uncoverCreateTopic",
      response: { status: 503, body: {} },
    } as const;
    // Two failures exhaust one click's transport attempt and its retry.
    await queueCloudFault(page.request, serviceUnavailable);
    await queueCloudFault(page.request, serviceUnavailable);
    const create = dialog.getByRole("button", { name: "Create issue" });
    await create.click();
    await expect(dialog.getByTestId("uncover-report-error")).toHaveText(
      "unc.sh didn't respond. Your draft is still here — try again.",
    );
    await expect(dialog.getByRole("textbox")).toHaveText(report);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    await create.click();
    await expect(dialog).toBeHidden();
    const attempts = (await subjectUncoverRequests(page, identity.sub)).filter(
      ({ endpoint }) => endpoint === "uncoverCreateTopic",
    );
    expect(attempts).toHaveLength(3);
    expect(attempts[0]?.idempotencyKey).toEqual(expect.any(String));
    expect(new Set(attempts.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(1);
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Issue created" });
    const author = await forgeClient(page);
    const items = (await author.uncover.me.query())?.items;
    expect(items).toEqual([
      expect.objectContaining({
        kind: "topic",
        board: "issues",
        title: "Filter badge disappears",
        ref: expect.stringMatching(/^\/unc\/\d+$/),
      }),
    ]);
    await expect(toast.getByRole("link")).toHaveAttribute("href", items?.[0]?.url ?? "missing");
    expect(await subjectUncoverRequests(page, identity.sub)).toContainEqual(
      expect.objectContaining({
        endpoint: "uncoverCreateTopic",
        idempotencyKey: expect.any(String),
        uncover: { hub_ref: "/unc", board: "issues", meta: `version===${version}` },
      }),
    );

    await suppressToastPointerEvents(page);
    const hint = "Remove the private workspace name before posting.";
    await queueCloudFault(page.request, {
      endpoint: "uncoverCreateTopic",
      response: {
        status: 422,
        body: { error: "rejected", rule: "secret_pii", hint },
      },
    });
    await openBugReport(page);
    await typeBugReport(page, "Workspace label is clipped");
    await dialog.getByTestId("uncover-create-issue").click();
    await expect(dialog.getByTestId("uncover-report-error")).toHaveText(hint);
    await expect(dialog).not.toContainText("secret_pii");
    await expect(dialog.getByRole("textbox")).toHaveText("Workspace label is clipped");
    await expect(dialog.getByTestId("uncover-create-issue")).toBeEnabled();
  });

  test("keeps Trust on the Uncover header and retract errors inside phone-width activity", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "activity-layout");
    await seedCloudUncoverTopic(page.request, {
      subject: identity.sub,
      hub_ref: "/unc",
      board: "issues",
      title: "Activity layout",
      post: "Fixture report",
    });
    await openAccountSettings(page, "preferences");
    await page.setViewportSize({ width: 390, height: 844 });
    const heading = page.getByRole("heading", { name: "Uncover", exact: true });
    const trust = page.getByRole("link", { name: /Trust \d+%/ });
    await expect(trust).toBeVisible();
    const [label, button] = await Promise.all([heading.boundingBox(), trust.boundingBox()]);
    if (!label || !button) throw new Error("Missing Uncover header");
    expect(button.y).toBeLessThan(label.y + label.height);
    expect(label.y).toBeLessThan(button.y + button.height);

    const row = page.getByTestId("account-uncover-activity").getByTestId("uncover-activity-row");
    await refuseCloudUncoverTopicRetract(page.request, true);
    try {
      await row.hover();
      await row.getByTestId("uncover-retract").click();
      await page
        .getByTestId("uncover-retract-confirm")
        .getByRole("button", { name: "Retract" })
        .click();
      await expect(row.getByRole("alert")).toContainText("Topics can't be retracted yet.");
      expect(
        await row.evaluate((el) => {
          const table = el.closest("table");
          return table !== null && table.scrollWidth <= table.clientWidth;
        }),
      ).toBe(true);
    } finally {
      await refuseCloudUncoverTopicRetract(page.request, false);
    }
  });

  test("retries an account activity page after a 503 and hides the view after a 404", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "uncover-pagination");
    const oldest = await seedCloudUncoverTopic(page.request, {
      subject: identity.sub,
      hub_ref: "/unc",
      board: "issues",
      title: "Oldest activity",
      post: "Fixture report",
    });
    await Promise.all(
      Array.from({ length: 20 }, (_unused, index) =>
        seedCloudUncoverTopic(page.request, {
          subject: identity.sub,
          hub_ref: "/unc",
          board: "issues",
          title: `Activity example ${String(index + 1)}`,
          post: "Fixture report",
        }),
      ),
    );
    await openAccountSettings(page, "preferences");
    const activity = page.getByTestId("account-uncover-activity");
    const rows = activity.getByTestId("uncover-activity-row");
    await expect(rows).toHaveCount(20);

    await queueCloudFault(page.request, {
      endpoint: "uncoverMe",
      response: { status: 503, body: {} },
    });
    const profile = page.getByRole("link", { name: /Trust \d+%/ });
    await expect(profile).toHaveAttribute("href", /\/over\/me$/);
    await expect(profile).toHaveAttribute("target", "_blank");
    await expect(activity.getByRole("table")).toBeVisible();
    const pageButton = activity.getByRole("button", { name: "Next page" });
    await pageButton.click();
    const retry = activity.getByRole("button", { name: "Retry" });
    await expect(retry).toBeVisible();
    await expect(rows).toHaveCount(20);
    await expect(activity).toContainText("1–20");
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    const pendingPage = crypto.randomUUID();
    await queueCloudFault(page.request, { endpoint: "uncoverMe", before: pendingPage });
    await retry.click();
    try {
      await waitForCloudBarrier(page.request, pendingPage);
      await expect(rows.first().getByRole("button", { name: /Activity example/ })).toBeDisabled();
      await expect(activity).toContainText("1–20");
    } finally {
      await releaseCloudBarrier(page.request, pendingPage);
    }
    await expect(rows).toHaveCount(1);
    await expect(activity).toContainText("21–21");
    await expect(pageButton).toBeDisabled();

    // An archive discovered by the detail triggers a refresh of the current cursor.
    await archiveCloudUncoverItem(page.request, oldest.ref);
    await queueCloudFault(page.request, {
      endpoint: "uncoverMe",
      response: { status: 503, body: {} },
    });
    await rows.getByRole("button", { name: /Oldest activity/ }).click();
    const detail = page.getByTestId("uncover-activity-detail");
    await expect(detail.getByTestId("uncover-drawer-notice")).toContainText("archived");
    await expect(activity).toContainText("Couldn’t refresh activity.");
    await expect(activity).toContainText("21–21");
    await expect(rows).toHaveCount(1);
    await detail.getByRole("button", { name: "Close", exact: true }).click();
    await retry.click();
    await expect(rows.getByRole("button")).toHaveCount(0);
    await expect(rows).toContainText("Oldest activity");
    await expect(retry).toHaveCount(0);
    await activity.getByRole("button", { name: "Previous page" }).click();
    await expect(rows).toHaveCount(20);
    await expect(activity).toContainText("1–20");

    const skippedPages = async () =>
      (await subjectUncoverRequests(page, identity.sub))
        .filter(({ endpoint }) => endpoint === "uncoverMe")
        .map(({ uncover }) => uncover)
        .filter((input) => input !== undefined && isJsonObject(input) && input.skip === 20);
    expect(await skippedPages()).toHaveLength(4);

    await page.goto("/home");
    const firstPage = waitForUncoverQuery(page, "uncover.me");
    await openAccountSettings(page, "preferences");
    // The persisted first page can render before its refresh reaches the fake.
    // Let that request finish before arming the fault for the next page.
    await (await firstPage).finished();
    await expect(rows).toHaveCount(20);
    await expect(pageButton).toBeEnabled();
    await queueCloudFault(page.request, {
      endpoint: "uncoverMe",
      response: { status: 404, body: {} },
    });
    const missingPage = waitForUncoverQuery(page, "uncover.me");
    await pageButton.click({ timeout: 10_000 });
    await expectNullUncoverQuery(missingPage, "uncover.me");
    expect(await skippedPages()).toHaveLength(5);
    await expect(activity).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  });

  test("searches issue heads and upvotes without reading or writing a new issue", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "bug-upvote");

    const phrase = `Badge alignment ${crypto.randomUUID().slice(0, 8)}`;
    const titles = [`${phrase} in narrow mode`, `${phrase} in wide mode`];
    const [narrow, wide] = await Promise.all(
      titles.map((title) =>
        seedCloudUncoverTopic(page.request, {
          subject: "issue-author",
          hub_ref: "/unc",
          board: "issues",
          title,
          post: "Existing issue report",
        }),
      ),
    );
    if (!narrow || !wide) throw new Error("Missing seeded topics");
    const own = await seedCloudUncoverTopic(page.request, {
      subject: identity.sub,
      hub_ref: "/unc",
      board: "issues",
      title: `${phrase} waiting for review`,
      post: "Pending own issue",
      state: "queued",
    });
    const dialog = await openBugReport(page);
    const barrier = crypto.randomUUID();
    await queueCloudFault(page.request, { endpoint: "uncoverSearch", before: barrier });
    try {
      await typeBugReport(page, phrase);
      await waitForCloudBarrier(page.request, barrier);
      await expect(dialog.getByTestId("uncover-matches-spinner")).toBeVisible();
      await expect(dialog.getByTestId("uncover-matches-skeleton")).toBeVisible();
    } finally {
      await releaseCloudBarrier(page.request, barrier);
    }
    const matches = dialog.getByTestId("uncover-match");
    const row = matches.filter({ hasText: titles[0] });
    await expect(row.getByRole("link")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over${narrow.ref}`,
    );
    await expect(matches.filter({ hasText: titles[1] }).getByRole("link")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over${wide.ref}`,
    );
    await expect(matches).toHaveCount(3);
    const ownRow = matches.filter({ hasText: `${phrase} waiting for review` });
    await expect(ownRow.getByRole("link")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over${own.ref}`,
    );
    await expect(ownRow.getByText("Yours", { exact: true })).toBeVisible();
    await expect(ownRow.getByTestId("uncover-upvote")).toHaveCount(0);
    await expect(row.getByTestId("uncover-upvote")).toBeEnabled();
    const vote = row.getByRole("button", { name: "Upvote" });
    await expect(vote).toHaveAttribute("data-state", "idle");
    const feedback = crypto.randomUUID();
    await queueCloudFault(page.request, { endpoint: "uncoverFeedback", before: feedback });
    try {
      await vote.click();
      await waitForCloudBarrier(page.request, feedback);
      await expect(vote).toHaveAttribute("data-state", "pending");
      await expect(vote.locator('svg[aria-label="Loading"]')).toBeVisible();
      await expect(vote).toBeDisabled();
    } finally {
      await releaseCloudBarrier(page.request, feedback);
    }
    await expect(vote).toHaveAttribute("data-state", "done");
    await expect(vote.locator('svg[fill="currentColor"]')).toBeVisible();
    await expect(vote).toBeDisabled();
    await expect(dialog).toBeVisible();

    const observed = await subjectUncoverRequests(page, identity.sub);
    expect(observed.filter(({ endpoint }) => endpoint === "uncoverSearch")).toMatchObject([
      { uncover: { ref: "/unc/issues", kinds: ["topic"], limit: 5 } },
    ]);
    expect(observed.filter(({ endpoint }) => endpoint === "uncoverFeedback")).toEqual([
      expect.objectContaining({
        idempotencyKey: expect.any(String),
        uncover: {
          topic_ref: narrow.ref,
          target: "head",
          kind: "confirmed",
          version: `==${telemetryAppVersion(process.env)}`,
        },
      }),
    ]);
    expect(
      observed.filter(
        ({ endpoint }) => !["uncoverMe", "uncoverSearch", "uncoverFeedback"].includes(endpoint),
      ),
    ).toEqual([]);
  });

  test("guides an unlinked reporter through unc.sh then asks for GitHub", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "bug-github", false);

    const dialog = await openBugReport(page);
    const checklist = dialog.getByTestId("uncover-connect-checklist");
    await expect(checklist.getByText("Connected", { exact: true })).toBeVisible();
    await expect(checklist.locator('[aria-current="step"]')).toContainText(
      "2. Link GitHub on your unc.sh account",
    );
    await expect(checklist.getByTestId("uncover-link-github")).toBeVisible();
    await expect(checklist.getByTestId("uncover-connect")).toHaveCount(0);
    await expect(dialog.getByTestId("uncover-report-editor")).toHaveCount(0);
    const observed = await subjectUncoverRequests(page, identity.sub);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every(({ endpoint }) => endpoint === "uncoverMe")).toBe(true);

    // On a short viewport the checklist scrolls under the title instead of the popup.
    const viewport = page.viewportSize();
    if (!viewport) throw new Error("Missing viewport");
    await page.setViewportSize({ width: viewport.width, height: 320 });
    const lastStep = checklist.locator("li").last();
    await lastStep.scrollIntoViewIfNeeded();
    await expect(lastStep).toBeInViewport();
    await expect(dialog.getByRole("heading", { name: "Report unc bug" })).toBeInViewport();
    expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0);
  });

  test("reviews naturally similar issues and retries with a fresh idempotency key", async ({
    page,
    request,
  }) => {
    const { identity } = await seedUncoverReporter(page, request, "bug-similar");

    // Shared fake-cloud state can contain many unrelated topics. Duplicate
    // admission must give the reporter a bounded set of candidates to review.
    await Promise.all(
      Array.from({ length: 21 }, (_, index) =>
        seedCloudUncoverTopic(page.request, {
          subject: "issue-author",
          hub_ref: "/unc",
          board: "issues",
          title: `Unrelated fixture ${String(index + 1)}`,
          post: "Unrelated report",
        }),
      ),
    );
    const report = `Sidebar jumps ${crypto.randomUUID().slice(0, 8)}`;
    const sameBoardTitle = `${report} when collapsed`;
    const otherBoardTitle = `${report} discussions`;
    const sameBoard = await seedCloudUncoverTopic(page.request, {
      subject: "issue-author",
      hub_ref: "/unc",
      board: "issues",
      title: sameBoardTitle,
      post: "Collapsing the sidebar shifts the view",
    });
    const otherBoard = await seedCloudUncoverTopic(page.request, {
      subject: "issue-author",
      hub_ref: "/unc",
      board: "discussions",
      title: otherBoardTitle,
      post: "Related discussion about sidebar layout",
    });

    const dialog = await openBugReport(page);
    await typeBugReport(page, report);
    const matches = dialog.getByRole("region", { name: "Matching issues" });
    await expect(matches.getByRole("link", { name: sameBoardTitle })).toBeVisible();
    await expect(matches.getByRole("link", { name: otherBoardTitle })).toHaveCount(0);
    const create = dialog.getByRole("button", { name: "Create issue" });
    await create.click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Similar issues found — upvote one, or press Create issue again to file a new one.",
    );
    const issue = matches.getByTestId("uncover-match").filter({ hasText: sameBoardTitle });
    await expect(issue.getByTestId("uncover-upvote")).toBeEnabled();
    const discussion = matches.getByTestId("uncover-match").filter({ hasText: otherBoardTitle });
    await expect(discussion.getByRole("link")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over${otherBoard.ref}`,
    );
    await expect(discussion.getByTestId("uncover-upvote")).toHaveCount(0);
    const candidateRefs = await matches
      .getByRole("link")
      .evaluateAll((links) =>
        links.map((link) =>
          new URL((link as HTMLAnchorElement).href).pathname.replace(/^\/over/, ""),
        ),
      );
    expect(candidateRefs).toEqual(expect.arrayContaining([sameBoard.ref, otherBoard.ref]));
    expect(candidateRefs).toHaveLength(5);
    await create.click();
    await expect(dialog).toBeHidden();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Issue created" }),
    ).toBeVisible();
    const [first, second, ...extra] = (await subjectUncoverRequests(page, identity.sub)).filter(
      ({ endpoint }) => endpoint === "uncoverCreateTopic",
    );
    if (!first || !second) throw new Error("Expected both issue creation attempts in the fake");
    expect(extra).toEqual([]);
    expect(first.uncover).not.toHaveProperty("distinct_from");
    expect(second.uncover).toMatchObject({
      hub_ref: "/unc",
      board: "issues",
      distinct_from: expect.arrayContaining(candidateRefs),
    });
    const retry = second.uncover;
    if (retry === undefined || !isJsonObject(retry))
      throw new Error("Missing duplicate acknowledgment");
    expect(retry.distinct_from).toHaveLength(candidateRefs.length);
    expect(first.idempotencyKey).toEqual(expect.any(String));
    expect(second.idempotencyKey).toEqual(expect.any(String));
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);

    await test.step("blocks an exact duplicate outside the search results until the draft changes", async () => {
      const exactDraft = `Scroll lock fails ${crypto.randomUUID().slice(0, 8)}`;
      const seedIssue = (title: string, post: string) =>
        seedCloudUncoverTopic(page.request, {
          subject: "issue-author",
          hub_ref: "/unc",
          board: "issues",
          title,
          post,
        });
      const duplicate = await seedIssue(exactDraft, exactDraft);
      // Five newer matches outrank the duplicate at the search limit without changing write admission.
      await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          seedIssue(`${exactDraft} in workspace ${index + 1}`, "A related scroll issue."),
        ),
      );
      const duplicateHref = `${process.env.UNC_CLOUD_URL}/over${duplicate.ref}`;
      await suppressToastPointerEvents(page);
      await openBugReport(page);
      await typeBugReport(page, exactDraft);
      await expect(matches.getByRole("link")).toHaveCount(5);
      await expect(matches.locator(`a[href="${duplicateHref}"]`)).toHaveCount(0);

      await create.click();
      await expect(dialog.getByTestId("uncover-report-error")).toHaveText(
        "Use the existing item or give feedback on it.",
      );
      await expect(
        matches.getByRole("link", { name: "Existing issue", exact: true }),
      ).toHaveAttribute("href", duplicateHref);
      await expect(create).toBeDisabled();

      const editor = dialog.getByTestId("uncover-report-editor").getByRole("textbox");
      await editor.press("Control+Enter");
      await editor.press("End");
      await page.keyboard.insertText(" after reconnecting");
      await expect(create).toBeEnabled();
      await expect(matches.getByText("No matching issues")).toBeVisible();
      expect(
        (await subjectUncoverRequests(page, identity.sub)).filter(
          ({ endpoint }) => endpoint === "uncoverCreateTopic",
        ),
      ).toHaveLength(3);
    });
  });

  test("opens own uncover writes in a topic drawer, pages replies and retracts the topic with them", async ({
    page,
    request,
    baseURL,
  }) => {
    if (!baseURL) throw new Error("Missing app baseURL");
    const { seed: owner, identity } = await seedUncoverReporter(page, request, "uncover-drawer");
    const client = await forgeClient(page);
    const { mcp, taskLink } = await seedUncoverActivityTask(client, {
      baseURL,
      accountId: owner.organizationId,
      slug: "uncover-drawer",
      title: "Inspect the uncover drawer",
    });
    const title = "Drawer pages replies";
    const pr = "https://github.com/uncooks/unc/pull/0123456789abcdef0123456789abcdef01234567";
    const topicRef = /\/npm\/uncover-drawer\/\d+/.exec(
      await mcp.callToolText("uncover_create_topic", {
        hub_ref: "/npm/uncover-drawer",
        board: "issues",
        title,
        post: "Head body",
        version: ">=1.40,<1.44",
        pr,
      }),
    )?.[0];
    if (!topicRef) throw new Error("Missing topic ref");
    // The fake flags each later write in a topic as a possible duplicate of the earlier ones.
    const written: string[] = [];
    for (let index = 1; index <= 22; index++) {
      await mcp.callToolText("uncover_create_post", {
        topic_ref: topicRef,
        post: `Reply ${String(index)}`,
        ...(written.length ? { distinct_from: [...written] } : {}),
      });
      written.push(`${topicRef}/${String(index)}`);
    }
    const proposals: string[] = [];
    for (const post of ["Proposal one", "Proposal two", "Proposal three", "Proposal four"]) {
      if (post === "Proposal four")
        await setCloudUncoverWritesQueued(page.request, identity.sub, true);
      await mcp.callToolText("uncover_propose", {
        topic_ref: topicRef,
        post,
        ...(proposals.length ? { distinct_from: [...proposals] } : {}),
      });
      proposals.push(`${topicRef}/p${String(proposals.length + 1)}`);
    }
    const packageHub = "/npm/uncover-drawer";
    await mcp.callToolText("uncover_search", { ref: packageHub, query: "Reply 7" });
    const searchSolution = "Set the compatibility flag for this release.";
    await queueCloudFault(page.request, {
      endpoint: "uncoverSearch",
      ref: packageHub,
      response: {
        status: 200,
        body: {
          results: [
            {
              ref: `${topicRef}/7`,
              kind: "post",
              board: "issues",
              title,
              snippet: "Reply 7",
              solution: searchSolution,
              rank: "new",
            },
          ],
          next_skip: null,
        },
      },
    });

    await gotoResolved(page, taskLink);
    const section = page.getByTestId("task-uncover-activity");
    const rows = section.getByTestId("uncover-activity-row");
    await expect(rows).toHaveCount(5, { timeout: UI_TIMEOUT });
    await expect(section.getByTestId("sidebar-uncover-more")).toHaveText("22 more");
    await expect(section.getByTestId("sidebar-uncover-view-all")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over/me`,
    );

    // The queued fourth proposal is past the topic's top three: read by its own ref and pinned.
    const drawer = page.getByTestId("uncover-drawer");
    const focused = drawer.locator("[data-focused]");
    await rows.first().hover();
    await expect(
      page
        .locator('[data-slot="tooltip-content"]')
        .filter({ hasText: "Proposal · Waiting to publish" }),
    ).toBeVisible();
    const openFourth = () =>
      rows
        .first()
        .getByRole("button", { name: `Proposed on “${title}”` })
        .click();
    // The topic read passes and the item's own read fails: the topic stays, with a notice
    // where the item would be pinned.
    await queueCloudFault(page.request, {
      endpoint: "uncoverRead",
      ref: `${topicRef}/p4`,
      response: { status: 404, body: {} },
    });
    await openFourth();
    await expect(drawer.getByTestId("uncover-drawer-item-notice")).toHaveText(
      "unc.sh can't show this item here yet.",
    );
    await expect(drawer.getByText("Proposal one", { exact: true })).toBeVisible();
    await drawer.getByTestId("uncover-drawer-close").click();
    await openFourth();
    await expect(focused).toContainText("Proposal four");
    await expect(drawer.getByTestId("uncover-drawer-item-notice")).toHaveCount(0);
    await expect(drawer.getByRole("heading", { name: /Proposals/ })).toContainText("3 active");
    await expect(drawer.getByTestId("uncover-drawer-open")).toHaveAttribute(
      "href",
      `${process.env.UNC_CLOUD_URL}/over${topicRef}/p4`,
    );
    await drawer.getByTestId("uncover-drawer-close").click();
    await expect(drawer).toHaveCount(0);

    // The agent's search runs again in a drawer; a hit opens its topic over it.
    const transcript = page.getByTestId("uncover-transcript-row");
    const searchDrawer = page.getByTestId("uncover-search-drawer");
    await transcript.filter({ hasText: /^Searched/ }).click();
    await expect(searchDrawer.getByRole("heading", { name: "“Reply 7”" })).toBeVisible();
    await expect(searchDrawer.getByText("/npm/uncover-drawer", { exact: true })).toBeVisible();
    const hits = searchDrawer.getByTestId("uncover-search-result");
    await expect(hits).toHaveCount(1);
    await expect(hits.getByTestId("uncover-solution")).toBeVisible();
    await expect(hits.locator(".u-text")).toHaveText([`Solution: ${searchSolution}`, "Reply 7"]);
    await hits.click();
    await expect(focused).toContainText("Reply 7");
    await drawer.getByTestId("uncover-drawer-close").click();
    await expect(drawer).toHaveCount(0);
    await expect(hits).toBeVisible();
    await searchDrawer.getByTestId("uncover-search-close").click();
    await expect(searchDrawer).toHaveCount(0);

    const headSolution = "<b>use --no-cache</b>";
    const replySolution = "Set the flag before retrying.";
    const reply = (id: string) => ({
      id,
      ref: `${topicRef}/${id}`,
      text: `Reply ${id}`,
      reply_to: null,
      state: "open",
      rank: "new",
    });
    const proposal = (id: string, post: string) => ({
      id,
      ref: `${topicRef}/${id}`,
      title: null,
      post,
      meta: null,
      supersedes: null,
      state: "open",
      rank: "new",
    });
    await queueCloudFault(page.request, {
      endpoint: "uncoverRead",
      ref: topicRef,
      response: {
        status: 200,
        body: {
          kind: "topic",
          topic: {
            ref: topicRef,
            title,
            board: "issues",
            rank: "new",
            head: {
              text: "Head body",
              solution: headSolution,
              meta: `version=>=1.40,<1.44;pr=${pr}`,
              rank: "new",
            },
          },
          posts: [{ ...reply("1"), solution: replySolution }, reply("2")],
          proposals: [
            { ...proposal("p1", "Proposal one"), solution: null },
            proposal("p2", "Proposal two"),
          ],
          exploration: null,
          next_skip: null,
        },
      },
    });
    await section.getByTestId("sidebar-uncover-more").click();
    await section.getByRole("button", { name: `Opened issue “${title}”` }).click();
    const head = drawer.locator(".u-head").and(focused);
    const headBlock = head.getByTestId("uncover-solution");
    await expect(headBlock).toBeVisible();
    await expect(head.locator('[data-testid="uncover-solution"], p.u-text')).toHaveText([
      `Solution ${headSolution}`,
      "Head body",
    ]);
    await expect(headBlock.locator("b")).toHaveText(["Solution"]);
    await expect(headBlock.getByRole("link")).toHaveCount(0);
    const card = (body: string) =>
      drawer.locator("li.u-item").filter({ has: page.getByText(body, { exact: true }) });
    await expect(card("Reply 1").locator('[data-testid="uncover-solution"], p.u-text')).toHaveText([
      `Solution ${replySolution}`,
      "Reply 1",
    ]);
    await expect(
      card("Proposal one").locator('[data-testid="uncover-solution"], .u-text'),
    ).toHaveText(["Solution cleared", "Proposal one"]);
    await expect(drawer.getByText("Solution cleared", { exact: true })).toHaveCount(1);
    for (const body of ["Reply 2", "Proposal two"]) {
      await expect(card(body)).toBeVisible();
      await expect(card(body).getByTestId("uncover-solution")).toHaveCount(0);
    }
    // A version range stays one chip; a long PR URL wraps inside the head card on a phone
    // instead of scrolling sideways.
    const viewport = page.viewportSize();
    if (!viewport) throw new Error("Missing viewport");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(drawer.locator(".u-head .u-chip")).toHaveText([
      "version >=1.40,<1.44",
      `pr ${pr}`,
    ]);
    expect(
      await drawer.locator(".uncover-page").evaluate((element) => {
        const scroller = element.parentElement;
        return scroller ? scroller.scrollWidth - scroller.clientWidth : null;
      }),
    ).toBe(0);
    // The phone layout folds the right sidebar away; a reload brings the desktop one back.
    await page.setViewportSize(viewport);
    await gotoResolved(page, taskLink);
    await section.getByTestId("sidebar-uncover-more").click();
    await section.getByRole("button", { name: `Opened issue “${title}”` }).click();
    const pager = drawer.getByRole("navigation", { name: "Pages" });
    const previous = pager.getByRole("button", { name: "← Previous" });
    const next = pager.getByRole("button", { name: "Next →" });
    await expect(drawer.getByText("Reply 20", { exact: true })).toBeVisible();
    await expect(drawer.getByText("Reply 21", { exact: true })).toHaveCount(0);
    await expect(previous).toBeDisabled();
    // A later page that fails keeps the way back, and paging forward again reads it afresh.
    await queueCloudFault(page.request, {
      endpoint: "uncoverRead",
      response: { status: 404, body: {} },
    });
    await next.click();
    await expect(drawer.getByTestId("uncover-drawer-notice")).toHaveText(
      "unc.sh can't show this topic here yet.",
    );
    await previous.click();
    await expect(drawer.getByText("Reply 20", { exact: true })).toBeVisible();
    await next.click();
    await expect(drawer.getByText("Reply 22", { exact: true })).toBeVisible();
    await expect(drawer.getByText("Reply 1", { exact: true })).toHaveCount(0);
    await expect(next).toBeDisabled();
    await previous.click();
    await expect(drawer.getByText("Reply 1", { exact: true })).toBeVisible();
    await drawer.getByTestId("uncover-drawer-close").click();

    // Reply 21's own read fails, but paging to it shows it: the notice goes with it. The
    // cached topic lets the drawer batch the topic and item reads, so the fault names its ref.
    await queueCloudFault(page.request, {
      endpoint: "uncoverRead",
      ref: `${topicRef}/21`,
      response: { status: 404, body: {} },
    });
    await section
      .getByRole("button", { name: `Replied to “${title}”` })
      .nth(1)
      .click();
    const itemNotice = drawer.getByTestId("uncover-drawer-item-notice");
    await expect(itemNotice).toHaveText("unc.sh can't show this item here yet.");
    await next.click();
    await expect(focused).toContainText("Reply 21");
    await expect(itemNotice).toHaveCount(0);
    await drawer.getByTestId("uncover-drawer-close").click();

    // Upvoted, then archived by its author on unc.sh: the reply's row reads it as archived,
    // says so in the drawer, settles the marker and stops opening; its chat row says the
    // same; the account feedback row never opens.
    const lastReply = `${topicRef}/22`;
    await mcp.callToolText("uncover_feedback", {
      topic_ref: topicRef,
      target: "22",
      kind: "agree",
    });
    await archiveCloudUncoverItem(page.request, lastReply);
    const replyRows = section.getByRole("button", { name: `Replied to “${title}”` });
    await expect(replyRows).toHaveCount(22);
    await replyRows.first().click();
    await expect(itemNotice).toHaveText("This item was archived on unc.sh.");
    await drawer.getByTestId("uncover-drawer-close").click();
    await expect(replyRows).toHaveCount(21);
    await transcript
      .filter({ hasText: /^Replied/ })
      .last()
      .click();
    await expect(itemNotice).toHaveText("This item was archived on unc.sh.");
    await drawer.getByTestId("uncover-drawer-close").click();
    await expect(drawer).toHaveCount(0);

    await openAccountSettings(page, "preferences");
    const accountRows = page
      .getByTestId("account-uncover-activity")
      .getByTestId("uncover-activity-row");
    await expect(accountRows.first()).toContainText(title);
    await expect(accountRows.first().getByRole("button")).toHaveCount(0);
    const proposalButton = page
      .getByTestId("account-uncover-activity")
      .getByRole("button", { name: `Proposed on “${title}”` })
      .first();
    await proposalButton.click();
    const detail = page.getByTestId("uncover-activity-detail");
    await expect(detail.locator("[data-focused]")).toContainText("Proposal four");
    await expect(drawer).toHaveCount(0);
    await expect(page.getByTestId("settings-modal-tab-preferences")).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(detail.locator(":focus")).toHaveCount(1);
    await detail.getByRole("button", { name: "Close", exact: true }).click();
    await expect(detail).toHaveCount(0);
    await expect(proposalButton).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(accountRows).toHaveCount(0);
    await section.getByRole("button", { name: `Opened issue “${title}”` }).click();
    await expect(focused).toContainText("Head body");

    const retract = drawer.getByTestId("uncover-drawer-retract");
    const confirm = page.getByTestId("uncover-retract-confirm");
    const retractTopic = async () => {
      await retract.click();
      await expect(confirm).toContainText("Retract this issue?");
      await expect(confirm).toContainText(
        "It is archived on unc.sh and can't be restored. Other people's replies in it are archived too.",
      );
      await confirm.getByRole("button", { name: "Retract" }).click();
    };
    await refuseCloudUncoverTopicRetract(page.request, true);
    await retractTopic();
    await expect(drawer.getByRole("alert")).toHaveText(
      "unc.sh refused to retract this topic: Topics can't be retracted yet.",
    );
    await refuseCloudUncoverTopicRetract(page.request, false);
    await queueCloudFault(page.request, {
      endpoint: "uncoverRetract",
      response: { status: 404, body: {} },
    });
    await retractTopic();
    await expect(drawer.getByRole("alert")).toHaveText("unc.sh doesn't accept retractions yet.");
    await retractTopic();
    await expect(drawer).toHaveCount(0);

    // Everything in the topic went with it: no row opens or retracts any more.
    await expect(section.getByRole("button", { name: /^(Opened|Replied|Proposed)/ })).toHaveCount(
      0,
    );
    await expect(section.getByTestId("uncover-retract")).toHaveCount(0);
    await expect(rows.nth(1).getByText(`Proposed on “${title}”`)).toHaveClass(/\btext-t3\b/);
  });

  test("shows local task activity without cloud reads and archives a reply across tabs", async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    if (!baseURL) throw new Error("Missing app baseURL");
    const { seed: owner, identity } = await seedUncoverReporter(page, request, "bug-agent");
    const client = await forgeClient(page);

    const { project, task, mcp } = await seedUncoverActivityTask(client, {
      baseURL,
      accountId: owner.organizationId,
      slug: "uncover-activity",
      title: "Investigate issue sidebar",
    });
    const taskLink = `${baseURL}/api/go/task/${task.id}`;
    const taskSection = page.getByTestId("task-uncover-activity");
    const beforeTaskOpen = await subjectUncoverRequests(page, identity.sub);
    await gotoResolved(page, taskLink);
    await expect(page.getByRole("heading", { name: /Investigate issue sidebar/ })).toBeVisible();
    await expect(
      client.task.uncoverSlice.query({ projectId: project.id, taskId: task.id }),
    ).resolves.toMatchObject({ rows: [] });
    await expect(taskSection).toHaveCount(0);
    expect(await subjectUncoverRequests(page, identity.sub)).toEqual(beforeTaskOpen);

    await openAccountSettings(page, "preferences");
    const verbose = page.getByTestId("prefs-verbose-switch");
    await expect(verbose).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("prefs-uncover-switch")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("account-uncover-activity")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(verbose).toBeHidden();

    const title = "Sidebar jumps at full width";
    const { ref } = await seedCloudUncoverTopic(page.request, {
      subject: "issue-author",
      hub_ref: "/unc",
      board: "issues",
      title,
      post: "The navigation panel changes position",
    });
    const post = "The badge alignment changes at full width.";
    const postRef = `${ref}/1`;
    const postHref = `${process.env.UNC_CLOUD_URL}/over${postRef}`;
    const replyLabel = `Replied “${post}”`;
    expect(await mcp.callToolText("uncover_create_post", { topic_ref: ref, post })).toContain(
      postRef,
    );
    const queued = "Keep the navigation width fixed.";
    const queuedRef = `${ref}/p1`;
    await queueCloudFault(page.request, {
      endpoint: "uncoverPropose",
      response: { status: 202, body: { ref: queuedRef, id: "p1", rank: "new" } },
    });
    expect(await mcp.callToolText("uncover_propose", { topic_ref: ref, post: queued })).toContain(
      `${queuedRef} queued`,
    );
    const hint = "Remove the private report text before posting.";
    await queueCloudFault(page.request, {
      endpoint: "uncoverCreatePost",
      response: {
        status: 422,
        body: { error: "rejected", rule: "secret_pii", hint },
      },
    });
    const rejectedDraft = "Private title in rejected draft";
    await expect(
      mcp.callToolText("uncover_create_post", { topic_ref: ref, post: rejectedDraft }),
    ).rejects.toThrow(hint);

    const transcript = page.getByTestId("uncover-transcript-row");
    const reply = transcript.filter({ hasText: /^Replied / });
    const rejection = transcript.filter({ hasText: /^Tried to reply/ });
    const expectTranscript = async () => {
      await expect(reply).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(rejection).toHaveText(`Tried to reply · rejected: ${hint}`);
      await expect(rejection).not.toContainText(title);
      await expect(rejection).not.toContainText(rejectedDraft);
      await expect(rejection).not.toHaveAttribute("href");
    };
    await expectTranscript();
    const postedRow = taskSection.getByTestId("uncover-activity-row").filter({ hasText: post });
    const postedLink = postedRow.getByRole("button", { name: replyLabel, exact: true });
    await expect(postedLink).not.toHaveAttribute("href");
    await expect(taskSection.getByRole("link")).toHaveCount(0);
    // A rejected attempt is not activity.
    await expect(taskSection.getByTestId("uncover-activity-row")).toHaveCount(2);
    const scrollOffsets = () =>
      page.evaluate(() =>
        [document.scrollingElement, ...document.querySelectorAll("*")].flatMap((element) =>
          element && (element.scrollTop !== 0 || element.scrollLeft !== 0)
            ? [
                `${element.tagName}.${element.className}:${String(element.scrollTop)}:${String(element.scrollLeft)}:${String(element.scrollWidth)}/${String(element.clientWidth)}`,
              ]
            : [],
        ),
      );
    const restingOffsets = await scrollOffsets();
    await postedLink.hover();
    await expect(
      page.locator('[data-slot="tooltip-content"]').filter({ hasText: "Reply · Published" }),
    ).toBeVisible();
    expect(await scrollOffsets()).toEqual(restingOffsets);

    const queuedRow = taskSection.getByTestId("uncover-activity-row").filter({ hasText: queued });
    await queuedRow.getByRole("button").first().hover();
    await expect(
      page
        .locator('[data-slot="tooltip-content"]')
        .filter({ hasText: "Proposal · Waiting to publish" }),
    ).toBeVisible();

    await openAccountSettings(page, "preferences");
    await verbose.click();
    await expect(verbose).toHaveAttribute("aria-checked", "true");
    await expect(verbose).toHaveAttribute("data-async", "saved");
    await page.keyboard.press("Escape");
    await expect(verbose).toBeHidden();
    const beforeTaskReload = await subjectUncoverRequests(page, identity.sub);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-chat-verbose", "true");
    await page.getByRole("button", { name: "3 events · tool call ×3", exact: true }).click();
    await expectTranscript();

    const viewer = await seedForgeUser(request, "bug-viewer");
    await client.invitation.create.mutate({
      accountId: owner.organizationId,
      identifier: viewer.email,
      role: "member",
    });
    const context = await browser.newContext({ baseURL });
    const secondPage = await page.context().newPage();
    const replyRow = (tab: Page) =>
      tab
        .getByTestId("task-uncover-activity")
        .getByTestId("uncover-activity-row")
        .filter({ hasText: post });
    const expectMuted = (row: ReturnType<typeof replyRow>) =>
      expect(row.getByText(replyLabel, { exact: true })).toHaveClass(/\btext-t3\b/);
    const expectArchived = async (tab: Page) => {
      const row = replyRow(tab);
      await expectMuted(row);
      await expect(row.getByTestId("uncover-retract")).toHaveCount(0);
      // Archived rows open nothing.
      await expect(row.getByRole("button")).toHaveCount(0);
      await row.getByText(replyLabel, { exact: true }).hover();
      await expect(
        tab.locator('[data-slot="tooltip-content"]').filter({ hasText: "Reply · Archived" }),
      ).toBeVisible();
    };
    try {
      const viewerPage = await context.newPage();
      const viewerTraffic = observeBrowserUncoverTraffic(viewerPage);
      await loginViaApi(viewerPage, viewer);
      await viewerPage.goto("/home");
      await (
        await forgeClient(viewerPage)
      ).invitation.accept.mutate({ token: await readInvitationToken(viewer.email) });
      await gotoResolved(viewerPage, taskLink);
      // A teammate without a unc.sh link opens a row too; the drawer says how to connect.
      const viewerSection = viewerPage.getByTestId("task-uncover-activity");
      const viewerRow = viewerSection.getByRole("button", { name: replyLabel, exact: true });
      await viewerRow.hover();
      await expect(
        viewerPage
          .locator('[data-slot="tooltip-content"]')
          .filter({ hasText: "Reply · Published" }),
      ).toBeVisible();
      await viewerRow.click();
      const viewerDrawer = viewerPage.getByTestId("uncover-drawer");
      await expect(viewerDrawer.getByTestId("uncover-drawer-notice")).toHaveText(
        "Connect unc.sh in Profile settings to read topics here.",
      );
      await viewerDrawer.getByTestId("uncover-drawer-close").click();
      await expect(viewerDrawer).toHaveCount(0);
      await expect(viewerSection.getByText("Tried to reply", { exact: true })).toHaveCount(0);
      await expect(viewerSection.getByTestId("uncover-retract")).toHaveCount(0);

      await gotoResolved(secondPage, taskLink);
      const secondReply = replyRow(secondPage);
      await expect(secondReply.getByTestId("uncover-retract")).toBeAttached();
      expect(await subjectUncoverRequests(page, identity.sub)).toEqual(beforeTaskReload);

      await page.bringToFront();
      const drawer = page.getByTestId("uncover-drawer");
      await postedLink.click();
      await expect(drawer.getByRole("heading", { name: title })).toBeVisible();
      await expect(drawer.getByText("unc · issues", { exact: true })).toBeVisible();
      const focused = drawer.locator("[data-focused]");
      await expect(focused).toContainText(post);
      await expect(focused.getByRole("link", { name: "#1" })).toHaveAttribute("href", postHref);
      await expect(drawer.getByTestId("uncover-drawer-open")).toHaveAttribute("href", postHref);
      await expect(drawer.getByTestId("uncover-drawer-open")).toHaveAttribute("target", "_blank");
      await expect(drawer.getByRole("button", { name: "Copy ref" })).toBeVisible();
      await drawer.getByTestId("uncover-drawer-close").click();
      await expect(drawer).toHaveCount(0);

      // The chat's reply opens it the same way; the rejected retry opens its topic.
      await reply.click();
      await expect(focused).toContainText(post);
      await drawer.getByTestId("uncover-drawer-close").click();
      await rejection.click();
      await expect(drawer.getByRole("heading", { name: title })).toBeVisible();
      await expect(focused).toContainText("The navigation panel changes position");
      await drawer.getByTestId("uncover-drawer-close").click();
      await expect(drawer).toHaveCount(0);

      await postedLink.hover();
      await postedRow.getByRole("button", { name: "Retract" }).click();
      const confirm = page.getByTestId("uncover-retract-confirm");
      await expect(confirm).toContainText("Retract this reply?");
      await expect(confirm).toContainText("It is archived on unc.sh and can't be restored.");
      await page.keyboard.press("Escape");
      await expect(confirm).toHaveCount(0);
      await expect(postedRow.getByTestId("uncover-retract")).toBeAttached();

      await postedLink.click();
      await drawer.getByTestId("uncover-drawer-retract").click();
      await confirm.getByRole("button", { name: "Retract" }).click();
      await expect(drawer).toHaveCount(0);
      await expectArchived(page);
      await expectMuted(secondReply);
      await secondPage.bringToFront();
      await expectArchived(secondPage);

      await viewerPage.reload();
      await expectArchived(viewerPage);
      await expect(viewerSection.getByTestId("uncover-retract")).toHaveCount(0);
      expect(viewerTraffic).toEqual([]);
    } finally {
      await secondPage.close();
      await context.close();
    }

    const toasts = page.locator("[data-sonner-toast]");
    await setCloudUncoverMeUnavailable(page.request, identity.sub);
    await page.reload();
    await expectArchived(page);
    await expect(toasts).toHaveCount(0);

    const taskViewRequests = (await subjectUncoverRequests(page, identity.sub)).slice(
      beforeTaskReload.length,
    );
    expect(taskViewRequests.filter(({ endpoint }) => endpoint !== "uncoverRead")).toEqual([
      expect.objectContaining({
        endpoint: "uncoverRetract",
        uncover: { ref: postRef },
        idempotencyKey: expect.any(String),
      }),
    ]);

    const missingAccountActivity = waitForUncoverQuery(page, "uncover.me");
    await openAccountSettings(page, "preferences");
    await expectNullUncoverQuery(missingAccountActivity, "uncover.me");
    await expect(page.getByTestId("account-uncover-activity")).toHaveCount(0);
    await expect(toasts).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(verbose).toBeHidden();

    const dialog = await openBugReport(page);
    const unavailable = dialog.getByTestId("uncover-unavailable");
    await expect(unavailable).toHaveAttribute("data-reason", "server_outdated");
    await expect(unavailable).toHaveText(
      "Couldn’t verify in-app reporting. Try again later or use GitHub Issues.",
    );
    await expect(dialog.getByTestId("uncover-report-intro")).toHaveCount(0);
    await expect(dialog.getByTestId("uncover-connect-checklist")).toHaveCount(0);
    await expect(dialog.getByTestId("uncover-create-issue")).toHaveCount(0);
    await expect(toasts).toHaveCount(0);
    const outdatedRequests = (await subjectUncoverRequests(page, identity.sub)).slice(
      beforeTaskReload.length + taskViewRequests.length,
    );
    expect(outdatedRequests.every(({ endpoint }) => endpoint === "uncoverMe")).toBe(true);
    expect(outdatedRequests.map(({ uncover }) => uncover)).toEqual(
      expect.arrayContaining([
        { skip: 0, limit: 20 },
        { skip: 0, limit: 1 },
      ]),
    );
    // A short viewport scrolls the explanation under the title.
    const viewport = page.viewportSize();
    if (!viewport) throw new Error("Missing viewport");
    await page.setViewportSize({ width: viewport.width, height: 320 });
    await unavailable.scrollIntoViewIfNeeded();
    await expect(unavailable).toBeInViewport();
    expect(await dialog.evaluate((element) => element.scrollTop)).toBe(0);
  });
});

test.describe("Sidebar profile menu", () => {
  test.describe.configure({ timeout: 90_000 });

  async function seedMenuUser(page: Page, request: APIRequestContext, prefix: string) {
    const unique = crypto.randomUUID().slice(0, 8);
    const seed = await seedAuthUserAndOrg(request, {
      email: `${prefix}-${unique}@example.com`,
      password: "password12345",
      handle: `${prefix}-${unique}`,
      organizationHandle: `${prefix}-org-${unique}`,
    });
    await loginViaApi(page, seed);
    const cookie = (await page.context().cookies())
      .map((item) => `${item.name}=${item.value}`)
      .join("; ");
    return { seed, unique, client: createTrpcClient(resolveBaseURL(), cookie) };
  }

  test("Analytics Custom opens anchored to its segmented range", async ({ page, request }) => {
    await seedMenuUser(page, request, "menu-analytics");
    await page.goto("/home");
    await openAccountSettings(page, "analytics");
    const track = page.getByTestId("analytics-range");
    await expect(track).toBeVisible();
    await track.getByRole("button", { name: "Custom", exact: true }).click();
    const popup = page.locator('[data-slot="popover-content"][data-open]');
    await expectAnchoredPopup(popup, track);
    await expect(popup.getByRole("button", { name: "clear", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(track).toBeVisible();

    // Open, every other range stays pressable: Week takes the press and the
    // calendar closes.
    await track.getByRole("button", { name: "Custom", exact: true }).click();
    await expect(popup).toBeVisible();
    const week = track.getByRole("button", { name: "Week", exact: true });
    await week.click();
    await expect(popup).toHaveCount(0);
    await expect(week).toHaveAttribute("aria-pressed", "true");
  });

  test("shortcuts open their tabs, organizations replace projects, and the icon signs out", async ({
    page,
    request,
  }) => {
    const { seed, unique, client } = await seedMenuUser(page, request, "menu");
    // The seeded org stays projectless; the project lives in another org, so
    // an absent project row means the menu dropped projects, not missing data.
    const other = await client.account.create.mutate({ slug: `menu-proj-${unique}` });
    const project = await client.project.createForAccount.mutate({
      accountId: other.id,
      slug: `menu-project-${unique}`,
    });
    if (!project) throw new Error("fixture project missing");
    await page.goto("/home");

    const trigger = page.getByTestId("sidebar-account-menu-trigger");
    const menu = page.getByTestId("sidebar-account-menu");
    const dialog = page.getByRole("dialog", { name: "Profile settings", exact: true });

    await trigger.click();
    await expect(page.getByTestId("sidebar-account-menu-profile")).toContainText(seed.email);
    await expect(
      page.getByRole("menuitem", { name: `Open profile settings for ${seed.handle}` }),
    ).toBeVisible();
    await expect(menu.getByText("Organizations", { exact: true })).toBeVisible();
    await expect(page.getByTestId(`sidebar-account-menu-org-menu-proj-${unique}`)).toBeVisible();
    await expect(menu.locator('[data-testid^="sidebar-account-menu-project-"]')).toHaveCount(0);
    await expect(menu).not.toContainText(`menu-project-${unique}`);
    await expect(menu.getByText("Account", { exact: true })).toHaveCount(0);
    // Typeahead finds the card by its destination, ahead of Preferences.
    await page.getByTestId("sidebar-account-menu-runtimes").hover();
    await page.keyboard.press("p");
    await expect(page.getByTestId("sidebar-account-menu-profile")).toBeFocused();
    // Opening the menu leaves the session alone.
    await expect(page).toHaveURL(/\/home/);
    await page.keyboard.press("Escape");

    for (const tab of ["preferences", "notifications", "runtimes"]) {
      await trigger.click();
      await page.getByTestId(`sidebar-account-menu-${tab}`).click();
      await expect(dialog).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(page.getByTestId(`settings-modal-tab-${tab}`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }

    await trigger.click();
    await page.getByTestId(`sidebar-account-menu-org-${seed.organizationHandle}`).click();
    await expect(
      page.getByRole("dialog", { name: `${seed.organizationHandle} settings`, exact: true }),
    ).toBeVisible({ timeout: UI_TIMEOUT });
    await page.keyboard.press("Escape");

    // Projects keep their settings entry on their own sidebar rows.
    await openProjectSettings(page, project.id);
    await page.keyboard.press("Escape");

    // Typeahead reaches the icon-only Sign out.
    await trigger.click();
    await page.getByTestId("sidebar-account-menu-preferences").hover();
    await page.keyboard.press("s");
    await expect(page.getByTestId("sidebar-account-menu-sign-out")).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/login(?:\?|$)/);
  });

  test("short viewports keep the footer over the trigger and every organization reachable", async ({
    page,
    request,
  }) => {
    const { seed, unique, client } = await seedMenuUser(page, request, "menu-short");
    for (let index = 0; index < 6; index += 1) {
      await client.account.create.mutate({ slug: `menu-short-${String(index)}-${unique}` });
    }
    const trigger = page.getByTestId("sidebar-account-menu-trigger");
    const twin = page.getByTestId("sidebar-account-menu-identity");
    const signOut = page.getByTestId("sidebar-account-menu-sign-out");
    const orgRows = page.locator('[data-testid^="sidebar-account-menu-org-"]');
    // 640×360 phone landscape, 667×240 squat landscape, 320×180 ≈ 1280×720 at 400% zoom.
    for (const viewport of [
      { width: 640, height: 360 },
      { width: 667, height: 240 },
      { width: 320, height: 180 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/home");
      await page.getByRole("button", { name: /^Open navigation/ }).click();
      await trigger.click();
      await expect(page.getByTestId("sidebar-account-menu")).toBeVisible();
      await expect(orgRows).toHaveCount(7);
      await expect
        .poll(async () => {
          const [a, b] = await Promise.all([twin.boundingBox(), trigger.boundingBox()]);
          if (!a || !b) return null;
          return [a.x - b.x, a.y - b.y, a.height - b.height].map((d) => Math.round(Math.abs(d)));
        })
        .toEqual([0, 0, 0]);
      await expect(signOut).toBeInViewport({ ratio: 1 });
      if (viewport.height < 360) {
        // Content past the fold is cued by the body's bottom fade.
        await expect(
          page.locator("[data-testid=sidebar-account-menu] .scroll-fade").first(),
        ).toHaveAttribute("data-overflow-y-end", "");
      }
      // The scrolling body brings the seeded organization into reach.
      const org = page.getByTestId(`sidebar-account-menu-org-${seed.organizationHandle}`);
      await org.scrollIntoViewIfNeeded();
      await expect(org).toBeInViewport({ ratio: 1 });
      await expect(signOut).toBeInViewport({ ratio: 1 });
      await org.click();
      await expect(
        page.getByRole("dialog", { name: `${seed.organizationHandle} settings`, exact: true }),
      ).toBeVisible({ timeout: UI_TIMEOUT });
    }
    await page.goto("/home");
    await page.getByRole("button", { name: /^Open navigation/ }).click();
    await trigger.click();
    await signOut.click();
    await page.waitForURL(/\/login(?:\?|$)/);
  });

  test("footer opens Discussions and Docs in new tabs and browses help tips", async ({
    page,
    request,
  }) => {
    await seedMenuUser(page, request, "menu-help");
    await page.goto("/home");

    const discussions = page.getByTestId("sidebar-discussions-link");
    const help = page.getByTestId("sidebar-help-trigger");
    await expect(discussions).toHaveAttribute("href", "https://github.com/uncooks/unc/discussions");
    await expect(discussions).toHaveAttribute("target", "_blank");
    await expect(discussions).toHaveAttribute("rel", "noopener noreferrer");

    // Bug → Discussions → Help → dark mode, left to right.
    const order = [
      "uncover-report-bug",
      "sidebar-discussions-link",
      "sidebar-help-trigger",
      "sidebar-dark-mode-toggle",
    ];
    const xs = await Promise.all(
      order.map(async (id) => (await page.getByTestId(id).boundingBox())?.x ?? Number.NaN),
    );
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(xs).size).toBe(order.length);

    const popover = page.getByTestId("sidebar-help-popover");
    const counter = page.getByTestId("sidebar-help-tip-count");
    await expect(page.getByTestId("sidebar-help-tip")).toHaveCount(0);
    const readCounter = async () => {
      const match = /^(\d+)\/(\d+)$/.exec((await counter.textContent()) ?? "");
      if (!match) throw new Error("help tip counter missing");
      return { at: Number(match[1]), total: Number(match[2]) };
    };

    await help.click();
    await expectAnchoredPopup(popover, help);
    await expect(page.getByTestId("sidebar-help-tip")).not.toBeEmpty();
    const { total } = await readCounter();
    expect(total).toBe(47);
    // The popover spans the footer from the account trigger to the Help button.
    const span = async () => {
      const [pop, account, trigger] = await Promise.all([
        popover.boundingBox(),
        page.getByTestId("sidebar-account-menu-trigger").boundingBox(),
        help.boundingBox(),
      ]);
      if (!pop || !account || !trigger) throw new Error("help popover geometry missing");
      return {
        left: Math.round(pop.x - account.x),
        right: Math.round(pop.x + pop.width - (trigger.x + trigger.width)),
        height: pop.height,
      };
    };
    const opened = await span();
    expect(Math.abs(opened.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(opened.right)).toBeLessThanOrEqual(1);

    // One full cycle visits every tip: they all share one height, so stepping
    // never moves the controls.
    const next = page.getByTestId("sidebar-help-next");
    let at = (await readCounter()).at;
    for (let visited = 0; visited < total; visited += 1) {
      expect((await span()).height).toBe(opened.height);
      await next.click();
      at = (at % total) + 1;
      await expect(counter).toHaveText(`${String(at)}/${String(total)}`);
    }
    // Step to the last tip, then wrap both ways across the boundary.
    for (; at < total; at += 1) await next.click();
    await expect(counter).toHaveText(`${String(total)}/${String(total)}`);
    await next.click();
    await expect(counter).toHaveText(`1/${String(total)}`);
    await page.getByTestId("sidebar-help-prev").click();
    await expect(counter).toHaveText(`${String(total)}/${String(total)}`);

    // Arrow keys step from anywhere in the popover, the docs row included.
    const docs = page.getByTestId("sidebar-help-docs");
    await docs.focus();
    await page.keyboard.press("ArrowRight");
    await expect(counter).toHaveText(`1/${String(total)}`);
    await expect(docs).toHaveAttribute("href", "https://unc.sh/docs");
    await expect(docs).toHaveAttribute("target", "_blank");
    await expect(docs).toHaveAttribute("rel", "noopener noreferrer");

    // Shuffle and reopening each land on a different tip.
    await page.getByTestId("sidebar-help-shuffle").click();
    await expect(counter).not.toHaveText(`1/${String(total)}`);
    const shuffled = await counter.textContent();
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await help.click();
    await expect(popover).toBeVisible();
    await expect(counter).not.toHaveText(shuffled ?? "");
  });
});
